// The catalogue of models you can choose from in Settings, from OpenRouter.

export interface ModelInfo {
  id: string;
  name: string;
  context: number;
  // US dollars per million tokens (a token is about 3/4 of a word).
  prompt_price: number;
  completion_price: number;
  output: string[]; // 'text', 'image', 'video', ...
}

export async function fetchOpenRouterModels(apiKey?: string): Promise<ModelInfo[]> {
  const res = await fetch('https://openrouter.ai/api/v1/models', {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}`);
  const body = (await res.json()) as { data: any[] };
  return body.data
    .map((m) => ({
      id: String(m.id),
      name: String(m.name ?? m.id),
      context: Number(m.context_length ?? 0),
      prompt_price: Number(m.pricing?.prompt ?? 0) * 1e6,
      completion_price: Number(m.pricing?.completion ?? 0) * 1e6,
      output: Array.isArray(m.architecture?.output_modalities) ? m.architecture.output_modalities : ['text'],
    }))
    .filter((m) => m.prompt_price >= 0 && m.completion_price >= 0) // drops routers with "-1" prices
    .sort((a, b) => a.name.localeCompare(b.name));
}
