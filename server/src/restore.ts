// Restores a backup file from the command line (for a new or broken server).
// Use deploy/restore.sh, which stops the app first:  sudo bash /opt/story/deploy/restore.sh <file>
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { openDb } from './db.js';
import { createBackup, restoreBackup } from './backups.js';

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.error('Usage: tsx src/restore.ts <backup file>');
  process.exit(1);
}
const dataDir = process.env.DATA_DIR ?? './data';
const backupDir = join(dataDir, 'backups');
const mediaDir = join(dataDir, 'media');
const db = await openDb({ dataDir: process.env.DATABASE_URL ? undefined : dataDir });
try {
  const safety = await createBackup(db, { backupDir, mediaDir, kind: 'before-restore', keep: 6 });
  console.log(`Saved how things were first: ${join(backupDir, safety.name)}`);
  const r = await restoreBackup(db, resolve(file), { backupDir, mediaDir });
  console.log(r.media ? 'Restored chats, characters, settings, pictures and videos.' : 'Restored chats, characters and settings (this backup has no pictures or videos).');
} finally {
  await db.close();
}
