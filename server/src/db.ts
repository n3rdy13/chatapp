import { randomUUID } from 'node:crypto';
import { SCHEMA } from './schema.js';

export interface Db {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

// DATABASE_URL set  -> real Postgres (production server)
// DATABASE_URL unset -> PGlite, Postgres compiled to WASM (dev and tests)
// dataDir undefined with no URL -> in-memory (tests)
export async function openDb(opts: { url?: string; dataDir?: string } = {}): Promise<Db> {
  const url = opts.url ?? process.env.DATABASE_URL;
  let db: Db;
  if (url) {
    const pg = await import('pg');
    const pool = new pg.default.Pool({ connectionString: url });
    db = {
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite(opts.dataDir);
    await lite.waitReady;
    db = {
      query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
      close: () => lite.close(),
    };
  }
  // Run each statement separately so both drivers accept the schema.
  for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) {
    await db.query(stmt);
  }
  return db;
}

export const newId = () => randomUUID();
