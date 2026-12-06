// Backup API keys: when a service refuses the main key (wrong key, out of credit, too many
// requests), the same request is tried again with the backup key.

export interface NamedKey {
  name: string; // which saved key this is, e.g. "venice" or "venice_backup"
  value: string;
}

// Adds the HTTP status to an error, so a refused key can be told apart from other problems.
export const withStatus = (e: Error, status: number) => Object.assign(e, { status });

export const isKeyProblem = (e: unknown) => [401, 402, 403, 429].includes((e as any)?.status);

// Runs fn with each key in turn until one works. Only a refused key moves on to the next one.
export async function tryKeys<T>(keys: NamedKey[], fn: (key: string, name: string) => Promise<T>): Promise<T> {
  let last: unknown = new Error('no API key');
  for (const k of keys) {
    try {
      return await fn(k.value, k.name);
    } catch (e) {
      last = e;
      if (!isKeyProblem(e)) throw e;
    }
  }
  throw last;
}
