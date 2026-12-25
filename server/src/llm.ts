import type { ChatMsg } from './prompt.js';

export const DEFAULT_MODEL = 'anthropic/claude-sonnet-5.5';

export interface CompleteOpts {
  model: string;
  messages: ChatMsg[];
  apiKey?: string;
  signal?: AbortSignal;
  tuning?: ModelTuning;
  // The most the reply may be, in tokens (unset: the model's own limit).
  maxTokens?: number;
  // Told which company ("host") actually ran the model, when OpenRouter says.
  onMeta?: (meta: { provider?: string; generationId?: string }) => void;
}

// How replies are asked for. OpenRouter runs most models at several companies ("hosts")
// and picks one each time; a few run squeezed-down copies that sometimes write nonsense.
export interface ModelTuning {
  // How adventurous the wording is (0 to 2). Unset: each host's own default.
  temperature?: number;
  // Cuts off very unlikely words, the usual cause of rambling gibberish (hosts that can't, ignore it).
  minP?: number;
  // Only use hosts that run the model at good quality.
  skipLowQuality?: boolean;
  // Hosts you've marked as writing nonsense, for this model.
  ignore?: string[];
}

// Good-quality versions of a model (the squeezed int4 / fp4 / fp6 copies are left out).
export const GOOD_QUANTIZATIONS = ['int8', 'fp8', 'fp16', 'bf16', 'fp32', 'unknown'];

export function openRouterBody(opts: CompleteOpts, routing = true): Record<string, unknown> {
  const t = opts.tuning ?? {};
  const provider: Record<string, unknown> = {};
  if (routing && t.skipLowQuality) provider.quantizations = GOOD_QUANTIZATIONS;
  if (routing && t.ignore?.length) provider.ignore = t.ignore;
  return {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    ...(t.temperature !== undefined ? { temperature: t.temperature } : {}),
    ...(t.minP ? { min_p: t.minP } : {}),
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    ...(Object.keys(provider).length ? { provider } : {}),
  };
}

export type Completer = (opts: CompleteOpts) => AsyncGenerator<string>;

// Streams text from OpenRouter (OpenAI-compatible server-sent events).
// With no key it falls back to echoing, so the app runs end to end in development.
export const openRouterCompleter: Completer = async function* (opts) {
  if (!opts.apiKey) {
    yield* echoCompleter(opts);
    return;
  }
  const send = (routing: boolean) =>
    fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(openRouterBody(opts, routing)),
      signal: opts.signal,
    });
  let res = await send(true);
  // No host fits the quality filter or your blocked list (e.g. the model is only offered
  // squeezed down): ask again without them rather than fail.
  const routed = !!(opts.tuning?.skipLowQuality || opts.tuning?.ignore?.length);
  if (routed && (res.status === 404 || res.status === 503)) {
    await res.text().catch(() => '');
    res = await send(false);
  }
  const generationId = res.headers.get('x-generation-id') ?? undefined;
  if (generationId) opts.onMeta?.({ generationId });
  if (!res.ok || !res.body) {
    throw new Error(`OpenRouter error ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let told = false;
  for await (const chunk of res.body as any) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue; // keep-alive comments and partial lines
      }
      // Errors can also arrive inside the stream (e.g. the provider went down).
      if (parsed.error) throw new Error(`OpenRouter error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
      if (!told && (parsed.provider || parsed.id)) {
        told = !!parsed.provider;
        opts.onMeta?.({ provider: parsed.provider || undefined, generationId: parsed.id || generationId });
      }
      const delta = parsed.choices?.[0]?.delta?.content;
      if (delta) yield delta as string;
    }
  }
};

export const echoCompleter: Completer = async function* ({ messages }) {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  for (const word of `(no OpenRouter key set) You said: ${last}`.split(' ')) yield word + ' ';
};

export interface FallbackResult {
  model?: string;
  // The host that ran it, and OpenRouter's id for this reply (to look the host up later).
  provider?: string;
  generationId?: string;
  usedBackup: boolean;
  failures: string[];
}

// Which host ran a reply, asked after the fact (OpenRouter keeps a record of each one).
export async function lookUpProvider(apiKey: string, generationId: string): Promise<string | null> {
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(generationId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const body: any = await res.json();
    return body?.data?.provider_name ?? body?.data?.provider ?? null;
  } catch {
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout();
      reject(new Error(`no reply within ${Math.round(ms / 1000)}s`));
    }, ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

// Tries each model in order. A model that errors, goes silent, or sends an empty reply
// before writing anything is skipped and the next one is tried. Once text has started
// arriving we stay with that model (a reply can't be stitched from two models).
// `result` is filled in with the model that answered.
export async function* completeWithFallback(
  completer: Completer,
  opts: {
    models: string[];
    messages: ChatMsg[];
    apiKey?: string;
    firstTokenMs?: number;
    // Settings for every model, plus the hosts blocked for each model.
    tuning?: Omit<ModelTuning, 'ignore'> & { blocked?: Record<string, string[]> };
    maxTokens?: number;
  },
  result: FallbackResult,
): AsyncGenerator<string> {
  const firstTokenMs = opts.firstTokenMs ?? Number(process.env.FIRST_TOKEN_TIMEOUT_MS ?? 90_000);
  if (!opts.models.length) throw new Error('no model chosen');
  for (let i = 0; i < opts.models.length; i++) {
    const model = opts.models[i];
    const ac = new AbortController();
    const { blocked, ...shared } = opts.tuning ?? {};
    const meta: { provider?: string; generationId?: string } = {};
    const it = completer({
      model,
      messages: opts.messages,
      apiKey: opts.apiKey,
      signal: ac.signal,
      tuning: opts.tuning ? { ...shared, ignore: blocked?.[model] } : undefined,
      maxTokens: opts.maxTokens,
      onMeta: (m) => {
        if (m.provider) meta.provider = m.provider;
        if (m.generationId) meta.generationId = m.generationId;
        if (result.model === model) Object.assign(result, meta);
      },
    })[Symbol.asyncIterator]();
    let first: IteratorResult<string>;
    try {
      // Leading whitespace-only pieces don't count as the model having started.
      do {
        first = await withTimeout(it.next(), firstTokenMs, () => ac.abort());
      } while (!first.done && !first.value.trim());
    } catch (e) {
      result.failures.push(`${model}: ${short(e)}`);
      ac.abort();
      continue;
    }
    if (first.done) {
      result.failures.push(`${model}: empty reply`);
      continue;
    }
    result.model = model;
    result.provider = meta.provider;
    result.generationId = meta.generationId;
    result.usedBackup = i > 0;
    yield first.value.trimStart();
    for (;;) {
      const next = await it.next();
      if (next.done) return;
      yield next.value;
    }
  }
  throw new Error(
    opts.models.length === 1
      ? `The model failed. ${result.failures[0]}`
      : `All ${opts.models.length} models failed. ${result.failures.join(' | ')}`,
  );
}
