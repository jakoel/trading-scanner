// Matching rules. Two people are twins when their artist *pair* is the same; Spotify shows
// each person the pair from their own side, so we compare it order-insensitively and treat a
// swapped order as extra evidence. Everything else (genre, shared song, play count) is
// corroboration that lets us rank when several people share a popular pair.

export const norm = s =>
  String(s ?? '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export const pairKey = (a, b) => [norm(a), norm(b)].sort().join('|');

/** 0-100. `me` / `them` are entries shaped like parseBlend() output. */
export function score(me, them) {
  let s = 0;
  const swapped = norm(me.self) === norm(them.other) && norm(me.other) === norm(them.self);
  s += swapped ? 40 : 10;
  if (me.song && norm(me.song) === norm(them.song)) s += 25;
  if (me.genre && norm(me.genre) === norm(them.genre)) s += 15;
  if (me.plays != null && me.plays === them.plays) s += 20;
  return s;
}

export const label = s => (s >= 80 ? 'Very likely your twin' : s >= 50 ? 'Likely your twin' : 'Possible match');
