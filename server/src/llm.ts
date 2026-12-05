import type { ChatMsg } from './prompt.js';

export const DEFAULT_MODEL = 'anthropic/claude-sonnet-5.5';

export interface CompleteOpts {
  model: string;
  messages: ChatMsg[];
  apiKey?: string;
  signal?: AbortSignal;
}

export type Completer = (opts: CompleteOpts) => AsyncGenerator<string>;

// Streams text from OpenRouter (OpenAI-compatible server-sent events).
// With no key it falls back to echoing, so the app runs end to end in development.
export const openRouterCompleter: Completer = async function* (opts) {
  if (!opts.apiKey) {
    yield* echoCompleter(opts);
    return;
  }
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opts.model, messages: opts.messages, stream: true }),
    signal: opts.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`OpenRouter error ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  let buffer = '';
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
  usedBackup: boolean;
  failures: string[];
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
  opts: { models: string[]; messages: ChatMsg[]; apiKey?: string; firstTokenMs?: number },
  result: FallbackResult,
): AsyncGenerator<string> {
  const firstTokenMs = opts.firstTokenMs ?? Number(process.env.FIRST_TOKEN_TIMEOUT_MS ?? 90_000);
  if (!opts.models.length) throw new Error('no model chosen');
  for (let i = 0; i < opts.models.length; i++) {
    const model = opts.models[i];
    const ac = new AbortController();
    const it = completer({ model, messages: opts.messages, apiKey: opts.apiKey, signal: ac.signal })[Symbol.asyncIterator]();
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
