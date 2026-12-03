import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { norm, pairKey, score, label } from './match.js';

const sha = s => createHash('sha256').update(s).digest('hex');
const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function validate(body) {
  const e = {
    self: str(body.self, 120), other: str(body.other, 120),
    genre: str(body.genre, 80), song: str(body.song, 160), songArtists: str(body.songArtists, 200),
    plays: Number.isInteger(body.plays) && body.plays >= 0 && body.plays < 1e7 ? body.plays : null,
    contact: str(body.contact, 100),
  };
  if (!e.self || !e.other) throw new HttpError(400, 'Both artist names are required.');
  if (!e.contact) throw new HttpError(400, 'Add a way for your twin to reach you.');
  if (body.consent !== true) throw new HttpError(400, 'Please confirm you are happy to share this contact with matches.');
  return e;
}

export function createApi(db) {
  const insert = db.prepare(`INSERT INTO entries
    (id, token_hash, pair_key, contact, contact_norm, self, other, genre, song, song_artists, plays, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const dropSame = db.prepare('DELETE FROM entries WHERE contact_norm = ? AND pair_key = ?');
  const byId = db.prepare('SELECT * FROM entries WHERE id = ?');
  const byPair = db.prepare('SELECT * FROM entries WHERE pair_key = ? AND id != ? AND contact_norm != ?');
  const del = db.prepare('DELETE FROM entries WHERE id = ?');

  const toEntry = r => ({ self: r.self, other: r.other, genre: r.genre, song: r.song, songArtists: r.song_artists, plays: r.plays });

  function authed(id, token) {
    const row = byId.get(String(id));
    const given = Buffer.from(sha(String(token ?? '')));
    const real = row && Buffer.from(row.token_hash);
    if (!row || given.length !== real.length || !timingSafeEqual(given, real)) throw new HttpError(404, 'Entry not found.');
    return row;
  }

  function matchesFor(row) {
    const me = toEntry(row);
    return byPair.all(row.pair_key, row.id, row.contact_norm)
      .map(r => ({ r, s: score(me, toEntry(r)) }))
      .sort((a, b) => b.s - a.s || b.r.created_at - a.r.created_at)
      .map(({ r, s }) => ({
        score: s, label: label(s),
        contact: r.contact,                       // revealed only to someone who also shared theirs
        genre: r.genre, song: r.song, songArtists: r.song_artists, plays: r.plays,
        joined: r.created_at,
      }));
  }

  return {
    submit(body) {
      const e = validate(body ?? {});
      const key = pairKey(e.self, e.other);
      const contactNorm = norm(e.contact);
      const id = randomBytes(9).toString('base64url');
      const token = randomBytes(24).toString('base64url');
      dropSame.run(contactNorm, key); // re-uploading replaces your previous entry for this pair
      insert.run(id, sha(token), key, e.contact, contactNorm, e.self, e.other, e.genre, e.song, e.songArtists, e.plays, Date.now());
      return { id, token, matches: matchesFor(byId.get(id)) };
    },
    matches(id, token) { return { matches: matchesFor(authed(id, token)) }; },
    remove(id, token) { authed(id, token); del.run(String(id)); return { ok: true }; },
  };
}
