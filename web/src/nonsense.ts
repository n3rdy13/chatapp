import { api } from './api';

// "This reply is nonsense": the host (company) that ran the model is blocked for that model,
// then the caller writes the reply again. Returns the note to show.
export async function blockNonsenseHost(messageId: string): Promise<string> {
  const r = await api.badHost(messageId);
  const model = r.model.split('/').pop();
  return r.host
    ? `${r.host} won't be used for ${model} any more. Writing it again with another host… (Settings › Replies to undo)`
    : "Couldn't tell which host wrote that, so it's just being written again.";
}
