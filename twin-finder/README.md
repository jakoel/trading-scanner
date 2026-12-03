# twin-finder

Upload Spotify's "How you're connected" screen → OCR runs **in the browser** (tesseract.js, self-hosted, image never leaves the device) → the confirmed artist pair / genre / song / play-count is matched against other uploads → twins get each other's contact.

```bash
npm install        # also copies the OCR engine + English model into public/vendor
npm start          # http://localhost:3000   (PORT, DB_FILE, TRUST_PROXY env vars)
npm test
```

## How matching works
Screen text: `You two hop from A to B … share <genre> … each played <song> by <artists> more than N times`.
- **Key:** the unordered artist pair `{A,B}` (case/accent/punctuation-insensitive). Spotify presumably shows each person the pair from their own side, so a swapped order scores higher (+40 vs +10) — *assumption: verify with a real second screenshot from a twin*.
- **Ranking:** same song +25, same genre +15, same play count +20 (max 100).
- Contacts are only shown to someone who also shared theirs. Entries have a secret token (kept in the uploader's localStorage) for re-checking and deleting.

## Known limits
- Screenshots are trivially forgeable; there is no proof someone is your twin. Don't treat a match as verified.
- English OCR only; artist names in other scripts must be typed into the confirm form.
- Contacts are plain text and rate limiting is per-IP in memory — for a public launch, consider a relay/intro flow instead of exposing handles, and a real rate limiter.
