import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file = 'data/twins.db') {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      contact TEXT NOT NULL,
      contact_norm TEXT NOT NULL,
      self TEXT NOT NULL, other TEXT NOT NULL,
      genre TEXT NOT NULL DEFAULT '', song TEXT NOT NULL DEFAULT '', song_artists TEXT NOT NULL DEFAULT '',
      plays INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entries_pair ON entries(pair_key);
    CREATE UNIQUE INDEX IF NOT EXISTS entries_one_per_contact_pair ON entries(contact_norm, pair_key);
  `);
  return db;
}
