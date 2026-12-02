import type { ChatMsg } from './prompt.js';

export const DEFAULT_MODEL = process.env.DEFAULT_MODEL ?? 'anthropic/claude-sonnet-4.5';

export type Completer = (opts: { model: string; messages: ChatMsg[] }) => AsyncGenerator<string>;

// Streams text from OpenRouter (OpenAI-compatible server-sent events).
export function openRouterCompleter(apiKey: string): Completer {
  return async function* ({ model, messages }) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true }),
    });
    if (!res.ok || !res.body) {
      throw new Error(`OpenRouter error ${res.status}: ${await res.text().catch(() => '')}`);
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
        try {
          const delta = JSON.parse(data).choices?.[0]?.delta?.content;
          if (delta) yield delta as string;
        } catch {
          // ignore keep-alive comments and partial lines
        }
      }
    }
  };
}

// Used when no API key is configured, so the app runs end to end in development.
export const echoCompleter: Completer = async function* ({ messages }) {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  for (const word of `(no OpenRouter key set) You said: ${last}`.split(' ')) yield word + ' ';
};
