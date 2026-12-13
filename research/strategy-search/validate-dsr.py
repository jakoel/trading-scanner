"""
Does a candidate survive "we tried a lot of things"?  (deflated Sharpe + purged walk-forward)

  node research/strategy-search/export-features.mjs
  python3 research/strategy-search/validate-dsr.py

Formulas: Bailey & López de Prado probabilistic / deflated Sharpe ratio (the same
ones documented in 51bodila/quant-trading-math level 10, reimplemented here with
the standard library so there is no new dependency):

  PSR(SR*) = Phi( (SR - SR*) * sqrt(T-1) / sqrt(1 - skew*SR + (kurt-1)/4 * SR^2) )
  SR0(N)   = sd(SR_trials) * [ (1-g) Phi^-1(1 - 1/N) + g Phi^-1(1 - 1/(N e)) ],  g = 0.5772
  DSR      = PSR(SR0)      -> probability the true SR beats the best you'd expect from N luck-only tries

Return series: each candidate's events are grouped into non-overlapping blocks of
15 sessions (the holding period); a block's value is the mean excess return of its
events vs same-day stocks in the same 5% volatility bucket. T = blocks with events.
SR is per block (unannualised); candidates and trials share units, which is all DSR needs.

Trials: the cells actually tried while finding these candidates (7 FVG/MACD legs x 4
contexts, 12 pullback rules). N is unknowable (we also ran ~436k combos on other
families), so DSR is shown for N = 10 ... 10,000 using the REAL spread of those trials.

Purged walk-forward: for each test year, pick the best cell by t-stat using only events
that finish >= 15 sessions before January 1 of that year, then score that pick in the
test year. This tests the selection PROCESS, not just the winner.
"""
import numpy as np, pandas as pd, os, math, itertools
from statistics import NormalDist

here = os.path.dirname(__file__)
Z = NormalDist(); G = 0.5772156649

def psr(sr, sr0, T, skew, kurt):
    den = math.sqrt(max(1e-12, 1 - skew * sr + (kurt - 1) / 4 * sr * sr))
    return Z.cdf((sr - sr0) * math.sqrt(T - 1) / den)

def exp_max_sr(n, sd):  # expected best SR among n luck-only trials
    if n <= 1: return 0.0
    return sd * ((1 - G) * Z.inv_cdf(1 - 1 / n) + G * Z.inv_cdf(1 - 1 / (n * math.e)))

df = pd.read_csv(os.path.join(here, '..', '.out_feat.csv'))
df = df[(df.price >= 5) & (df.dollar_vol20 >= 5e6)].dropna(subset=['fwd15']).sort_values(['symbol', 'date']).reset_index(drop=True)
df['date'] = pd.to_datetime(df.date)
udates = np.sort(df.date.unique()); didx = pd.Series(np.arange(len(udates)), index=udates)
df['di'] = didx.loc[df.date].values; df['blk'] = df.di // 15
df['vd'] = df.groupby('date').vol60.rank(pct=True)
df['vb'] = (df.vd * 20).clip(upper=19.999).astype(int)
df['vm15b'] = df.fwd15 - df.groupby(['date', 'vb']).fwd15.transform('mean')
sym = df.symbol.values; N = len(df)

def events(c):  # first-day events, 10-session cooldown
    idx = np.flatnonzero(c); keep = []; ls, li = None, -10**9
    for i in idx:
        if sym[i] == ls and i - li < 10: continue
        keep.append(i); ls, li = sym[i], i
    return df.iloc[keep]

def block_series(e):
    return e.groupby('blk').vm15b.mean()

def stats(e):
    b = block_series(e)
    if len(b) < 20: return None
    x = b.values; sd = x.std(ddof=1)
    if sd == 0: return None
    sr = x.mean() / sd; z = (x - x.mean()) / sd
    return dict(T=len(x), sr=sr, skew=float((z ** 3).mean()), kurt=float((z ** 4).mean()), mean=x.mean(), n=len(e),
                t=x.mean() / (sd / math.sqrt(len(x))))

# ── the cells that were actually tried ──
CTX = {'no filter': np.ones(N, bool), 'above EMA200': (df.ema200_dist > 0).values, 'ADX>=20': (df.adx >= 20).values,
       'strong trend': ((df.ema200_dist >= 0.10) & (df.ret60 >= 0.10)).values}
LEGS = {k: df[k].values.astype(bool) for k in ('fvg_f', 'fvg_r', 'fvg_f0', 'fvg_r0', 'macd_bullx', 'macd_green', 'macd_zerox')}
cells = {}
for (ln, L), (cn, C) in itertools.product(LEGS.items(), CTX.items()): cells[f'{ln} | {cn}'] = L & C
base = ((df.adx >= 20) & (df.vd >= 0.70)).values
PULL = {'below ATR stop': (df.stop_dist < 0).values, 'RSI<50': (df.rsi < 50).values, 'MACD hist<0': (df.hist_atr < 0).values}
TR = {'>=10% EMA200': (df.ema200_dist >= 0.10).values, '>=20% EMA200': (df.ema200_dist >= 0.20).values}
MO = {'60d>=10%': (df.ret60 >= 0.10).values, '60d>=20%': (df.ret60 >= 0.20).values}
for (pn, p), (tn, t), (mn, m) in itertools.product(PULL.items(), TR.items(), MO.items()):
    cells[f'pullback {pn} {tn} {mn}'] = base & p & t & m
S = {}
for k, c in cells.items():
    e = events(c); s = stats(e)
    if s and s['n'] >= 100: S[k] = (s, e)
srs = np.array([s['sr'] for s, _ in S.values()]); sd_trials = srs.std(ddof=1)
print(f'{N:,} stock-days, {len(S)} trial cells with >= 100 events. SR per 15-session block: mean {srs.mean():+.3f}, sd across trials {sd_trials:.3f}, best {srs.max():+.3f}')

CAND = {
    'MACD Turned Green + strong trend': 'macd_green | strong trend',
    'Pullback: RSI<50, >=20% EMA200, 60d>=20% (best part-7 rule)': 'pullback RSI<50 >=20% EMA200 60d>=20%',
    'Pullback: RSI<50, >=10% EMA200, 60d>=10% (loosest RSI rule)': 'pullback RSI<50 >=10% EMA200 60d>=10%',
    'FVG retest, no filter (control: no edge expected)': 'fvg_r | no filter',
}
# negative control: the removed production gate
e = events(LEGS['macd_green'] & (df.adx >= 25).values); neg = stats(e)
print('\n=== DEFLATED SHARPE: probability the true edge beats the best of N luck-only tries (>= 0.95 = survives) ===')
print(f"{'candidate':62}{'T':>4}{'SR/blk':>8}{'t':>6}{'PSR(0)':>8}   DSR at N= " + ' '.join(f'{n:>6}' for n in (10, 30, 100, 1000, 10000)) + '   N where DSR<0.95')
def row(name, s):
    d = [psr(s['sr'], exp_max_sr(n, sd_trials), s['T'], s['skew'], s['kurt']) for n in (10, 30, 100, 1000, 10000)]
    lim = next((n for n in (2, 3, 5, 10, 20, 30, 50, 100, 200, 500, 1000, 5000, 10000, 10**5) if psr(s['sr'], exp_max_sr(n, sd_trials), s['T'], s['skew'], s['kurt']) < 0.95), '>1e5')
    print(f"{name:62}{s['T']:4d}{s['sr']:8.3f}{s['t']:6.1f}{psr(s['sr'], 0, s['T'], s['skew'], s['kurt']):8.3f}   " + ' ' * 10 + ' '.join(f'{x:6.2f}' for x in d) + f'   {lim}')
for name, key in CAND.items():
    if key in S: row(name, S[key][0])
    else: print(f'{name}: not enough events')
row('Green + ADX>=25 (the removed production gate)', neg)
best = max(S.items(), key=lambda kv: kv[1][0]['sr']); row(f'best of all {len(S)} trials: {best[0]}', best[1][0])

# ── purged walk-forward selection ──
print('\n=== PURGED WALK-FORWARD: each year, pick the best cell by t using only events finished >= 15 sessions before Jan 1; score it that year ===')
years = sorted(df.date.dt.year.unique())[2:]
print(f"{'test year':10}{'picked cell':58}{'train t':>8}{'test vm15b':>11}{'(n)':>6}   {'all-cell avg':>12}   {'oracle best':>11}")
picks = []
for Y in years:
    cut = pd.Timestamp(f'{Y}-01-01'); cut_di = int(np.searchsorted(udates, np.datetime64(cut))) - 15
    best_k, best_t, avg = None, -9, []
    for k, (s, e) in S.items():
        tr = e[e.di < cut_di]; te = e[e.date.dt.year == Y]
        if len(tr) < 100 or len(te) < 20: continue
        b = block_series(tr)
        if len(b) < 20 or b.std(ddof=1) == 0: continue
        t = b.mean() / (b.std(ddof=1) / math.sqrt(len(b)))
        avg.append(te.vm15b.mean())
        if t > best_t: best_k, best_t = k, t
    if best_k is None: continue
    te = S[best_k][1]; te = te[te.date.dt.year == Y]
    oracle = max((S[k][1][S[k][1].date.dt.year == Y].vm15b.mean() for k in S if (S[k][1].date.dt.year == Y).sum() >= 20))
    picks.append((te.vm15b.mean(), np.mean(avg)))
    print(f'{Y:<10}{best_k[:57]:58}{best_t:8.2f}{te.vm15b.mean()*100:+10.2f}%{len(te):6d}   {np.mean(avg)*100:+11.2f}%   {oracle*100:+10.2f}%')
p = np.array(picks)
print(f'{"MEAN":10}{"":58}{"":8}{p[:,0].mean()*100:+10.2f}%{"":6}   {p[:,1].mean()*100:+11.2f}%   (picked beat the average cell in {(p[:,0] > p[:,1]).sum()}/{len(p)} years; picked > 0 in {(p[:,0] > 0).sum()}/{len(p)})')
