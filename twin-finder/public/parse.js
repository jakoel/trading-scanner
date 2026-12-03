// Parses the text OCR'd from Spotify's "How you're connected" screen.
// Pure + dependency-free so the browser and the tests use the exact same code.
//
//   "You two hop from ANOTR to Black Vovo without missing a beat. You share Pop Rap
//    as a top genre. And you each played Baby by Prospa, Murda Beatz more than 74 times."
//
// OCR mangles spacing ("as atop genre"), so every gap is tolerant. Only the artist pair is
// required; genre / song / play-count are optional because Spotify varies the sentence.

const clean = s => s.replace(/[\s,.;:!"“”]+$/g, '').replace(/^[\s"“”]+/g, '').trim();

export function parseBlend(raw) {
  const t = String(raw ?? '')
    .replace(/[’‘`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  const hop = /hop from (.+?) to (.+?) without missing/i.exec(t);
  if (!hop) return null;

  const genre = /(?:you )?share (.+?) as\s*(?:a\s*)?top\s*genres?/i.exec(t);
  const played = /played (.+?) by (.+?) more than ([\d][\d,.]*) times?/i.exec(t);

  return {
    self: clean(hop[1]),
    other: clean(hop[2]),
    genre: genre ? clean(genre[1]) : '',
    song: played ? clean(played[1]) : '',
    songArtists: played ? clean(played[2]) : '',
    plays: played ? parseInt(played[3].replace(/[,.]/g, ''), 10) : null,
  };
}
