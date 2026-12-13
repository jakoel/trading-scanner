# Watchlist Scanner — Architecture

## Overview

Headless Node.js scanner — no TradingView Desktop, no CDP, no browser. Pulls daily OHLCV per symbol from Yahoo Finance (persisted incrementally in `data/bars.db`, a SQLite file), recomputes the full indicator suite locally, detects MACD signals over a lookback window, and sends a formatted report to Telegram. Runs Mon-Fri at 15:05 Israel time via GitHub Actions, triggered by an external scheduler (see "Triggering the Daily Run" below) rather than GitHub's native cron.

```
External scheduler (cron-job.org) ──POST workflow_dispatch──> GitHub Actions
        ↓
scan_headless.js
        ↓
lib/bars.js  ──fetch missing bars──>  Yahoo Finance
        ↓ (persisted OHLCV)
data/bars.db  (SQLite, one `bars` table keyed by symbol+date)
        ↓
lib/indicators.js  (full indicator suite, pure function)
        ↓
lib/report.js  (signal detection + Telegram formatting)
        ↓
Telegram Bot API
```

A separate legacy path (`legacy/scan_watchlist.js`) still exists, driving TradingView Desktop directly via CDP. It's not part of the automated pipeline — kept only for manually cross-checking `lib/indicators.js` against the live Pine indicator if drift is ever suspected.

## File Structure

```
watchlist-summary/
├── scan_headless.js         # Primary entry point — no TradingView dependency
├── lib/
│   ├── bars.js               # Persisted OHLCV, incremental Yahoo Finance fetch
│   ├── indicators.js         # Pure port of the Pine indicator (see reference/)
│   └── report.js             # Shared signal detection + Telegram formatting
├── data/bars.db              # SQLite: table `bars(symbol, date, open, high, low, close, volume)`
├── data/signals.csv          # Append-only historical log of every fired signal (never trimmed)
├── reference/
│   ├── macd.txt               # Pine source for CM_MacD_Ult_MTF (historical reference only)
│   └── indicatorSuite.txt     # Pine source for "MACD & RSI Smart Momentum Pro" — the ground truth lib/indicators.js ports
├── legacy/
│   ├── scan_watchlist.js      # Original CDP-based scanner (local cross-check only)
│   ├── scan.bat               # Launches TradingView + runs legacy/scan_watchlist.js
│   └── launch_tv_debug.bat    # Launches TradingView Desktop with CDP enabled
├── .github/workflows/scan.yml # workflow_dispatch trigger, runs scan_headless.js, commits data/bars.db
├── telegram.js                # sendMessage(text) → Telegram Bot API
├── watchlist.txt               # One symbol per line. # lines are comments.
├── telegram.config.json        # { "botToken": "...", "chatId": "..." }
└── package.json
```

## Data Persistence (`lib/bars.js`)

All symbols share a single SQLite file, `data/bars.db`, opened via Node's built-in `node:sqlite` (`DatabaseSync`) — no native dependency, but it's an experimental Node API (stable without a flag since Node 22.5; the workflow and any local run need Node ≥22). One table: `bars(symbol, date, open, high, low, close, volume)`, primary key `(symbol, date)`. On each run, per symbol:
1. Query the last stored date for that symbol.
2. If that's already the last *closed* session (see below), skip the fetch entirely.
3. Otherwise re-fetch a 10-day trailing window ending at the cutoff, not just bars after the last stored date.
4. If no rows exist yet for the symbol, do one full backfill (~750 calendar days, matching the Pine script's `max_bars_back=500`).
5. Upsert fetched rows (`ON CONFLICT DO UPDATE`), then delete all but the most recent 400 rows for that symbol.

### Only completed sessions are stored

`lastClosedSessionDate()` returns the newest date whose US regular session (09:30–16:00 ET) has finished, and any fetched bar newer than that is discarded.

This matters because **Yahoo starts building the daily candle from pre-market trades**. The scan is dispatched pre-open (15:05 Israel; the US opens 16:30 Israel, or 15:30 during the few weeks a year when US DST is active and Israel's is not), so without this guard every run stored a partial bar for the current day — roughly a tenth of the day's volume and a pre-market print as the close. A pre-open run therefore reports on the **previous** completed session, which is the intent.

The guard is expressed as "has this session closed?" rather than "is this today?" so it also holds for a delayed dispatch, a mid-session manual run, and an after-close run (which correctly picks up that day's finished bar).

The 10-day trailing re-fetch in step 3 exists because the old "fetch only after `lastDate`" logic could never correct a bar once written. It also picks up Yahoo's post-close volume revisions, which are common in the first days after a session.

### Split detection (`isRebased()`)

Yahoo retroactively re-adjusts a symbol's **entire** price history when it splits, so stored bars stop sharing a price basis with newly fetched ones. Upserting the re-fetch window can't repair that — the bars *outside* the window are the ones now on the wrong basis, leaving a fake discontinuity that reads as a genuine crash rather than an error. Simulated on AAPL, a 2:1 split inverts `Trend`, drops RSI from 43 to 20 and swings the MACD line from +6.9 to −38.2, and would persist for ~200 trading days until the stale bars age out.

The trailing re-fetch window overlaps stored bars, which is what makes this detectable without a split calendar: if a bar already held comes back with a close differing by more than `REBASE_TOLERANCE` (2%), the symbol's rows are dropped and fully re-backfilled. The tolerance clears float/vendor noise while sitting far below the smallest split ratio in common use (5:4 = 25%).

Migrated from the original one-CSV-per-symbol layout (`data/bars/<SYMBOL>.csv`) to cut down on repo file sprawl (67 files → 1) and get indexed queries instead of hand-parsed CSV.

No indicator state is cached — every run recomputes RSI/MACD/EMA/ATR/ADX fresh from the full stored OHLCV array (~500-800 rows, sub-10ms). Only raw price/volume history persists.

## Indicator Port (`lib/indicators.js`)

A pure function, `computeIndicators(bars)`, ported from `reference/indicatorSuite.txt` ("MACD & RSI Smart Momentum Pro [Swing Edition]"). Validated against live TradingView scrapes — RSI, ADX, Histogram, MACD line, ATR Trailing Stop, Trend, Score, Signal, and Warning all matched exactly (aside from trivial volume-figure rounding from a different data vendor).

Key implementation notes:
- **EMA(12)/EMA(26) → MACD line, EMA(9) signal, histogram** — matches `indicatorSuite.txt`'s `ta.ema(macdLine, signalSmoothing)`. Note this differs from `CM_MacD_Ult_MTF` (`reference/macd.txt`), which uses an **SMA** signal — the two indicators' histograms diverge slightly near zero-crossing points. `lib/indicators.js` follows the EMA-signal version since that's the actual production indicator whose table (RSI/Histogram/Trend/Score/etc.) this scanner reports on.
- **RSI, ATR, ADX/DMI** — Wilder's RMA smoothing (`rma()`), not SMA — matches Pine's `ta.rsi`/`ta.atr`/`ta.dmi` builtins.
- **EMA seeding** — `ema()` stays `null` until `length` values exist, then seeds the recursion with the SMA of those values, matching Pine's `ta.ema`. Seeding with the first value instead leaves a seed-error residue that decays too slowly to disappear within the 400-bar retained window (~2% of it survives for a 200-length EMA), which showed up as a median 0.48% EMA200 discrepancy, worst case 2.6% — enough to flip `priceAboveEMA`, worth 2 of the 8 confluence points, for any symbol near its EMA200.
- **HTF Trend** — not computed separately. The Pine script's higher-timeframe input defaults to `"D"` and this always runs on daily bars already, so `HTF Trend` is always identical to `Trend (EMA)` in this configuration (confirmed against live scrapes).
- **Pivot-based divergence** (`ta.pivothigh`/`ta.pivotlow`, lookback 14) — a pivot can only be confirmed once 14 *newer* bars exist past it. Like Pine, `pivotHigh`/`pivotLow` therefore report the pivot's value at the **confirmation bar**, 14 bars after the pivot itself — so today's bar *can* carry a divergence flag (confirming a pivot from 14 bars ago), and the `highs[i - divLookback]` / `lows[i - divLookback]` lookups in the histogram-divergence block line up with it. Indexing the pivot at its own bar instead is wrong twice over: it leaks lookahead, and since the report only ever reads the newest bar it puts every pivot permanently out of reach, making divergence and the `⚠ TOP/BOTTOM FORMING` warnings unreachable dead code.
- **ATR Trailing Stop** — sequential, stateful per-bar loop (`indicatorSuite.txt:371-403`), not a simple formula — ports directly.
- **Confluence score, confirmation bars, signal cooldown** — pure bar-index bookkeeping, ports directly.

## Signal Detection (`lib/report.js`)

Both scanners import this module, so behavior never drifts between the headless and legacy paths.

**Every signal fires only on the bar its triggering event actually happened on** — both remaining lookback constants (`MACD_LOOKBACK_DAYS`, `RSI_RECLAIM_LOOKBACK_DAYS`) are `1`. No persisted "already alerted" state is needed: the event is derived fresh each run from the bar history itself, and a crossover is only ever today's crossover.

The MACD lookback (and, while it existed, the ATR Reclaim lookback) were originally `5`, on the reasoning that a signal is still "recent/early" for a few days after the cross. In practice that turned one event into five consecutive reports of the same thing. Over the ten sessions to 2026-08-05, **65% of MACD TURNED GREEN lines and 47% of ATR RECLAIM lines were re-announcements** of an event already sent on an earlier day (average green run: 2.78 trading days), and the 2026-08-05 report named 56 of 91 watchlist symbols across 85 lines on a day the watchlist was *down* 0.37% with 36 advancers. It also polluted `data/signals.csv`, which keys rows on `(date, symbol, signal)` and so logged one crossover up to five times under five different dates — enough to skew any hit-rate research over that file. `signals.csv` is the record of what fired and when; the Telegram report is a feed of what happened today. Don't widen these back out.

| Signal | Condition |
|--------|-----------|
| ⚡ MACD TURNED GREEN | Histogram crossed from ≤0 to >0 on today's bar, **AND the MACD line is still negative**. The early-bottom case the section is named for. No standalone Telegram section; it surfaces only inside 🔥 MACD Green + Strong Trend, once per episode — see "2026-11-12 reassessment" below. |
| ⚡ MACD TURNED POSITIVE | The MACD line itself crossed from ≤0 to >0 on today's bar, **AND the histogram is positive** (line above its own signal line). A more mature momentum confirmation than TURNED GREEN. **Also requires ADX ≥ `MACD_STRONG_TREND_ADX`** (25) — see below. **Section hidden 2026-11-12** (see the reassessment below); still detected and logged. |
| 📈 RSI RECLAIMED 30 | RSI crossed from ≤30 to >30 on today's bar (`detectRsiSignals()`) — fires once, the exact day it pops back out of oversold, not the day it dropped below 30 and not on subsequent days it happens to still be above 30. **Also requires ADX ≥ `RSI_RECLAIM_MIN_ADX`** (20) — see below. No standalone section; shows as an "also RSI reclaimed 30" marker on MACD Green names. |
| 📊 VOLUME SURGE | `volumeRatio` (today's volume vs 20-day average, from `lib/indicators.js`) is ≥ `VOLUME_SURGE_THRESHOLD` (1.75x), AND today's close is above yesterday's close (`detectVolumeSignals()`). Unlike every other signal here, this is a **state check, not an event** — it fires every day volume stays elevated on an up day, not just the first day, by design (sustained high-volume buying is itself noteworthy each day it continues). Note this is **not** the same knob as `volumeSurgeMultiplier` (1.5) in `lib/indicators.js`, which feeds the confluence score and the SURGE/ABOVE AVG cell and is held at the live Pine input's value — the report threshold was raised to 1.75 on 2026-08-12 to cut the fat tail of market-wide volume days (p90 dropped from 11 lines to 7, worst day from 45 to 33). Telegram line included the volume ratio. **No longer displayed as of 2026-11-12** (no edge over the average stock — see the reassessment below); still detected and logged. |
| 🔥 BULLISH FVG FORMED / RETEST | `lib/fairValue.js`'s `detectFvgSignals()` — a Fair Value Gap (3-candle price imbalance) ported from LuxAlgo's public Pine indicator, and its retest (price returning to an unfilled gap and finding support). Not part of `lib/indicators.js`. **Gap formation also requires a displacement filter** (`FVG_DISPLACEMENT_ATR_MULT`, 1.0x ATR(14) on the impulse candle) — see below, including why this is a provisional, not fully cross-validated default. Neither is displayed as of 2026-11-12 (the FVG Retest + RSI Reclaim combo was hidden — see the reassessment below); both are still detected and logged. |
| 🔥 VWAP RECLAIM | `lib/fairValue.js`'s `detectVwapSignals()` — price crossing back above a rolling 20-day volume-weighted average price (a daily-bar stand-in for intraday VWAP; see below for why). Only ever displayed inside the RSI ≥ 70 combo, which was hidden 2026-11-12; still logged. |
| 🔥 BULLISH DIVERGENCE (Strong Trend) | `indicators.js`'s own `row.divergence === 'BULLISH DIV'` (already pivot-confirmed on this exact bar — no separate crossover check needed, see the Indicator Port section above), **AND ADX ≥ `BULLISH_DIV_MIN_ADX`** (20) — see below. Shown as 🔥 Bullish Divergence + Strong Trend (Confluence) — reinstated 2026-11-12, see below. |

The two MACD signals are now mutually exclusive by construction: TURNED GREEN requires a negative MACD line and TURNED POSITIVE requires a positive one. The `macdLineVal < 0` gate on TURNED GREEN is what makes the signal mean something. Ungated, a histogram crossing up while the line is already positive is ordinary re-acceleration inside an existing uptrend, and in a broad bounce it fires across the whole list at once — 47 of 91 symbols on 2026-08-05, i.e. a signal firing on half the watchlist, which says nothing beyond "the market went up". Those names still surface under TURNED POSITIVE on the day their line actually crosses zero.

**Why TURNED POSITIVE also requires a positive histogram.** The signal line is a lagging EMA of the MACD line, so after a sharp drop and bounce the line can cross zero while still sitting *under* a signal line decaying down from the prior run — LLY on 2026-08-06 crossed to macd +1.94 with signal 6.55 and histogram −4.61, and fired under the old line-only rule. That's recovering momentum, not confirmed momentum, and the numbers agree: across the 536 zero-crosses in `data/bars.db`, the 56 with a non-positive histogram averaged **−0.49%** over the next 10 sessions at a 39% win rate, against **+2.50%** and 57% for the 478 that had the histogram above zero. The gate drops ~11% of crosses and is what earns the section's "Confirmed Positive Momentum" title.

**Why TURNED POSITIVE also requires price not be too extended above its ATR Trailing Stop.** TURNED POSITIVE is a lagging confirmation — by the time the MACD line crosses zero, price has usually already reclaimed its ATR Trailing Stop days or weeks earlier, so the gap between price and that stop at cross time tells you whether you're catching the move early or chasing an already-stretched one. Recomputing `lib/indicators.js` over the full `data/bars.db` history for the 26 TURNED POSITIVE events since 2026-08-20 and splitting on `(price - atrTrailingStop) / atrTrailingStop` at cross time: the 12 nearest their stop averaged **+0.05%** at 5 sessions (56% win), while the 12 furthest (gap up to 37%) averaged **−5.52%** (30% win) at 5 sessions and −4.40% (20% win) at 10. `MACD_POSITIVE_MAX_ATR_EXTENSION_PCT` (15) in `lib/report.js` gates on this — provisional, not tuned, and worth re-checking once more sessions accumulate past 2026-08-20.

**Why RSI RECLAIMED 30 also requires ADX ≥ 20.** Recomputing `lib/indicators.js` over all 469 reclaims in `data/bars.db` history and splitting on ADX at cross time: the 103 with ADX < 20 (choppy/range-bound) averaged **−3.39%** at 10 sessions (32% win) and **−6.55%** at 20 (22% win) — a fakeout more often than not — against **+2.02%** (58% win) and **+5.01%** (64% win) for the 362 with ADX ≥ 20. `RSI_RECLAIM_MIN_ADX` (20, `lib/report.js`) gates on this — 20 isn't a new tuned number, it's `lib/indicators.js`'s own `adxThreshold` default, reused rather than inventing a second cutoff. `MACD TURNED GREEN` shows the same direction (ADX ≥ 20 outperforms: +3.63%/64% win vs +2.32%/53% win at 10d, n=451 vs n=361) but stays net positive either way, so it isn't gated — this treatment is for a signal whose weak-ADX bucket goes negative, not just weaker. The legacy CDP scanner doesn't scrape ADX, so `detectRsiSignals()` treats a missing `adx` as "don't gate" rather than suppressing there.

**MACD Green has no standalone Telegram section.** Alone, its win rate (52-61% depending on horizon) is weaker than the confluence section it feeds into, so as of 2026-09-22 it's dropped from the per-signal loop in `formatTelegramMessages()` — it only surfaces via `🔥 MACD Green + Strong Trend`. `detectMacdSignals()` still tags every occurrence (needed for that combo, and `data/signals.csv` still logs standalone `MACD TURNED GREEN` rows for research) — this is a display-only change, not a removal of the signal like ATR Reclaim's.

**(Superseded 2026-11-12: Bullish Divergence + Strong Trend is a report section again, and RSI Reclaimed 30 shows as a marker on MACD Green names — see the reassessment below.) RSI Reclaimed 30 and Bullish Divergence + Strong Trend had no Telegram display at all, standalone or combo, as of 2026-09-22** — see the two "Removed" sections below. `detectRsiSignals()`/`detectDivergenceSignals()` still tag every occurrence of both for `data/signals.csv` logging.

### Removed: MACD Green + Volume Surge, and RSI Reclaim + Volume Surge confluence sections

Both were originally shipped on small-sample watchlist evidence: `MACD TURNED GREEN` + `VOLUME SURGE` on 59 same-day occurrences in `data/bars.db` (+3.85%/64% win at 10 sessions), `RSI RECLAIMED 30` + `VOLUME SURGE` at a tightened 2.0x volume ratio on 38 occurrences (+7.69%/82% win at 20 sessions, later +13.15%/85% at 30d). Both looked solid at the time and shipped.

They didn't hold up once tested against broader, independent stock universes — the same `research/` brute-force tooling used to find Bullish Divergence + Strong Trend, pointed at three more datasets (all 200 trading days each, fetched separately from `data/bars.db`): the S&P 500 (503 symbols, `research/universe.db`), Nasdaq-100/QQQ (101 symbols, `research/nasdaq100.db`), and a combined watchlist+QQQ set (174 symbols, `research/watchlist_qqq.db`):

| Combo | Watchlist (2yr) | S&P 500 (200d) | Nasdaq-100 (200d) | Combined (200d) |
|---|---|---|---|---|
| MACD Green + Volume Surge (10d) | 64% win | 46-49% win | 29-50% win | 46-61% win |
| RSI Reclaim + Volume Surge (20-30d) | 82-85% win | 38-48% win | 43-50% win | 48-57% win |

Both went weak-to-flat, sometimes worse than a coin flip (MACD Green + Volume Surge hit 29% win on Nasdaq-100 at 20d, with a negative average return) — off the watchlist they're not real. Bullish Divergence + Strong Trend replicated on all three broader datasets, which looked like the opposite pattern at first — see below for why it got removed anyway.

Before removing, a dozen candidate fixes were tried on each (ADX gates at 20/25, a higher volume-ratio cutoff, RSI-50 cross, ATR reclaim same day, above-EMA200, a third confluence leg) across all four datasets, looking for something that would behave the way `bullFading` did for MACD Positive (see the follow-up MACD Positive research below) — consistently better everywhere. None did; every candidate helped on some datasets and hurt on others, or collapsed the sample to single digits with untrustworthy swings. Concluded these are watchlist-specific artifacts (or plain small-sample overfitting), not fixable interactions, and removed both sections. `RSI_VOLUME_COMBO_MIN_RATIO` (the report-section-only volume threshold this combo used) was deleted along with it.

### Removed 2026-09-22, reinstated 2026-11-12: Bullish Divergence + Strong Trend confluence section

*Reinstated 2026-11-12 — the removal below judged it on absolute win rate; scored against the same-day average stock it was the most consistent signal in the log. See the reassessment below. What follows is the original removal write-up, kept for the history.*

This one's discovery story is the opposite of the two above, which is exactly why it took longer to catch. `indicators.js`'s pivot-confirmed bullish divergence flag (`row.divergence === 'BULLISH DIV'`) had never been wired into any signal before this session — see "Momentum and Volume cells" below for the sibling story of *why* some indicator fields go unused. Found by running `research/brute-force.mjs` against the S&P 500 (503 symbols, 200 trading days each, `research/universe.db`): paired with ADX ≥ 20, n=157 at 20 sessions (+4.05%/71% win), n=144 at 30 (+5.68%/70% win) — beating both legs alone and, unusually, getting *stronger* in the more recent half of that dataset's history rather than weaker. It then replicated on Nasdaq-100/QQQ (80%/73% win) and the combined watchlist+QQQ set (72%/64% win) — three independent broader datasets all agreeing, the strongest cross-validation of anything found this session. Shipped on that basis.

It never actually worked on the watchlist itself. Checked directly against `data/bars.db` (both the full ~2-year history and just the last 200 trading days, to match the other datasets' window): 49-53% win at every horizon, trending *down* as the horizon lengthens (53% at 5d → 49% at 30d on full history) — the opposite of its behavior everywhere else. The combined watchlist+QQQ set's 72%/64% had looked like confirmation, but the edge there was apparently coming entirely from the ~70 QQQ-only names in that 174-symbol set, not from the ~104 watchlist symbols sitting inside it. The lesson generalizes: a combo validating on a broader universe is necessary but not sufficient — it still has to be checked against the actual symbols the scanner runs on, not just "a big diverse sample that happens to contain them." `BULLISH_DIV_MIN_ADX` (20, `lib/report.js`) and `detectDivergenceSignals()` are kept (unlike `RSI_VOLUME_COMBO_MIN_RATIO`, which was deleted) since `data/signals.csv` still logs occurrences for research — removing the Telegram section didn't require removing the underlying detection.

**MACD Green + Strong Trend confluence section, and the same ADX gate on TURNED POSITIVE.** Recomputing over full `data/bars.db` history: `MACD TURNED POSITIVE` (already extension-gated) goes from n=437 (30d +9.06%/64% win) to n=43 with ADX ≥ 25 (30d +11.12%/79% win) — and unlike almost every other combo tested this session, the two halves of history barely diverge (77% vs 81% win at 30d), not a result carried by one bullish period. `MACD_STRONG_TREND_ADX` (25) gates `TURNED POSITIVE` directly on this. The same threshold, applied to `MACD TURNED GREEN` instead, surfaces the `🔥 MACD Green + Strong Trend (Confluence)` section: n=299-301 across horizons, 10d +4.62%/70% win, 30d +9.98%/70% win, the largest-sample combo found this session — though this one *does* show real regime skew between history's two halves (unlike the TURNED POSITIVE gate above), so read its win rate as "clearly better than MACD Green alone" rather than a precise, stable number. One constant, `MACD_STRONG_TREND_ADX`, covers both since the same MACD-momentum + ADX ≥ 25 relationship showed up independently for both signals. 25 is stricter than `RSI_RECLAIM_MIN_ADX` (20) — the data supported a tighter cutoff for these two specifically, not a case of picking a different number for the sake of it.

**Researched but not shipped: MACD TURNED POSITIVE + `↓ BULL FADING`.** A brute-force sweep of `macdPositiveRaw` (ungated) against every other flag in `research/features.mjs`, run against a 174-symbol combined watchlist+QQQ set (200 trading days each), found one combo that passed the split-period check: pairing with the indicator's own `↓ BULL FADING` warning (momentum already decelerating right at the cross) — counterintuitive, but real: adding it on top of the existing extension + ADX ≥ 25 gates improved 30-session win rate on **all four** datasets (watchlist 68%→84%, S&P 500 51%→58%, Nasdaq-100 63%→90%, combined 64%→88%). Not shipped yet — the gated samples are thin (n=10-25 depending on dataset), and an already-infrequent signal would become rarer still. Worth watching for a few more weeks of live data before deciding. If shipped, it would be `warning === '↓ BULL FADING'` added to `detectMacdSignals()`'s existing TURNED POSITIVE condition, not a new signal.

### Combo matching windowed to +/-3 trading days, and the "fair value" family (FVG, VWAP)

`research/brute-force.mjs` originally required both flags in a combo to be true on the *exact same bar* — needlessly strict for signals that naturally confirm a few days apart, and the reason Bullish Divergence + Strong Trend above needed same-day co-occurrence to even register as a combo. Fixed to match within `+/-WINDOW` trading days (same symbol, default 3), anchored on the *later* of the two occurrences (the day you'd actually know both had fired) — verified `--window=0` reproduces the exact old same-day results before trusting anything found with the wider window.

Also added `lib/fairValue.js`: signals outside the MACD/RSI/ATR family entirely, on the theory that everything found so far was a variation on momentum/trend-strength and the search needed genuinely different mechanics. **Bullish Fair Value Gap** (`detectFvgSignals()`) is ported from LuxAlgo's public "Fair Value Gap [LuxAlgo]" Pine indicator (threshold=0, its default) — a 3-candle price imbalance (`low[i] > high[i-2]` AND `close[i-1] > high[i-2]`, the middle candle's close confirming it's not just a wick), with a bounded backward scan (`FVG_RETEST_LOOKBACK` = 15 bars) for RETEST: price dipping back into the nearest still-unfilled zone and closing back above its bottom — the actual ICT/SMC entry, not just the imbalance. **VWAP Reclaim** (`detectVwapSignals()`) is a rolling 20-day volume-weighted average price — the daily-bar equivalent of intraday VWAP, since this project has no tick data — with price crossing back above it. Both are pure OHLCV functions, no dependency on `lib/indicators.js`, and are imported by both `research/features.mjs` and `lib/report.js` from the same module so research and production can never drift on their definitions (Bollinger/Donchian, also added to `research/features.mjs` this round, stayed research-only — nothing shipped depends on them).

Rerunning the windowed brute-force across all four datasets surfaced something important before anything shipped: **every top combo from the watchlist-only run (`adx25 + bollingerLowerReclaim`, n=1400+, 65-77% win; `adx25/adx20 + rsiOversoldState`, similarly huge) collapsed to 51-60% — a coin flip — on all three broader datasets.** Mirror image of the Bullish Divergence failure: strong on the watchlist, doesn't generalize anywhere else. None of those shipped. Instead, the bar was raised to "passes the split-period OOS check on 2+ independent datasets simultaneously" — 35 of 406 pairs cleared that, and four were strong and clean enough to ship:

| Combo | Horizon | Watchlist | S&P 500 | Nasdaq-100 | Combined |
|---|---|---|---|---|---|
| `MACD TURNED GREEN` + ADX ≥ 25 *(already shipped above)* | 10d | n=366, 65% | n=791, 57% | — | n=267, 60% |
| `BULLISH FVG RETEST` + `RSI RECLAIMED 30` | 5d | n=109, 61% | n=205, 62% | — | n=101, 61% |
| `MACD TURNED GREEN` + `RSI RECLAIMED 30` | 10d | n=124, 65% | — | n=62, 63% | n=104, 62% |
| RSI ≥ 70 (state) + `VWAP RECLAIM` | 5d | n=144, 63% | — | n=56, 63% | n=93, 63% |

The FVG Retest + RSI Reclaim row is the strongest of the three new ones — it's the only new combo validated including the full S&P 500 (not just momentum-tilted universes), and the win rate barely moves across all three (61/62/61%). RSI Overbought + VWAP Reclaim is a momentum-*continuation* read, not an oversold bounce like the others — price is already strong and just reclaimed its own volume-weighted fair value after a dip, hence its distinct section title. `VWAP_RSI_OVERBOUGHT_THRESHOLD` (70, `lib/report.js`) is this combo's own constant, unrelated to the RSI-oversold constants elsewhere. `MACD TURNED GREEN` + `RSI RECLAIMED 30` and `MACD TURNED GREEN` + ADX≥25 above share the same left-hand signal but are independent sections — a symbol can appear in both, neither, or one.

None of these four show the tight split-half consistency `bullFading` or the ADX gate on TURNED POSITIVE showed — expect the usual regime skew (stronger in the earlier half of each dataset's history) rather than a flat, precise number. They shipped on cross-dataset agreement, the same bar Bullish Divergence passed before failing the watchlist-specific check — worth remembering that bar has been wrong before and re-checking these against a few more weeks of live data as it accumulates.

### Bullish FVG Retest + RSI Reclaim was shipped broken, then fixed and re-tuned

The row above (n=109/205/101, 61-62% win at 5d) was validated using `research/brute-force.mjs`'s windowed match — flags counted as a combo if they fired within `+/-3` trading days of each other, anchored on the later occurrence. But the first ship of this section only checked whether both signals were true on the *exact same* result entry, since a live daily scan only ever computes "today's" signals. Checked directly against all four datasets: that same-day version fired **0 to 8 times total**, across hundreds of trading days each — it never reflected what was validated and essentially never displayed.

Fixed with `detectFvgRsiConfluence()` (`lib/report.js`): computed per symbol in `scan_headless.js` from the raw `bars`/`rows` history (not the single-day signal arrays), it fires on today's bar if today hosts one of the two signals and the other fired within the last `FVG_RSI_COMBO_WINDOW` (3) trading days, today included. A live scan can only ever anchor on "today" — there's no future bar to look ahead to — so this is the correct one-sided version of the backtest's two-sided window, and was checked for lookahead bias directly (evaluating a bar before its own window's RSI reclaim happens correctly returns false).

While fixing this, also revisited the underlying FVG retest logic itself (`lib/fairValue.js`):

- **Multi-zone tracking fix**: `detectFvgSignals()` previously stopped scanning backward for an open zone the moment it hit the *first* mitigated one, even if an older, still-unmitigated zone existed further back. Fixed to check every unmitigated zone in the lookback window. In practice this barely moved any number (OLD vs FIXED differ by ~1pp everywhere) — a correctness fix, not a performance lever.
- **Displacement filter, shipped as the new default** (`FVG_DISPLACEMENT_ATR_MULT` = 1.0, `lib/fairValue.js`): requires the impulse candle's body to be at least 1x its own rolling ATR(14), filtering out gaps formed by insignificant candles. Re-running the windowed backtest with this filter on: watchlist 10d win 41%→**76%** (n=227→33), 30d 53%→**79%** (n=227→33). **But it made the S&P 500 result worse, not better** (10d 62%→52%, 30d 43%→**34%**, n=249→44) — the identical "strong on the watchlist, weak on the broader market" pattern that already got Bullish Divergence removed once in this same file. A volume filter (1.75x, matching `VOLUME_SURGE_THRESHOLD`) was also tested and was just noisy either way (42-73% depending on dataset/horizon, n=14-28) — not shipped.

The displacement filter was shipped anyway, on explicit instruction, not because the cross-dataset evidence supports it — this file's own established bar (cross-dataset agreement) says it shouldn't have been. Flagging this plainly so it isn't mistaken for a validated decision later: **if this section's live performance disappoints, the displacement filter is the first thing to suspect and the easiest to revert** — pass `{ dispMult: 0 }` to `bullishFvg()` (or change `FVG_DISPLACEMENT_ATR_MULT` to `0`) to go back to the un-filtered, more broadly-validated version.

VOLUME SURGE is the one exception to the event-not-state pattern used elsewhere in this file — a deliberate choice, not an oversight.

A structural caveat specific to the 200-day universe datasets (S&P 500, Nasdaq-100, the combined set): capped at 200 trading days per symbol, EMA200 never gets enough history to produce a single value (it needs 200 values just for its first output), so `aboveEma200`, `trendBullish`, and `confirmedBuy` were all unusable there (n=0) — any finding involving those flags on those datasets would be meaningless, and none were used. Separately, most other single-signal baselines were also visibly weaker on the S&P 500 (mostly 50-54% win) than on the watchlist (55-63%) — the watchlist is hand-picked toward higher-beta growth/momentum names, where trend-following signals plausibly work better than on the broader index. Treat every signal in this file as tuned to *this* watchlist, not a demonstrated universal market edge.

### Removed: ATR Reclaim (Bullish Confluence)

`detectAtrReclaim()` and `isAtrReclaim()` were removed on 2026-09-22. The signal fired when price crossed from at/below the ATR Trailing Stop to above it on today's bar, gated on `price > ema200` and `htfTrend === 'BULLISH'` ("Bullish Confluence"). It was originally called "Potential Buy" — renamed since the condition (trend-continuation reclaim) wasn't itself a trade recommendation — and later tightened from a static "within 3% of the line" proximity check (which flagged a stock drifting slowly toward its own flat stop every single day, e.g. BRK-B) to a real crossover-on-today's-bar check, the same state-vs-event fix applied to the MACD signals.

It was removed because the gate never earned the "Bullish Confluence" framing and the underlying signal was weak regardless. Recomputing `lib/indicators.js` over all 366 real ATR-stop crossovers in `data/bars.db` history:

| | 5 sessions | 10 sessions | 20 sessions |
|---|---|---|---|
| Gated (production) | +0.60% / 55% win | +0.63% / 49% win | +2.31% / 46% win |
| Fails gate (price below EMA200) | +1.07% / 55% win | +1.49% / 56% win | +2.07% / 48% win |
| Ungated (every crossover) | +0.74% / 55% win | +0.89% / 51% win | +2.24% / 47% win |

The gate didn't add value — at 10 sessions the gated version was *worse* than reclaims happening below EMA200 (+0.63%/49% vs +1.49%/56%) — and the ungated baseline itself hovered near a coin flip. A likely mechanical reason: the ATR Trailing Stop resets to `low − 3 × ATR(10)` on the very bar a reclaim fires, so every reclaim is a fresh full stop-width move by construction, not evidence of trend strength — see the removed "no distance-to-stop figure" rationale this file used to carry, kept here since it still explains why the line looked more actionable than it was: on 2026-08-05 MRVL printed a nominal +37.0% gap against GDX's +16.3% purely because MRVL is more volatile, and MRVL actually closed *down* 3.5% that day.

The signal can be fully reconstructed from `data/bars.db` at any time (as the table above was) — nothing needed to keep logging it going forward. Historical `ATR RECLAIM` rows in `data/signals.csv` predate the removal and remain as a record of what used to fire.

The legacy CDP scanner never could compute this anyway, since CDP only exposes today's ATR Trailing Stop value, not per-bar history — its entries always carried `atrReclaimDaysAgo: null`.

`generateSummary()` still adds its own inline annotations independent of this removed signal (RSI oversold/overbought, mixed trend, divergence, ATR proximity, EMA200 position).

It deliberately ignores the indicator's Momentum and Volume cells. Both were once wired in — `momentum === 'FADING'` → "momentum fading" and `volume.includes('HIGH')` → "high volume" — and neither could ever match: `indicatorSuite.txt:583` emits `ACCELERATING`/`DECELERATING`/`STABLE` for Momentum (`FADING` appears only in the Warning cell, as `↓ BULL FADING`), and `:589` emits `SURGE`/`ABOVE AVG`/`LOW`/`AVERAGE` for Volume. Verified dead across all 36,341 bars in `data/bars.db`, and dead in the legacy CDP scanner too, since it scrapes the same table. They were deleted rather than repaired: `DECELERATING` covers ~20 of 91 symbols on a typical bar and volume surges already have their own section, so "fixing" them would have re-added noise the single-bar signal gating removed.

### 2026-11-12 reassessment: what the report shows now, and why

Replayed the exact production rules (`lib/report.js`'s own detectors) over `data/bars.db` from 2026-02-02 and scored every signal on what price did **10, 15 and 20 sessions (2-4 weeks)** later, as **excess return over the same-day average watchlist stock**. Raw win rate was the wrong yardstick here: the watchlist is high-beta, and from 2026-09-23 to 2026-11-11 the average stock fell 5.5% / 8.7% / 11.1% over 10 / 15 / 20 sessions with only 26-32% of stocks up (QQQ -14.8% peak to trough, 2026-10-06 to 2026-11-05; the share of the watchlist above its 50-day average fell from 69% to 17%). Re-runnable with `node research/reassess.mjs`. The replay reproduces `data/signals.csv` exactly for every date since 2026-09-23 (e.g. 268/268 FVG Retest rows), so it scores what the scanner really said.

Repeats are collapsed to **episodes** (a stock re-firing within `GREEN_EPISODE_COOLDOWN` = 10 sessions of its previous firing is the same episode, scored on its first day). By that definition 42% of the 1,848 rows in `signals.csv` were repeats (FVG Retest 71%, MACD Green 42%, RSI Reclaimed 30 41%, VWAP Reclaim 37%, Volume Surge 33%).

| Section | Episodes (10/15/20d) | Excess vs average stock (10/15/20d) | 15d excess: before logging / live in-sample / out of sample | Decision |
|---|---|---|---|---|
| Bullish Divergence + Strong Trend | 111 / 110 / 109 | **+2.5% ▲ / +3.0% ▲ / +2.5%** | +3.1% (71) / +2.7% (27) / +3.5% (12) | **Reinstated** |
| MACD Green + Strong Trend | 211 / 191 / 187 | **+1.9% ▲ / +1.0% / +1.9%** | +0.6% (125) / +1.1% (42) / +2.9% (24) | **Kept**, once per episode, absorbs Green + RSI |
| Volume Surge | 488 / 481 / 470 | +0.1% / +0.4% / +0.4% | +0.6% / +0.5% / -1.7% | **Removed from report** (65% of all lines, no edge) |
| FVG Retest + RSI Reclaim | 14 / 14 / 14 | -0.9% / -3.2% ▼ / -2.0% | -2.7% (13) / - / -10.2% (1) | **Hidden** |
| RSI ≥ 70 + VWAP Reclaim | 2 / 2 / 2 | too few | - | **Hidden** (fired 3 times in 82 sessions) |
| MACD Turned Positive | 17 / 16 / 14 | -4.3% / +0.6% / -2.4% | -1.3% (14) / - / +14.6% (2) | **Hidden** (fired 5 times in 82 sessions) |

▲/▼ = 90% date-cluster bootstrap interval excludes zero. The bar for trusting a signal is the **same sign in all three independent windows**, not a single ▲: six sections x three horizons x four windows will throw up a few "significant" cells by chance. Only Divergence and Green + Strong Trend clear it.

What changed in the report:
- **Volume Surge removed.** Detection and logging stay; research keeps scoring it.
- **MACD Green + RSI Reclaim folded into MACD Green + Strong Trend.** 17 of its 18 lines were already listed under Green + Strong Trend; those names now carry an "also RSI reclaimed 30" marker. Only the RSI-reclaimed slice looked better (n=17 pooled, 15d excess +3.4% ▲), but too few to justify its own section.
- **Green is listed once per episode.** 21% of its 141 lines in the live period were the same stock re-firing within 10 sessions. 141 firings became 112 listed lines.
- **Bullish Divergence + Strong Trend reinstated**, listed first (larger measured edge).
- **FVG + RSI, RSI ≥ 70 + VWAP, MACD Turned Positive hidden**, not deleted: `detectFvgRsiConfluence`, `VWAP_RSI_OVERBOUGHT_THRESHOLD` and the TURNED POSITIVE gates stay so `research/reassess.mjs` can keep scoring them and a section can come back with a few lines in `formatTelegramMessages()`.
- Report volume over the live period: **502 lines -> 162** (median 1 line a day, max 14).

Findings worth keeping:
- **The edge is relative strength, not "price goes up".** Out of sample both kept sections lost money in absolute terms (Green -4.2% at 10d, Divergence -4.5% at 20d) while beating an average stock that lost 5.5% / 11.1%. Do not read "+2% excess" as a forecast of a rising price.
- **Two sections were the same bug as the FVG one.** MACD Green + RSI Reclaim and RSI ≥ 70 + VWAP Reclaim required a same-day match, but their backtests (and the comments in `report.js`) used a +/-3 day window, so they fired 18 and 3 times in 82 sessions. Widening Green + RSI to +/-3 days was tested (45 / 32 / 30 episodes) and was not clearly better (15d excess -1.1% before live logging), so it stays same-day and is now a marker.
- **The FVG displacement filter does not help on daily bars.** Unfiltered (+/-3 day window, 59 episodes pooled): excess -0.2% / -0.5% / +0.6%; filtered (14 episodes): -0.9% / -3.2% / -2.0%. Neither beats the average stock. The 4H research (`research/fetch-4h-watchlist.mjs`) is a different timeframe and is not contradicted.
- **Expect large swings after any signal.** Within 20 sessions 60-75% of signals fell more than 5% at some point and about 70% rose more than 5%; average worst -9% to -12%, average best +11% to +13%.
- **Buying the next open instead of the signal-day close** changed 15d results by at most 0.6 points, except Volume Surge (-1.0).

Caveats on this analysis: the only clean out-of-sample window is 2026-09-23 onward — one correction, with signals clustered on few dates — and signals after about 2026-10-14 have no 20-session outcome yet. Everything before 2026-09-23 is in-sample for the thresholds.

**Quiet days are normal now.** With these sections, 23 of the 82 sessions to 2026-11-11 (28%) have nothing to report and `scan_headless.js` sends no message (it was 4 of 82). A silent chat is not an outage; the outage signal is the `::warning::Stale scan` annotation on the Actions run.

**Re-check due ~2026-12-10**, when there are four more weeks of out-of-sample outcomes: run `node research/reassess.mjs`. Bring a hidden section back only if its 15d excess is positive in all three windows with at least 10 episodes in each; drop a shown section if its pooled 15d interval is below zero and its out-of-sample excess is negative.

**Same-day follow-up — a broader test did not confirm the edge.** `research/discover.mjs` re-scored the two shown sections plus 22 new daily ideas (relative strength vs SPY, cross-sectional momentum rank, volatility squeeze, trend pullbacks, 126/252-day highs, gap-and-hold, accumulation/money flow, MFI/Stochastic/CCI/RSI(2)/Aroon/PSAR/Ichimoku) on ~540 sessions of the S&P 500 (498 stocks) and of the watchlist (153), with the same excess-over-average-stock yardstick, a Benjamini-Hochberg correction across all 26 signals, and the rule that a winner must be positive in all three time thirds of both universes. **No signal passes — new or shipped.** On the S&P 500, 15d excess: Bullish Divergence +0.6% (q=0.71; thirds -0.7/+0.8/+1.3), MACD Green +0.3% (q=0.75; -0.5/-0.0/+1.5); best new idea (126-day high on 1.5x volume) +0.9%, q=0.36, negative in the most recent third in both universes. The watchlist-only Feb-Nov 2026 result for Divergence (+3.5%, q=0.18) is the same "strong on the watchlist, weak on the broader market" pattern this file has documented before; Divergence was also negative on the watchlist in its earliest third (-4.5%, n=23). Calibration: 40 random signals produce up to +/-0.9% 15d excess on the S&P and +/-2.75% on the watchlist by chance alone, and a signal that peeks 15 days ahead lights up at +8.1% in every third, so the harness detects real edge when it exists. No regime gate (SPY above its 50/200-day average, breadth, SPY volatility) helped consistently — the effect flips sign between the two universes — and no pair of signals reached q < 0.68. **Treat both shown sections as watchlist-observed, unproven leads, not validated edges.** The removals (Volume Surge, the empty combo sections) and the de-duplication stand on noise and redundancy alone. Not yet re-scored this way: the 4H signals in `final.pine`.

### 2026-11-21 ten-year replay: MACD Green + Strong Trend removed

The 2026-11-12 reassessment had ~9 months of data with ~7 weeks out of sample. `research/reassess.mjs` now takes `--db` and `--watchlist-only`, so the exact production detectors were replayed over 10 years of daily bars (`research/long_daily.db`: S&P 500 ∪ Nasdaq-100 ∪ watchlist, 563 stocks, fetched with `research/fetch-universe.mjs --days=2600`), windows 2017-06→2020-12 / 2020-12→2023-12 / 2023-12→2026-11. 15-session excess vs the same-day average stock, episodes only:

| Section | Universe (563) by window | Watchlist by window |
|---|---|---|
| Bullish Divergence + Strong Trend | +0.9% / +0.1% / +0.1% (pooled +0.3%, CI > 0) | +1.3% / −0.9% / +0.5% |
| MACD Green + Strong Trend | **−0.2% / −0.2% / −0.2%** | +0.4% / +0.6% / **−0.8%** (CI < 0) |
| RSI ≥ 70 + VWAP Reclaim (hidden) | +0.4% / +1.4% / +0.6% (n 65-104) | +2.0% / +4.4% / +3.1% (n 19-22) |
| MACD Turned Positive (hidden) | mixed | **negative in all** |

- **MACD Green + Strong Trend removed from the report**: negative in every window on the broad universe, and negative out of sample on the watchlist. Detection and logging stay.
- **Bullish Divergence + Strong Trend kept**, but its edge is small (+0.1% in the two recent windows on the broad universe) — treat it as an idea feed, not a forecast.
- **RSI ≥ 70 + VWAP Reclaim** is the most consistent hidden section in both universes but fires rarely (about once a fortnight across 563 stocks, a few times a year on the watchlist). A candidate to bring back if the 2026-12-10 re-check agrees.
- A 10-year run of `research/discover.mjs` over two disjoint universes (non-watchlist / watchlist), with a new `--vol-matched` baseline (excess vs same-day stocks in the same volatility quintile), found **no new signal** that passes the winner screen: the best (oversold high-volatility stocks in uptrends) was half volatility exposure and has faded to ~0 since 2020. Full numbers: `research/strategy-search/RESULTS.md`, part 5.

### November 2026 signal research: summary

A broad search for a stronger signal (details and every number in `research/strategy-search/RESULTS.md`; tooling in `research/README.md`). Decisions that follow from it:

- **No indicator combination earns a "strong" label.** ~436k MACD/RSI/ATR/oscillator combos × 10 exit rules found high win rates only from a lopsided target/stop or a market-dip regime; as capped portfolios, dip buying, RSI(2) pullbacks and ETF rotation all trailed buy-and-hold SPY.
- **Sell-side mirrors of the buy signals have no edge** — don't add sell sections.
- **Insider open-market buying (SEC Form 4, 2016–2026) has no edge** in large or small/mid caps.
- **One modest, consistent pattern:** "pullback in a strong trend" (well above EMA200, strong 60-day return, short-term pullback via RSI < 50 / MACD histogram < 0 / below the ATR trailing stop, ADX ≥ 20, volatile) beat same-volatility stocks by ~0.4–0.9% over 3 weeks, positive in most years on both the watchlist and the wider universe, losing in 2021–22. Candidate for a dry-run section, not yet shipped.
- **Measure against same-volatility stocks** (`discover.mjs --vol-matched`) for anything that tilts toward volatile names; several apparent edges halved under it.

### 2026-12-10 re-check (data through 2026-12-10)

`node research/reassess.mjs` on `data/bars.db` (155 symbols, 2026-02-02 → 2026-12-10). The out-of-sample window (since 2026-09-23) is a sharp correction: the average watchlist stock fell 8.2% over 15 sessions with only 26% of stocks up (QQQ −9.1% since 2026-07-20), so read raw returns below as market, and excess as the signal.

| Section | Pooled 15d excess (n) | 15d excess: before logging / live in-sample / out of sample | Outcome |
|---|---|---|---|
| Bullish Divergence + Strong Trend [shown] | +2.0% (128) | +3.1% (71) / +2.7% (27) / **−1.4% (30)** | Kept; the out-of-sample window turned negative on 30 episodes — watch it |
| MACD Green + Strong Trend [removed 2026-11-21] | −0.2% (256) | +0.6% / +1.1% / **−1.7% (89)** | Stays removed |
| Volume Surge [hidden] | +0.5% (539) | +0.6% (311) / +0.5% (137) / +0.2% (91) | Meets the letter of the restore rule (positive in all three windows, ≥ 10 episodes) but **not restored**: no interval excludes zero, the 10-year broad-universe replay is ~0, and it would be ~3.8 report lines a day (386 firings in 102 sessions) |
| FVG Retest + RSI Reclaim [hidden] | **−3.7% ▼ (20)** | −2.7% (13) / – / −5.7% (7) | Stays hidden |
| MACD Turned Positive [hidden] | −2.6% (21) | −1.2% (15) / – / −6.1% (6) | Stays hidden |
| RSI ≥ 70 + VWAP Reclaim [hidden] | 3 episodes | too few | Stays hidden; 10-year history is the better evidence |

The restore rule is a necessary test, not a sufficient one. Nothing changes in the report from this re-check. The 10-year numbers (two sections above) and the deflated-Sharpe check of the leading new candidate are in `research/strategy-search/RESULTS.md`, parts 5 and 9.

`getActiveSignals(r)` is the single source of truth for which signals are "firing" on a result entry — both `formatTelegramMessages()` and `lib/signalLog.js` use it, so the Telegram report and the historical signal log can never drift apart.

## Historical Signal Log (`lib/signalLog.js`)

Every run appends one row per newly fired signal to `data/signals.csv` — `date,symbol,signal,price,atr,ema200,rsi,combo`, where `signal` is one of `MACD TURNED GREEN`, `MACD TURNED POSITIVE`, `RSI RECLAIMED 30`, `VOLUME SURGE` (`ATR RECLAIM` appears only in rows written before its removal on 2026-09-22 — see above). Note `VOLUME SURGE` is a state signal, so it can log the same symbol on consecutive days while volume stays elevated — every other signal here logs only once per event. `date` is the bar's actual trading date (from `lib/indicators.js`'s row), not the run's wall-clock date, so a late/manual run still logs against the correct day. Unlike `data/bars.db`, this file is append-only and never trimmed — it's a growing record for later research into which signals actually worked (e.g. cross-referencing against `data/bars.db` price history N days later).

`combo` is the sorted, `+`-joined set of every signal active for that `(date, symbol)` — e.g. a symbol with both `MACD TURNED GREEN` and `VOLUME SURGE` that day gets `MACD TURNED GREEN+VOLUME SURGE` on both of its rows. Added 2026-09-22 so combo win-rate research (e.g. the Green+Volume confluence section above) can group directly on this column instead of re-deriving co-occurrence by joining `(date, symbol)` across rows each time. Rows written before that date don't have it — treat a missing/empty `combo` field as "unknown", not "no combo".

Since every signal is a same-day event (see above), each row is one distinct occurrence — a symbol reappearing for the same signal on a later date is a genuinely separate crossover, not the same one re-logged. Rows written before 2026-08-06 predate that change and *do* contain up to five rows per crossover for the MACD and ATR signals; any analysis spanning that boundary should collapse consecutive-session runs of the same `(symbol, signal)` first.

Rows are keyed on `(date, symbol, signal)` and existing keys are skipped, so a re-run on the same trading day — a manual scan, a retried dispatch — can't append a second copy of a signal already logged and double-count it in that research. The key deliberately excludes price/RSI, which can shift slightly between two runs against the same bar.

## Staleness Guard (`scan_headless.js`)

Before any fetch, the scanner reads `latestStoredSessionDate()` — `MAX(date)` across `data/bars.db`, i.e. the session the *previous* run reported on. After the scan, if the newest session reached by any symbol is not later than that, the run is **stale** and the Telegram send is skipped.

This exists because of a real incident: on 2026-08-04 the scan re-reported the 2026-07-31 bar, because the 2026-08-03 session never made it into `bars.db` (confirmed by reading `data/bars.db` out of commit `9864e9d` — its newest bar is 07-31). The 08-03 session, +3.24% with 78 of 91 symbols advancing, went entirely unscanned, and subscribers received a silent re-send of Friday's report. Nothing in the pipeline noticed, and nothing could have: the message is deliberately dateless (see below), and the run exited green. The 08-03 and 08-04 bars were both backfilled by the next day's 10-day trailing re-fetch, which is why 08-04 then looked like an outsized signal spike.

The guard is on the symptom, not the cause — whatever makes a run land on an already-reported session (a Yahoo publication lag, a rebuild path dropping the newest bar, a double dispatch), it has nothing new to say and must not post. Notes on the design:

- **No new state file.** `MAX(date)` read before `updateBars()` runs already *is* the previous run's session.
- **Warns, doesn't fail.** It emits a `::warning::` annotation so the anomaly is visible on the Actions run page, but exits 0 so the bar-data commit still happens — a stale run often *repairs* older bars, and those repairs are worth keeping.
- **It also covers double dispatches.** A second run on the same day now no-ops instead of re-sending the same alerts (the caveat under "Triggering the Daily Run" is now enforced, not just documented).
- **`--dry-run` still prints the report** under a `⚠ STALE` banner rather than suppressing it, so the guard doesn't blind you while testing signal changes.

## Telegram Report Format

The message carries no title or date line — it opens directly on the first populated section. It always arrives pre-market on a weekday and always summarizes the last completed session (so a Monday message covers Friday), which makes the session unambiguous from context; a date line would only add noise. Don't "fix" this by adding one.

One section since 2026-11-21:

```
*🔥 Bullish Divergence + Strong Trend (Confluence):*
*SYMBOL* $price
  _summary_
```

MACD Green + Strong Trend was taken out on 2026-11-21 (see "2026-11-21 ten-year replay" above); FVG + RSI, RSI Overbought + VWAP, Volume Surge and MACD Turned Positive on 2026-11-12. All are still detected and logged to `signals.csv`. On a day with no divergence signal no message is sent at all — expect most days to be quiet.

Empty sections are skipped entirely, so the message opens on whichever of these is first populated. Within a section, symbols are sorted alphabetically (see `formatTelegramMessages()`), so a symbol keeps its position from one day's message to the next.

Messages are chunked at 3800 chars to stay under Telegram's 4096 limit.

### Sector labels on ETFs

Every line printed for an ETF gets a trailing ` · sector` tag, from `SECTOR_LABELS` in `lib/report.js`:

```
*BOTZ* $34.12 · Robotics & Automation ETF
*XBI* $88.40 (RSI 31.20) · Biotech ETF
```

A ticker like BOTZ or COPX means nothing to a reader who doesn't already hold it, so the report says what it tracks — and names it as an ETF, so a reader doesn't mistake it for a single company. Individual stocks are deliberately **not** labelled — their tickers are the company names, and tagging all 81 would bury the signal rather than add to it.

Labels must not contain Telegram's legacy-Markdown metacharacters (`*`, `_`, `` ` ``, `[`). The API rejects a message with unbalanced markup outright, so one stray underscore in a label kills the whole report rather than just rendering oddly. Adding a new ETF to `watchlist.txt` without adding it here is harmless — `sectorTag()` returns an empty string for anything unlabelled.

**Testing/dry runs:** `node scan_headless.js --dry-run` prints the would-be report to stdout instead of calling `sendMessage()`. Bar data (`data/bars.db`) and the signal log (`data/signals.csv`) still update normally — only the Telegram send is skipped. Always use this when verifying new or changed signal logic; the live channel has real subscribers and a stray test post is noisy for them.

## Triggering the Daily Run

`.github/workflows/scan.yml` only declares `workflow_dispatch` — there is no native GitHub Actions `schedule` trigger. That's deliberate: `schedule` events are best-effort and this repo saw them both fire hours late (skipping the actual scan once a hand-rolled hour guard caught the mismatch) and not fire at all on other days, even after moving the cron off the top of the hour. GitHub Actions' scheduler is simply not reliable enough for a "same time every day" requirement here.

Instead, an **external scheduler calls the GitHub REST API to fire `workflow_dispatch`** at 15:05 Israel time, Mon-Fri:

```
POST https://api.github.com/repos/jakoel/trading-scanner/actions/workflows/scan.yml/dispatches
Authorization: Bearer <PAT with Actions: Read and write on this repo>
Accept: application/vnd.github+json
Content-Type: application/json

{ "ref": "main" }
```

Set up with e.g. [cron-job.org](https://cron-job.org) (free): create a job hitting the URL above with those headers/body, scheduled for 15:05 with the **time zone explicitly set to `Asia/Jerusalem`** (not a fixed UTC offset) so DST is handled by the scheduler itself — no need to juggle two UTC crons the way the old `schedule:` block did. The PAT lives only in the external scheduler's job config, never committed to this repo.

`workflow_dispatch` runs on-demand — no queueing, so no analogue of the schedule delays observed above. Keep the external job to once/day; a second run in the same day has no new bar to report, and is caught by the staleness guard above (it logs a warning and skips the send rather than re-alerting).

The workflow needs **Settings → Actions → General → Workflow permissions → Read and write** enabled, since it commits updated `data/bars.db` back to the repo after each run.

## Known Caveats

- Yahoo Finance is unofficial/unauthenticated — if it ever breaks, Stooq (free, no key, EOD CSV) is the fallback data source to switch `lib/bars.js` to.
- `V` (Visa) appears twice in `watchlist.txt` — both entries share one row set for `symbol = 'V'`, this is expected, not a bug.
- The legacy CDP scanner's `TURNED GREEN`/`TURNED POSITIVE` detection historically sourced its crossover *history* from `CM_MacD_Ult_MTF` (SMA signal) rather than the actual Momentum Pro indicator (EMA signal), because only `CM_MacD_Ult_MTF` exposed real per-bar history via `plots()` at the time. This means the legacy scanner and the headless scanner can occasionally disagree on marginal, near-zero histogram cases (seen with NVO) — the headless version is the more correct one, since it computes true history directly from the actual production indicator's own formula.
- The legacy CDP scanner can't feed either remaining report section (it has no ADX and no divergence history), so since 2026-11-12 it never produces a Telegram report. It's still useful for cross-checking `lib/indicators.js` values, nothing else.
