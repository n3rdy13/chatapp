import { randomUUID } from 'node:crypto';
import { SCHEMA } from './schema.js';

export type Query = <T = Record<string, any>>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface Db {
  query: Query;
  // Runs fn as one transaction: everything in it happens, or (on an error) nothing does.
  transaction<T>(fn: (query: Query) => Promise<T>): Promise<T>;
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
      transaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn(async (sql, params) => (await client.query(sql, params as any[])).rows);
          await client.query('COMMIT');
          return out;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite(opts.dataDir);
    await lite.waitReady;
    db = {
      query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
      // Other queries wait until the transaction is finished.
      transaction: (fn) => lite.transaction((tx) => fn(async (sql, params) => (await tx.query(sql, params as any[])).rows as any)),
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
