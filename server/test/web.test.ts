import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { echoCompleter } from '../src/llm.js';

test('serves the built web app next to the API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'web-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Story</title>');
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');

  const db = await openDb();
  const app = buildApp({ db, completer: echoCompleter, webDir: dir });
  await app.ready();
  try {
    const home = await app.inject({ method: 'GET', url: '/' });
    assert.equal(home.statusCode, 200);
    assert.match(home.headers['content-type'] as string, /text\/html/);
    assert.match(home.body, /<title>Story<\/title>/);

    const js = await app.inject({ method: 'GET', url: '/assets/app.js' });
    assert.equal(js.statusCode, 200);

    // API routes are unchanged and still need a login.
    const chars = await app.inject({ method: 'GET', url: '/characters' });
    assert.equal(chars.statusCode, 401);
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.deepEqual(health.json(), { ok: true });
  } finally {
    await app.close();
    await db.close();
  }
});

test('runs without a web build', async () => {
  const db = await openDb();
  const app = buildApp({ db, completer: echoCompleter, webDir: join(tmpdir(), 'does-not-exist-xyz') });
  await app.ready();
  try {
    const home = await app.inject({ method: 'GET', url: '/' });
    assert.equal(home.statusCode, 404);
  } finally {
    await app.close();
    await db.close();
  }
});
