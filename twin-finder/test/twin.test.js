import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBlend } from '../public/parse.js';
import { pairKey, score } from '../lib/match.js';
import { openDb } from '../lib/db.js';
import { createApi } from '../lib/api.js';

// Real tesseract output for the screenshot (note the "as atop genre" OCR slip)
const OCR = '10:56 THR 57.1\n< l.I Hold My Hand - Black Vovo QP\nHow you’re connected\n\ny-. Ba 3 -\nYou two hop from ANOTR to Black Vovo\nwithout missing a beat. You share Pop Rap\nas atop genre. And you each played Baby\nby Prospa, Murda Beatz more than 74\ntimes. Parallel lives.\nNext —\nOo El Share this story\n';

test('parses the real screenshot', () => {
  assert.deepEqual(parseBlend(OCR), {
    self: 'ANOTR', other: 'Black Vovo', genre: 'Pop Rap',
    song: 'Baby', songArtists: 'Prospa, Murda Beatz', plays: 74,
  });
});

test('tolerates variants and missing parts', () => {
  const p = parseBlend('You two hop from A-Z to Beyoncé without missing a beat. You share Hip Hop and R&B as top genres.');
  assert.equal(p.self, 'A-Z'); assert.equal(p.other, 'Beyoncé'); assert.equal(p.genre, 'Hip Hop and R&B'); assert.equal(p.plays, null);
  assert.equal(parseBlend('some other screenshot'), null);
  assert.equal(parseBlend('x played Baby by Y more than 1,200 times')?.plays ?? null, null); // no hop sentence -> not our screen
});

test('pair key ignores order, case, accents, punctuation', () => {
  assert.equal(pairKey('ANOTR', 'Black Vovo'), pairKey('black-vovo', 'Anotr'));
  assert.equal(pairKey('Beyoncé', 'x'), pairKey('beyonce', 'X'));
  assert.notEqual(pairKey('a', 'b'), pairKey('a', 'c'));
});

test('score: swapped order + everything equal = 100', () => {
  const a = parseBlend(OCR);
  const b = { ...a, self: a.other, other: a.self };
  assert.equal(score(a, b), 100);
  assert.equal(score(a, { ...a }), 70); // same orientation: weaker
});

test('api: twins find each other, strangers and self do not; contact only after consent', () => {
  const api = createApi(openDb(':memory:'));
  const a = parseBlend(OCR);
  const ana = api.submit({ ...a, contact: '@ana', consent: true });
  assert.equal(ana.matches.length, 0);

  const ben = api.submit({ ...a, self: a.other, other: a.self, contact: '@ben', consent: true });
  assert.equal(ben.matches.length, 1);
  assert.equal(ben.matches[0].contact, '@ana');
  assert.equal(ben.matches[0].score, 100);

  // ana polls later and now sees ben
  assert.equal(api.matches(ana.id, ana.token).matches[0].contact, '@ben');
  // wrong token is rejected
  assert.throws(() => api.matches(ana.id, 'nope'), { status: 404 });
  // unrelated pair
  const zed = api.submit({ self: 'X', other: 'Y', contact: '@zed', consent: true });
  assert.equal(zed.matches.length, 0);
  // re-upload replaces, does not self-match
  const ana2 = api.submit({ ...a, contact: '@ana', consent: true });
  assert.equal(ana2.matches.length, 1);
  assert.throws(() => api.matches(ana.id, ana.token), { status: 404 });
  // consent + contact required
  assert.throws(() => api.submit({ ...a, contact: '@q', consent: false }), { status: 400 });
  assert.throws(() => api.submit({ ...a, contact: '', consent: true }), { status: 400 });
  // delete
  api.remove(ben.id, ben.token);
  assert.equal(api.matches(ana2.id, ana2.token).matches.length, 0);
});
