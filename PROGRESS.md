# Progress

## Phase 0 — Skeleton ✅

- Folder structure per PROJECT_PLAN.md, FastAPI app (`GET /api/health`), Vite + React 19 + strict TS + Tailwind v4 (dark) + Zustand, `.env.example`, root `package.json` + `Makefile`.
- One command to start both: `npm run dev` (or `make dev`). Frontend shows "backend connected".

## Phase 1a — Chart core with sample data ✅

**Sample data** (imported read-only from `My Trading Desk`, which was not modified)
- Only **5m** Nifty 50 history exists there (no 1m). Two Upstox datasets merged: 2022-01-03 → 2026-09-30.
- 88,093 raw bars → 87,915 kept → `data/candles/NIFTY50/5m.parquet` (gitignored), read via DuckDB. Index volume is 0 everywhere.
- Re-create with: `cd backend && uv run python -m scripts.import_nifty_sample`
- Cleaning (`app/data/importer.py`): bars must START in 09:15–15:30 IST, except Muhurat sessions which are kept whole. Dropped 178 stray prints (84× 09:10 pre-open, 84× 15:30, 5× 15:35, 5× 15:55).
- No missing 5m bars inside normal sessions; 67 weekdays have no data (holidays).

**Session labels** (`app/data/sessions.py`, stored per bar in the Parquet `session_type` column)
- Labels are by session TYPE, not weekday (follow-up A, applied after 1a approval):
  - `normal` — full-length Mon–Fri session (included by default)
  - `weekend_full` — FULL-length Saturday/Sunday session, e.g. 2024-01-20, 2025-02-01, 2026-02-01 (included by default)
  - `special_short` — short/broken session on any day, e.g. 2024-03-02, 2024-05-18 (excluded by default)
  - `muhurat` — Diwali Muhurat, any shape, from the calendar list (excluded by default)
  - Precedence: muhurat > not-full-length → special_short > weekend → weekend_full > normal. "Full-length" = first bar ≤ 09:15, last bar ends ≥ 15:30, ≥ 90% of expected bars.
- Muhurat dates are a hard-coded list `MUHURAT_DATES` (2022-10-24, 2023-11-12 [a Sunday], 2024-11-01, 2025-10-21) — **to be replaced in Phase 2 (see below)**.
- Sample data counts: 1,168 normal sessions · 3 weekend_full · 2 special_short · 4 muhurat.
- Which types are shown: `INCLUDE_SESSION_TYPES` in `.env` (default `normal,weekend_full`); API param `sessions=normal,muhurat,…` overrides; UI has a "Sessions" menu (regular sessions are always on).
- Muhurat days (when included) bypass the 09:15–15:30 clip and anchor intraday candles to their own first bar (they run 18:00 or 13:45, not 09:15). special_short sessions keep the 09:15 anchor.

**Resampler** (`app/data/resampler.py`, tests written first and approved)
- 1m/3m/5m/15m/30m/1h/1D/1W, IST, anchored to 09:15 (1h = 09:15…15:15–15:30 partial), weeks Mon–Sun starting on the first trading day, no fake candles, OHLCV rules.
- Sunday Budget session 2026-02-01 joins the week of Mon 2026-01-26 (**rule pending your TradingView check**).
- A timeframe finer than the stored data raises `ValueError`; 1m/3m logic + tests are kept for when 1m data exists.

**API**
- `GET /api/candles?symbol=&timeframe=&from=&to=[&sessions=]` — `from`/`to` are unix seconds (inclusive, on candle START time); source bars are loaded for whole IST days/weeks around the range so edge candles are complete. 404 unknown symbol, 422 unknown/unavailable timeframe (message says what the stored data is).
- `GET /api/symbols` — symbols, base timeframe, available timeframes, data range, default session types.
- Gzip enabled (5m full history ≈ 9 MB raw).

**Frontend**
- Lightweight Charts v5 candlestick chart, dark theme, full screen; wheel zoom, drag pan; crosshair + OHLC/change legend top-left; time axis and crosshair label in IST (`Intl`, Asia/Kolkata).
- Timeframe buttons 1m 3m 5m 15m 30m 1h 1D 1W. **1m/3m disabled with tooltip** ("Needs 1m data … available after Phase 2") — never fabricated.
- Volume pane appears only if the loaded range has volume > 0 (hidden for index data).
- Zustand `chartStore` (session-type selection included) with stale-response protection; default timeframe 15m, last 150 bars visible initially.

**Tests** at the end of 1a: pytest 86 · Vitest 34 (current totals are in the Phase 1b section). `npm run typecheck` clean, `vite build` OK.

**Visually checked in a browser:** chart renders, 15m/1D switching, crosshair + IST date label, legend, disabled 1m/3m, Muhurat toggle, volume pane (using a temporary symbol with volume, since deleted). Not exercised in a browser: removing the volume pane when switching from a symbol with volume to one without (no symbol selector yet; Phase 2).

Known / deferred (by design):
- (Lazy loading / 100k+ performance were done in Phase 1c below.)
- `npm audit` flags a moderate dev-only issue in Vitest's mocker (fix needs a major Vitest bump); not touched.

Run:
```
npm install && npm run setup   # first time only
npm run dev                    # backend :8000 + frontend :5173 -> open http://localhost:5173
npm test                       # pytest + Vitest
npm run typecheck
```

## Phase 1b — Indicators ✅

**Backend math** — `backend/app/indicators/` (pandas/numpy). The chart API and, in Phase 3, backtests both go through `registry.compute()`, so they always agree.
- `basic.py` (sources, SMA, EMA, RMA, stdev, Bollinger) · `momentum.py` (RSI, MACD) · `volatility.py` (true range, ATR, Supertrend) · `volume.py` (VWAP) · `registry.py` (types, params + defaults, validation, warm-up, `compute`) · `service.py` (`compute_indicators`) · `frame.py`.
- Formulas follow TradingView / Pine v5 (approved before implementing): EMA seeded with the first source value; RMA/RSI/ATR Wilder, seeded with an SMA (NaN until bar n-1; first RSI at bar n); population stdev; Supertrend per Pine's `ta.supertrend` (direction **-1 = up**, +1 = down, first value at bar atr_length-1 with direction +1); flat-series RSI = 100; VWAP resets at each IST midnight, NaN until the day has volume, raises `VolumeRequired` on all-zero volume and is intraday-only.
- **Warm-up** = `max(rule, 500)` bars before the first visible bar; Supertrend `max(10 × atr_length, 1000)`. Rules: SMA/BB n · EMA 8(n+1) · RSI 10n · MACD 8(slow+1)+8(signal+1) · VWAP 24 h of bars. `compute_indicators` loads that much earlier history (as much as exists) and discards it.
- **Same series as the chart:** indicators are computed from `get_candles(...)` with the same symbol, timeframe and session filter, so hidden sessions (muhurat, special_short) never leak into values (tested).
- `POST /api/indicators` `{symbol, timeframe, from?, to?, sessions?, indicators:[{id,type,params?}]}` → `{times, indicators:[{id,type,params(normalised),outputs:{name:[value|null]}}]}`. 404 unknown symbol; 422 for bad params/types/duplicate ids, VWAP on zero-volume or on 1D/1W, unavailable timeframe.
- Measured on real Nifty 5m (all 88k bars, 5 indicators): ~0.25 s, ~15 MB raw JSON (gzipped on the wire). Lazy loading / smaller payloads are Phase 1c.

**Warm-up proof test** (`test_indicators_registry.py`): computing from `visible_start − warm-up` equals full-history values to **0.01 absolute (price units)** for every visible bar, for SMA, EMA 20/50/200, BB, Supertrend (10,3) and (7,2), RSI, MACD, VWAP. Run on a seeded random walk AND on the real NIFTY50 5m and 15m series at 6 start points each (skipped automatically if the gitignored Parquet is absent). Measured: with only 100 bars of warm-up Supertrend is still off by 0.03, RSI by 0.13, MACD by 0.07; at 200+ bars all are exact — so 500/1000 has a wide margin.
- VWAP on real data uses synthetic volume (Nifty has none) — it checks the math/warm-up only.

**Frontend**
- **Indicators** menu: add SMA, EMA, Bollinger, Supertrend (price pane), RSI, MACD (own panes), VWAP; per-row show/hide, settings (length / source / multiplier / fast-slow-signal, colours), duplicate, remove; any number of copies (EMA 20 + EMA 50). Invalid input is flagged and never applied (e.g. MACD fast ≥ slow).
- **VWAP disabled with a tooltip + inline note** on zero-volume symbols (Nifty) and on 1D/1W; a saved VWAP shows "unavailable" in the legend instead of failing, and is never requested.
- Legend under the OHLC line: every visible indicator with its value at the crosshair (latest bar when not hovering); Supertrend coloured/labelled up/down; MACD macd/signal/hist.
- Settings persist in `localStorage` (`chart-analyser.indicators.v1`); corrupted/outdated data is repaired or dropped, never thrown.
- Results are cached per symbol/timeframe/sessions and per indicator type+parameters, so stale values are never drawn; 200 ms debounce on parameter edits; colour changes never refetch (reworked in 1c).
- Supertrend is drawn as two lines (up/down colour) that break at flips (see 1b-polish for how). Bollinger has no fill (later: series-primitive plugin).

**Tests** (all pass): pytest **232** (indicators: math 20, registry 67, service 27, API 13; plus the earlier 105) · Vitest **98** (new: catalog 23, request 10, legend 7, seriesData 5, persistence 4, indicatorStore 14). `npm run typecheck` clean.

**Visually checked in a browser** (via a temporary symbol with volume, since deleted): all 7 indicators together, duplicate EMA with a changed length, volume + RSI + MACD pane stacking, settings surviving a reload, VWAP "unavailable" on 1D, and on Nifty (no volume) the VWAP button disabled with its explanation and no volume pane. Not exercised in a browser: switching between a symbol with and without volume (no symbol selector yet; see Phase 2).

Follow-up applied before 1b: session label `budget_weekend` renamed to **`weekend_full`** (2024-01-20 was not a Budget day) in code, tests, `.env.example`/config defaults and the Sessions menu; sample Parquet re-imported.

## Phase 4 — notes for Pine conversion
- Pine `ta.tr` (no arguments) is **NaN on bar 0**, whereas `ta.atr` (and `ta.tr(true)`) uses `high − low` on bar 0. Our `true_range()` follows the `ta.atr` convention (bar 0 = high − low). Converted strategies that use a bare `ta.tr` in their own formulas must respect the NaN first bar; ATR/Supertrend conversions can use our functions unchanged.
- Pine direction convention is kept for Supertrend (`-1` = uptrend, `+1` = downtrend).
- RSI keeps TradingView's order of checks (`down == 0 → 100`, then `up == 0 → 0`), so a flat series is 100.

## Phase 2 — TODO notes carried over from earlier phases
- Replace the hard-coded `MUHURAT_DATES` list (`backend/app/data/sessions.py`) with Upstox market timings / holidays data (and use it to detect special/short sessions instead of inferring from bar counts). **Still open** (2a labels sessions from the bars themselves, see below).
- ~~Browser-test the volume pane hide/show~~ ✅ done in 2a (RELIANCE ↔ NIFTY, both directions).
- ~~Provide 1m data so the 1m and 3m buttons become available~~ ✅ done in 2a.
- Add the Diwali-2026 Muhurat date once published (until the list is replaced). **Still open.**

## Phase 1b-polish ✅ (visual fixes after the 1b review)
- **All indicator lines are straight** (`lineType: LineType.Simple` set explicitly). Pixel-checked on the real chart: every Bollinger segment sits exactly on the straight chord between its two points (149/149 per band).
- **Supertrend breaks at flips.** `up` has a value only on bars with direction −1, `down` only on +1 (tested on a sequence with 1-bar runs and a warm-up gap). Pixel-checked on the real chart: 15/15 sampled points on the former "diagonals" are now empty.
  - ⚠ Correction to the 1b notes: whitespace points do **not** break a Lightweight Charts line (they are dropped and the neighbours are joined), and a point's colour is used for the segment that **leaves** it (not the one that ends at it — my first attempt had it the wrong way round and the diagonals stayed). So the *last* bar of every run carries the transparent colour `rgba(0,0,0,0)`, which hides the segment to the next run. Same mechanism: VWAP no longer joins yesterday's last value to today's first, and any null gap inside a line breaks it.
- **Legend**: compact box with a semi-transparent background (`bg-black/45`), the hovered bar's date/time in IST (`Tue 29 Sep '26 10:45`; 3-letter month forced because newer ICU prints "Sept"), and a ▾/▸ collapse toggle (remembered in `localStorage`). Collapsed = one line (symbol, timeframe, time).
- **RSI pane**: dashed 30 / 70 lines in a brighter grey (50 line removed). **MACD pane**: solid 0 line. Pixel-checked (dashed rows found at the 70/30 prices, solid row at 0).

**Later (not now):** Bollinger band **fill** (shaded area between upper and lower) using a Lightweight Charts *series primitive* plugin.

## Phase 1c — Lazy loading + performance ✅

**Backend**
- `GET /api/candles` takes `limit` (newest N) and `before` (candles that start before this unix time, exclusive); the response has `has_more`. `limit` together with `from`/`to` → 422. Pages stitch exactly into the full series (tested on real data, incl. the session filter). `data/service.get_candle_page`.
- Indicators for a chunk use the same warm-up rules as always (`POST /api/indicators` with `from`/`to` loads the warm-up history before `from` itself). **Chunk test** (`test_indicators_chunks.py`): values computed chunk-by-chunk equal full-history values within **0.01** for every indicator, on real NIFTY 5m/15m and on a synthetic series with volume (incl. VWAP), incl. the bars right at chunk boundaries and a tiny chunk size.

**Frontend**
- **Open** = newest `INITIAL_BARS = 2000` candles. **Scroll near the left edge** (less than one screen — at least 300 bars — left of the view) → the next older chunk is fetched and prepended. Chunk size grows with what is loaded (min 4k, max 20k) because handing data to the chart costs O(bars already loaded) per prepend.
- **No jump, no flicker**: the candle `setData` and the restore of the visible range (`shiftRange`) run in the same tick, so no intermediate frame is painted. Measured in the browser: the visible *time* range before and after a 4000-bar prepend is identical (bars 250–400 → 4250–4400), and the range-change callback fired exactly twice (no intermediate state).
- **Caches** (all in memory, LRU):
  - candles per `symbol|timeframe|sessions` (10 scopes) — switching timeframe back and forth never refetches (tested; also an older chunk that arrives after you switched away is cached for its own scope);
  - indicator values per scope and per **indicator key = type + parameters** (12 scopes). Colour / visibility / id are not part of the key, so recolouring or hiding+showing never refetches; changing parameters fetches only that indicator; two copies with identical parameters share one computation; going back to earlier parameters is a cache hit. A prepended chunk fetches only the missing older range (`missingRanges`), merged in order (`mergeEntry`, overlap-safe). Identical in-flight requests are de-duplicated; a slow response for a scope you left still lands in that scope's cache.
  - Indicator fetches start immediately for new candles (only settings edits keep the 200 ms debounce).
- Heavy updates are sliced: when an indicator has > 20 000 points its series are handed to the chart one per macrotask, so the page stays responsive.
- Dev-only: `window.__chart` (`{chart, candleSeries}`) and `window.__stores` for console checks; `performance.mark("chart:data-set")`.

**Performance (measured in the IDE browser, 120 Hz display, dev server, 7 indicators)**

| What | Result |
|---|---|
| `GET /api/candles?limit=2000` (15m, via the Vite proxy) | 20–40 ms, 210 KB (35 KB gzipped) |
| `POST /api/indicators`, 5 indicators × 2000 bars | ~30 ms, 356 KB |
| **First chart** (page load → candles on screen, 15m) | **~120 ms** (fetch starts at ~70 ms, data set at ~117 ms); indicators on screen ~175 ms. Target < 1 s ✔ |
| Scroll-to-edge → older 4000 bars on screen (6 000 loaded) | ~90 ms (fetch ~60 ms) |
| Pan, 60 bars/frame across **263 475 bars** (3 × Nifty 5m history, temporary symbol) | 120 fps, p95 9.2 ms, max 9.3 ms |
| Zoom 50 ↔ 50 000 bars, and zoom-to-fit all 263k bars | 120 fps, p99 9.3 ms (one ~1 s stall at the very start of the first run, not reproducible in 5 other runs; I attribute it to the IDE tab waking from throttling) |
| Longest single main-thread block while prepending, with N bars already loaded | N = 24k ≈ 0.1 s · 44k ≈ 0.1 s · 104k ≈ 0.3 s · 264k ≈ 0.9–1.2 s |
| Loading the whole 263k history in 15 prepends | 32 s of wall time in my script (it waits ~1 s after each step; the page stays interactive) |

Scrolling and zooming are cheap at any size (Lightweight Charts only draws what is visible). **The cost that grows is a prepend**: `setData` is O(total bars) per series (~1 µs/point), so each prepend at 100k bars blocks ~0.3 s at worst (Nifty 5m's whole history is 88k bars, so ≤ ~0.25 s in practice), and ~1 s at 264k. Known limit; ideas if it matters (Phase 2, when 1m data makes 1M+ bars possible): keep only a window of bars resident in the chart, or down-sample the far-left part.
- The browser's JS heap reached ~1.4 GB after loading 264k bars × 14 series (mostly garbage waiting for GC; not a leak check).

**Tests**: pytest **276** (+44: candle pages 38, chunk equality 6) · Vitest **149** (+51: cache 15, request 10, chartStore 23, indicatorStore 21, legend 8, seriesData 13, view helpers 8, format 8, …). `npm run typecheck` clean, `vite build` OK.

**Visually checked in a browser**: legend (time, collapse + persistence, size), RSI/MACD guide lines, straight Bollinger, Supertrend/VWAP breaks (pixel scans), prepend without jump (time range identical before/after), full-history load on a temporary 264k-bar symbol (deleted again; `frontend/scratch.html` also deleted).

## Phase 2a — Upstox data token, instruments, symbol selector, 1m history ✅

**Scope**: market data only. No live feed (that is 2b), no OAuth (Phase 7), **no order code at all**: the client has only `GET` methods and a test scans `backend/app` for order endpoints/strings.

**Auth / safety**
- `UPSTOX_ANALYTICS_TOKEN` in `.env` (read-only, ~1 year). Never logged; redacted (token, `Bearer …`, JWT-shaped strings, `Authorization`) from every error/job message. It is only sent to Upstox (instrument download sends no auth header; redirects are not followed).
- Expiry: if the token is a JWT, `exp` is decoded **locally** (yours: valid until 2027-09-30). A token past `exp` is reported `expired` without any network call.
- Header badge **"data token valid / invalid / expired / missing / unverified"** (click = re-check; "N d left" when < 14 days). The check is a cheap data call (`GET /v2/market/status/NSE`), not `/user/profile`, cached 5 min server-side. A bad token never crashes the UI: the selector shows the reason, disables only the *fetch* of new history, and stored symbols still open.
- Rate limiting: one shared sliding-window limiter, **20/s · 300/min · 1200 per 30 min** (our own cap; Upstox allows 50/500/2000 but the budget is shared with My Trading Desk). Own backoff on 429/5xx/network errors (exponential + jitter, honours `Retry-After`); no retry on 401/403/other 4xx.

**Data model**: 1m is the single source of truth; every other timeframe comes from our resampler (measured on the real 440k-bar history, limit 2000: 1m 12 ms · 3m 14 · 5m 16 · 15m 31 · 1h 97 · 1D 284 · 1W 261 ms, so no resample cache was needed).
- Storage: `data/candles/<dir>/1m.parquet` + `meta.json` (instrument info + covered 1m date ranges). `NIFTY50` keeps its old folder name (alias); others use the file-name-safe instrument key (`NSE_INDEX_India_VIX`, `NSE_FO_48704`, `NSE_EQ_INE002A01018`).
- Sync: ≤ 28-day windows (Upstox allows 1 month per 1m request), newest first, only the *missing* ranges, coverage saved after each window (resumable, idempotent). History starts 2022-01-01. **Today** is never marked covered: history endpoint up to yesterday, intraday endpoint for today (it returns nothing on a closed day).
- Importer: drops post-close prints (futures show 15:30–15:39 ticks), keeps OI only for futures/options, labels a partly-fetched day by weekday so a Saturday session is not mistaken for a normal day.
- Defaults: **Nifty 50 full 1m from 2022-01-03** (439,943 bars to 2026-10-01), **India VIX** 1m, **current Nifty future** (NIFTY FUT 27 OCT 26, ~120 days). Other symbols on first selection: stocks ~90 days, futures ~120 days; "Load 3 more months" goes 90 days further back.
- Sessions found in the Nifty 1m: 1169 normal, 3 weekend_full, 4 muhurat, 2 special_short (2024-03-02 and 2024-05-18 are 105-bar special sessions; 2024-01-20, 2025-02-01, 2026-02-01 are full-length).

**Validation (one-time, `scripts.validate_5m`)** → `data/validation/5m_vs_upstox_2026-10-03.md`: our 5m built from 1m vs Upstox's own 5m for Mar 2022, Mar 2024 (special Saturday 2024-03-02), Feb 2025 (Budget Saturday 2025-02-01), Sep 2026, incl. every 09:15 bar. **0 mismatches** in all three comparisons (ours↔Upstox, ours↔saved 5m sample, sample↔Upstox). `data/candles/NIFTY50/5m.parquet` stays as a fixture / cross-check.

**Instruments**
- The public NSE instrument file is snapshotted daily to `data/instruments/YYYY-MM-DD/NSE.json.gz` (atomic write, validated: gzip/JSON, ≥ 1000 rows, contains Nifty 50) so old lot sizes / expired contracts stay on disk.
- **launchd job** `com.tradeboss.instruments-snapshot`, **daily 08:30 IST**, installed. Plus a startup fallback (snapshot taken in a background thread if today's is missing and it is past 06:30 IST).
- Search covers indices, NSE stocks (EQ), Nifty futures / CE / PE only, expired contracts never offered; an empty query lists stored symbols first.

**UI**
- **Symbol selector** (header): debounced search, All / Indices / Stocks / Futures / Options chips, per-row badge (`1m` stored · `no 1m` coarser data only · `fetch`), live sync progress ("fetching 1m history 3/4…"), "Sync latest 1m" and "Load 3 more months" for the current symbol. The legend shows the display name (`NIFTY`, `RELIANCE`, `NIFTY FUT 27 OCT 26`) + timeframe. The 1m / 3m buttons enable when 1m data exists.
- **Bounded window**: at most `MAX_WINDOW_BARS = 60 000` candles in the chart. Scrolling left past the cap drops the newest bars and scrolling right fetches them again (`GET /api/candles?after=…`, `has_more_newer`). The indicator cache is trimmed to the same window and refetches only the dropped ranges. Browser check on the real 1m data: 13 older pages kept it at exactly 60 000 bars, strictly ascending, no errors.
- **Volume pane**, browser-tested: RELIANCE (volume) → NIFTY (none) → RELIANCE again. Pane stack went `price·volume·RSI·MACD` → `price·RSI·MACD` → `price·volume·RSI·MACD`, clean both ways. (RELIANCE was fetched live from the selector: 23,625 1m bars.)

**API added**: `GET /api/upstox/status`, `GET /api/instruments/search`, `POST /api/instruments/snapshot`, `POST /api/history/sync`, `GET /api/history/jobs/{id}`, `GET /api/history/coverage`; `/api/candles` got `after` + `has_more_newer`; `/api/symbols` got `display_name`, `instrument_key`, `kind`.

**CLI** (from `backend/`): `uv run python -m scripts.snapshot_instruments [--force]` · `scripts.backfill --defaults | --symbol NIFTY50 --update | --key "NSE_EQ|INE002A01018" --days 90 | --from 2022-01-01` · `scripts.validate_5m`. launchd: `scripts/launchd/install.sh [--run-now]`, `check.sh`, `uninstall.sh`.

**Tests**: pytest **401** (+125: redaction, rate limiter, client incl. no-order-code scan, token status, instruments/snapshots/search, history windows/coverage/resume, `after` pages, API, real recorded Upstox responses, validation) · Vitest **201** (+52: bounded window, view shift, indicator trim, upstox store, UI helpers). All Upstox calls in tests are mocked with saved responses (two of them recorded from the real API). Typecheck clean, `vite build` OK.

**Facts observed from the real API** (worth knowing for 2b): candles come **newest-first**; index rows carry volume 0; 375 bars per index session, 385 for a future (incl. post-close prints, dropped); the intraday endpoint is empty on a closed day.

**Out of scope / notes**
- **Expired contracts** (expired futures/options history) need Upstox Plus: not supported.
- **For 2b (live feed)**: a normal Upstox account gets **2 websocket feed connections**, and My Trading Desk may already use one. 2b must use at most one and fail gracefully when the limit is hit.
- OAuth (`UPSTOX_API_KEY/SECRET`) moved to Phase 7; `.env.example` marks it as unused.
- Session labels for special days are still inferred from the bars (see the Phase 2 TODO about `MUHURAT_DATES`).

### Phase 2a follow-ups (after approval)
- **Snapshot job skips identical files.** If today's download equals the most recent earlier snapshot (weekends / holidays) it is **not saved again**; the log says `snapshot 2026-10-04 unchanged (identical to 2026-10-02, not saved again)`. A tiny `data/instruments/<day>/UNCHANGED` note (text: the date it equals) stands in for the file, so the startup fallback does not retry all day and `check.sh` can still say "today's job ran". "Identical" = same bytes **or** same bytes after un-gzipping (a gzip header timestamp must not defeat it). `--force` always writes the file. Real snapshots (`list_snapshots`, search, backtests) only ever see files, never notes. Tests: +6 (identical, different gzip header, change-then-compare-with-latest, no re-download on the same day, force, bad download).
- **`validate_5m --key`** now works for any stored symbol (only comparison A runs when there is no saved 5m sample) and adds **per-day volume sums** (ours vs Upstox). **RELIANCE (NSE_EQ|INE002A01018), 2026-09: 1575 5m bars each side (21 days x 75), 0 missing, 0 field mismatches (incl. exact volume), 21/21 days with identical volume sum and bar count, total volume 255,687,056 both sides.** Report: `data/validation/5m_vs_upstox_NSE_EQ_INE002A01018_2026-10-03.md`.

## Phase 2b — Live feed ✅ (built against the documented format; NOT yet seen live: first live session is Monday)

### Groundwork: protobuf + feed probe
- **Protobuf**: `protobuf==7.36.2` and `websockets==17.1` pinned in `backend/pyproject.toml`. `app/upstox/feed/MarketDataFeedV3.proto` (unchanged copy of Upstox's schema, source in the header) and the generated `MarketDataFeedV3_pb2.py(.pyi)` are committed; regenerate with `backend/scripts/gen_feed_proto.sh` (grpcio-tools only in an ephemeral env; gencode 7.35.1 <= runtime 7.36.2).
- **Probe** (`uv run python -m scripts.feed_probe`, Sat 2026-10-03 04:51 IST): authorize -> ONE connection for 10 s -> clean close. **The Analytics Token works for the v3 feed.** Raw frames saved as `backend/tests/fixtures/upstox/feed_probe_2026-10-03.json` (no token, no authorized URL; a test checks). Exactly 2 frames arrived, then nothing (market closed): `market_info` (126 B) and the snapshot (909 B, `type` = initial_feed, which proto3 omits on the wire). No ping seen in 10 s.
- **Findings from the snapshot** (all four keys, mode full = `full_d5`):
  - Indices (Nifty, VIX) arrive as `indexFF` = ltpc + marketOHLC only (no volume, no ltq). Stocks / futures as `marketFF` (+ 5-level depth, atp, vtt, oi, I1 and 1d OHLC). Absent proto3 scalars are 0 (e.g. depth levels with no quote are `{}`).
  - **Post-close ticks are real**: ltt of the Nifty/VIX snapshot is 16:00:00 IST, RELIANCE 15:59:53, the Nifty future 15:39:59 (closing-auction era). So the 09:15-15:30 gate is essential, and `I1` entries with ts >= 15:30 exist (Nifty/VIX I1 = 15:30 flat bar, future I1 = 15:39) and are NOT bars.
  - **RELIANCE I1 (15:29) equals the official 1m bar for 15:29 exactly** (1167.7 x4, volume 1,101,100) although ticks continued until 15:59:53, i.e. I1 did not advance past 15:29 after the close.
  - Official history fills no-trade minutes with a flat bar at the previous close and volume 0 (RELIANCE: 602/602 zero-volume bars are flat at previous close; every day has exactly 375 bars; the future: 2621/2621 flat, one day has 374 bars).

### What was built
- **Backend (`backend/app/live/`)**: `model` (Tick/I1Bar/Bar/Diff), `builder` (candle builder, per instrument and day), `frames` (protobuf -> ticks/I1), `engine` (trading day from `currentTs`/`market_info` only, F6 hold queue, session-end evidence, gap/cold-start logic), `recorder` (+ replayer in `scripts/replay_feed.py`), `connection` (one connection, backoff+jitter, flock, re-authorize on every reconnect), `backfill`, `reconcile` (15:45 and missed days), `overlay` + `persist` (live bars appear in `CandleStore` reads; at session end upserted into `1m.parquet`), `minutelog`, `hub` (browser WebSocket), `service` (wiring, badge state). Routes: `WS /api/live/ws`, `GET /api/live/status`, `POST /api/live/reconcile`.
- **Builder rules** (as approved): bar precedence `filled < tick < i1 < backfill < official`, every overwrite logged as a diff; I1(M) final when an I1 with a later ts arrives or on session-end evidence; flat fills only while connected; late ticks accepted for any non-final bar; a tick whose ltt is >5 s ahead of the same frame's `currentTs` is held, released if a later frame's `currentTs` catches up, else dropped and logged (an illiquid option with a real 25-minute gap is NOT held); recording 09:00-16:05 IST gated by `market_info` (holidays not recorded, special sessions recorded); cold start mid-session backfills 09:15 -> now before live bars; on startup any past day still marked unreconciled is reconciled from the historical API.
- **Frontend**: `live/client.ts` (WebSocket, reconnect 1-10 s, resends the view, 6 s silence watchdog, bar pushes throttled to <=5/s per symbol/timeframe, newest wins), `live/merge.ts`, `live/badge.ts` + `panels/LiveBadge.tsx` (live / stale (Ns since last tick) / reconnecting... / market closed / feed auth failed / feed in use elsewhere / live feed off), `store/liveStore.ts`, `chartStore.applyLive` (ignored while scrolled back), `indicatorStore.applyLiveTail`, ChartView tail path (`series.update`, never `setData` for a live tick) and `IndicatorLayer` tail path (last points only). Higher timeframes and indicators come from the same backend modules as the REST API (`get_candle_page`, `compute_indicators`), so live and REST cannot drift.
- Vite `/api` proxy now has `ws: true`. When the live feed is disabled the WebSocket stays open and reports "live feed off" (no reconnect loop).
- Settings (`.env`): `LIVE_FEED_ENABLED` (default true), `LIVE_OPEN_VOLUME_BASELINE` (`pre_open_inclusive` default | `first_tick`), `LIVE_CONNECT_START/END` (08:55-16:10), `LIVE_RECORD_START/END` (09:00-16:05), `LIVE_RECONCILE_AT/UNTIL` (15:45/16:30).

### Verification
- Backend: **572 tests pass** (builder, engine, recorder/replayer, reconcile, connection, hub, end-to-end service with a fake socket). Frontend: **243 tests pass**, `npm run typecheck` clean, `vite build` OK. No test touches the network.
- Browser smoke test (market closed): badge shows "market closed"; simulated `bar` messages updated the last candle, appended a new one and extended the EMA series by one point (`series.update`, no full redraw).

### Open items for Monday (unknown until we see real frames)
1. Is the feed's I1 the **forming** or the **last completed** bar? (minute log `i1_timing`; the builder works either way.) **5 Oct: last completed.** 1120 of 1123 I1 observations were the previous minute; the three exceptions are each instrument's 09:15 bar.
2. 09:15 volume baseline. **Set to `pre_open_inclusive`.** On the 5 Oct future, that candidate was 260 under the official bar; `first_tick` was 9,555 under.
3. Real latency (`currentTs` vs receive time) and the size of the tick-bar vs I1 vs official differences. **5 Oct: 164,040 frames, mean 28 ms, no gaps.**
4. Cold start first-tick minute stays `partial` (unknown volume) until I1/official; it is not part of the backfill range. Not seen on 5 Oct (connected before the open).

**Reconcile is two stages (from 5 Oct).** 15:45 compares today's intraday candles, replaces the stored session bars, and marks the day `intraday_reconciled` (retried until 16:30). The next startup, and 09:00, compare the historical candles, replace again, and mark `final`. A day that is not final is retried daily. An empty historical response leaves the current stage. Futures minutes 15:30-15:39 are expected and are not stored. An open-interest change on a minute whose prices match is expected, and the official bar (including open interest) is still stored. Both are logged apart from differences.


## Phase 3a — Backtest engine + cost model (engine done; two inputs still open)

### What was built (`backend/app/backtest/`, `backend/app/strategies/`)
- `contracts.py` (Strategy / Signal / Broker; `Signal` got optional `stop`, `target` (OCO bracket at fill) and `oco`), `context.py` (`ctx`: past bars and indicators only; any read past "now" raises `LookAheadError` and is also recorded, so a strategy that swallows it still fails the run), `broker.py` (`BacktestBroker`: orders, intrabar matching, positions, trades), `engine.py` (`run_backtest`, `BacktestConfig`), `costs.py`, `lots.py`, `metrics.py`, `result.py` (canonical JSON, `run_id` = hash of config + strategy + data), `sources.py` (candle store / in-memory).
- Candles: the store's 1m (finest) bars, resampled by the chart's `resample()`; session filter as the chart. Indicators: `app.indicators.registry.compute` (chart code), computed once and revealed one value per bar.
- Rules as approved: fill at the NEXT bar open (or `fill_mode="same_bar_close"`, flagged optimistic); stops fill on touch, at the open when gapped through; limits only when price trades strictly through (better open on a gap); 1m bars inside a higher-timeframe bar decide SL vs target, both in one 1m bar (or no 1m data / missing minutes) = SL first and counted `ambiguous`; square-off default 15:15, no carry unless `allow_overnight`; signal on a session's last bar = `unfilled: no_next_bar`; lot size by trade date from a dated table (`LotSizeAmbiguous` inside a transition window unless the contract's expiry is given, `LotSizeUnknown` before the table starts); costs from a dated, editable JSON table (`UnknownRate` for any rate not on a note); metrics after costs.
- Samples: `EmaCrossover`, `SupertrendFlip`, `OpeningRangeBreakout` (stop-entry OCO pair with bracket stop, one trade per day).
- Real-data smoke run (Nifty 5m, since 2026-07-01, zero costs, 0.08 s each) works; results are index points x lot, not option P&L (that is 3b).

### Tests: `tests/test_bt_*.py` (114 passed, 1 skipped)
- Backend total: **686 passed, 1 skipped**. `uvx mypy app/backtest app/strategies`: clean. Frontend unchanged (243 passed, typecheck clean).
- 1 (no look-ahead: scrambling every bar after T changes nothing before T for 4 strategies x 5m/15m, canary with a leaky indicator is caught, future reads raise, `ctx` indicator values == chart code on the past only), 2 fill timing, 3 intrabar, 4 gaps, 5 sessions, 6 golden (your hand-checked 30 bars), 8 lot sizes, 9 metrics, 10 determinism (byte-identical, PYTHONHASHSEED-independent, run_id), 11 samples.

### Found and fixed while testing
- **Look-ahead in the chart's own indicator code**: `stdev()` (Bollinger) shifted the series by its WHOLE-series mean, so a value changed by ~1 ulp (3.6e-12) when later bars arrived. Now shifted by the first bar (a constant that does not depend on the future). Chart values change by float noise only; all indicator tests still pass.
- `ctx.cancel_orders` renamed `ctx.cancel_working` (the standing "no order code in the backend" test matches the substring `cancel_order`).

### Seeded after approval
- **Lot sizes** (`data/lot_sizes.json`, approved after checking NSE/FAOP/61415 on nseindia.com): Nifty 50 = 50 (from 2021-04-30, NSE/FAOP/47854), 25 (NSE/FAOP/61415: new lot from 2024-04-26, first weekly 2024-05-02, first monthly 2024-05-30), 75 (NSE/FAOP/64625: from 2024-11-20, first weekly 2025-01-02, first monthly 2025-02-27), 65 (NSE/FAOP/70616: circular effective 2025-10-28 EOD -> effective_from 2025-10-29, first weekly 2026-01-06, first monthly 2026-01-27). Keyed on (cycle, expiry date); each row carries its circular number and link. `lot_size(...)` also respects "the new lot only applies once it is in force" for far-month contracts; `lot_size_for_contract()` needs no trade date. Tests: `tests/test_bt_lots_seed.py` (all three changeover windows by contract and by date alone, same-day weekly vs monthly, snapshot cross-check, engine). Not modelled: quarterly/half-yearly contracts already listed at a changeover (they switched on 26 Dec 2024 / 30 Dec 2025 EOD).
- **Cost row 2026-10-01** (`data/cost_rates.json`) is an **UNVERIFIED seed from published rate cards** (Upstox brokerage page and NSE circular NSE/FA/73061, retrieved 2026-10-03): brokerage flat Rs 20, STT 0.15% sell (on premium), exchange 0.03553% (NSE 3,552 + IPFT 1 per crore, as one line), SEBI Rs 10/crore, stamp 0.003% buy, GST 18% on brokerage + exchange (SEBI fee not in the base, per Upstox's page). Every rate is marked `unverified` with its source; a run that uses these rates adds an `UNVERIFIED` warning to its result. New table keys: `verification`, `sources`, `gst_on`, `note`.
- **Test 7d stays skipped**: no contract note yet. When you have one: check (1) one exchange line or two (transaction + IPFT), (2) STT rounding (paisa vs rupee), (3) whether the SEBI fee is in the GST base; then flip the rates to `verified` and un-skip 7d.

## Phase 3a follow-ups A and B ✅ (approved and seeded)
- **A. Cost table** (`backend/app/backtest/data/cost_rates.json`): six dated rows since 2022-01-01 (2022-01-01, 2023-04-01, 2024-04-01, 2024-10-01, 2026-03-01, 2026-04-01), **every rate "unverified"** (NSE/FATAX/56235, 63809, 73524; NSE/FA/56129, 61137, 64232, 73061; Upstox rate card via Wayback). Decisions: NSE IPFT (Rs 50 per crore) and the GST on it are included from 2023-04-01 (conservative, under a paisa per trade either way). Unchanged since 2022: brokerage Rs 20 flat, SEBI Rs 10/crore, stamp 0.003% (buy), GST 18%. The shipped 2026-10-01 seed row was replaced by the 2026-04-01 row (same values). Test 7d stays skipped until a real contract note exists.
- **Phase 7 note (API brokerage)**: Upstox ran a promotional Rs 10 per order for orders placed through the API (its page says valid till 31 Dec 2025, other sources say 31 Mar 2026; it has since ended or changes). Backtests ignore it and use the standard Rs 20 flat. Before live API trading in Phase 7, read the current API-order brokerage from Upstox's charges page / brokerage-details endpoint and add a dated row if it differs.
- **B. Expiry calendar** (`backend/app/backtest/expiry.py`, `data/expiry_rules.json`, `data/nse_holidays.json`, demo `uv run python -m scripts.expiry_calendar_demo`): Nifty weekly = Thursday and monthly = last Thursday for expiries up to 2025-08-31, Tuesday / last Tuesday from 2025-09-01 (SEBI/HO/MRD/TPD-1/P/CIR/2025/76, NSE/FAOP/68589, 68685, 68747); a holiday moves the expiry to the PREVIOUS trading day (Muhurat-only days are not trading days). NSE's Monday plan (FAOP/66938) was deferred (FAOP/67338) and never in force; the Nov-2024 end of other indices' weeklies (FAOP/64506) does not touch Nifty. Reproduces all 105 real Nifty expiries Upstox lists (2024-10-03..2026-09-29), everything in the 2026-10-03 instrument snapshot through 2026-12, and every expiry date in the lot-size circulars. 2022-01..2024-09 is rule-based only. NSE publishes the next year's holidays in December: add 2027 to `nse_holidays.json` then (a date missing there counts as a trading day).
- **Tests**: `tests/test_bt_history.py` (a backtest over 30 days from 2022 to 2026, a day on each side of every lot / cost / expiry-rule change, uses the shipped lot, expiry and cost tables and no NoRatesForDate; right lot, expiry and cost row on each side), `tests/test_bt_cost_history.py`, `tests/test_bt_expiry.py`, `tests/test_bt_lots_seed.py`. Backend suite after 3a: 816 passed, 1 skipped (7d).

## Phase 3b — Option P&L overlay ✅

Estimate option P&L from the engine's index trades. The engine is unchanged; the index JSON is byte-identical with the overlay on or off.

**Expired-candle probe (one request, as asked).** `GET /v2/expired-instruments/historical-candle/NSE_FO|…|03-10-2024/1minute/2024-10-03/2024-10-03` with the Analytics Token returned **375 one-minute bars**. No `UDAPI1149`. Expired history is available on this token, so calibration can use it. Both sources were still designed (you asked for that either way):
- (a) `UpstoxHistorySource` — expired API for past expiries, regular historical API for contracts still listed.
- (b) `RecordedSource` + `capture_listed_day` / `ingest_recorded_bars` — candles we store ourselves (`data/option_history/`), filled by an end-of-day capture (`uv run python -m scripts.capture_option_day`) so the store grows each week. The live feed is not subscribed (Monday's feed check is left alone); a later live recorder writes the same store.

**What was built** (`backend/app/options/`)
- `strikes.py` + `data/strike_steps.json`: step 50 from 2022-01-01, **unverified**. Dates before the table raise `StrikeStepUnknown` (never guessed). ATM ties round up (22,325 → 22,350). `+1` is one strike OTM.
- `contract.py`: long → CE, short → PE; nearest weekly/monthly from the 3a calendar; `roll_on_expiry_day`; lot from `(cycle, expiry)`.
- `bs.py`: Black-Scholes (Hull golden 4.7594 / 0.8086; ATM 183.36); tick snap 0.05 half-up, floor 0.05.
- `time.py`: trading minutes / (375 × 250), or calendar minutes / (365 × 1440) as India VIX. Mon 10:00 → Tue expiry = 705 min (T = 0.00752).
- `vix.py`: India VIX 1m open at the fill minute; last bar within 5 minutes otherwise; older → `vix_stale` still priced; none at all → `unpriced`.
- `model.py` / `result.py`: overlay. The builder default (`OptionModelConfig()`, used by the golden tests) is still **r = q = 0**, slippage **0.5 points/leg**, scale 1.0. Case 22 golden: 25,000 CE 06 Oct 26, fills 126.65 / 150.55, net **1,483.79**. Held-past-expiry settles at intrinsic; exercise STT is not modelled (warned). A run with no config loads **option model v1** (below).
- `events.py`: shipped `event_days.json` is **approved and seeded** (2026-10-03). Full Budget 2024-25 is **2024-07-23**. Added `2024-06-01` exit_poll. A non-trading event date also flags the next session as `reaction_day` (2023-05-13 Sat → 2023-05-15 Mon; 2024-06-01 Sat → 2024-06-03 Mon). Weekend dates that traded (`weekend_full`: 2025-02-01, 2026-02-01) flag on the day itself.
- `history.py` + `calibration.py`: resumable fetch, pair at the same minute (option/index/VIX opens), filters (zero volume, premium < ₹5, first 3 minutes), Huber scale fit, day-block bootstrap, **implied net carry from put-call parity (not applied)**, and **trading-T vs calendar-T per DTE bucket**. Report: `data/validation/option_model_calibration_<date>.md` + `.json`.
- Scripts: `scripts/calibrate_option_model.py` (no network unless `--fetch`), `scripts/capture_option_day.py`.

**Decisions applied**
1. The uncalibrated builder stays r = q = 0 (case 33). The shipped default is option model v1 (below). Every result records `model_version`.
2. Slippage default 0.5 points/leg, configurable.
3. Strike step 50, unverified, from 2022-01-01.
4. Event-day list **approved and seeded** (2024-07-23 full budget; 2024-06-01 exit_poll; reaction_day on the next session when the event is not a trading day).
5. Live calibration `--fetch` ran 2026-10-03: 105 expiries stored (2024-10-03..2026-09-29), 8.70M paired minutes kept. The first fit (one VIX scale **0.888**, r = q = 0) was **not** shipped. Carry was refit and approved as v1.

**Option model v1** (`backend/app/options/data/option_model_v1.json`, as of 2026-10-03, ref `data/validation/option_model_carry_2026-10-03.json`). `overlay_options` loads this when no config is passed.
- Net carry **7.2%** (r = 0.072, q = 0), calendar time, in the forward. Volatility time stays trading minutes.
- VIX scale by DTE bucket: 0 → 0.6489, 1 → 0.8519, 2 → 0.9014, 3–4 → 0.9064, 5+ → 0.9022.
- **Real-premium mode is the default.** A fill uses the stored 1m open of that exact contract at that minute when the bar exists; otherwise the model, and the trade is flagged `modelled`. Results count real vs modelled fills and split P&L the same way (a trade with any modelled fill is in the modelled bucket; an intrinsic expiry settlement is neither).
- Warning `more than 20% of fills are modelled (N of M)` when the modelled share is above 20%. Any trade dated before 2024-10-03 adds `model only: rough check, not proof`.

**2024-12-26 expiry week (one retry, 2026-10-03).** The first fetch had written a done-ledger and no parquet (empty candles marked done). The ledger was cleared and `fetch_expiry` run once more: 24 strikes (23500–24650) × CE/PE, 281 contracts listed, **fetched 0, empty 48, no parquet**. Upstox returned no 1m bars for that week. Not fetched again. Sessions 2024-12-20, 2024-12-23, 2024-12-24 and 2024-12-26 therefore have no nearest-weekly tape (expiry 2024-12-26) and those fills are modelled.

**Tests**: `tests/test_opt_*.py` (72). Reports: `data/validation/option_model_calibration_2026-10-03.md` and `data/validation/option_model_carry_2026-10-03.md`.

**Sample rerun (2026-10-03), real-premium mode, option model v1.** Nifty 5m, 2024-10-03 through the last stored bar (2026-10-01). Index costs zero (so index ₹ = points × the dated lot). Option costs from the dated table (still unverified) plus 0.5 points of slippage per leg. One lot, nearest weekly, ATM. No run crossed the 20% modelled-fill warning (about 1% of fills; the 2024-12-26 week). None is marked model-only.

| strategy | index points | index ₹ | option ₹ after costs | trades | index win | option win | index max DD | option max DD | real fills | modelled fills | real ₹ | modelled ₹ |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| EmaCrossover (9/21) | 8,050.65 | 453,016.75 | −60,224.78 | 1,400 | 36.57% | 28.29% | 81,363.75 | 129,413.31 | 2,770 | 30 | −58,401.26 | −1,823.52 |
| SupertrendFlip (10, 3) | 5,146.50 | 251,310.50 | −104,694.09 | 924 | 44.37% | 34.52% | 107,373.75 | 165,490.95 | 1,828 | 20 | −102,564.88 | −2,129.21 |
| OpeningRangeBreakout (15m) | 848.90 | 55,053.00 | 38,622.33 | 492 | 44.31% | 37.60% | 78,723.75 | 60,471.10 | 974 | 10 | 38,482.93 | 139.40 |

## Phase 3c-a — Backtest UI and saved runs ✅

Left drawer stays open while the chart stays mounted. Form: strategy catalog (the three samples), params, symbol, timeframe, start (required) / end (optional), sessions, index vs options (real-premium, NIFTY50 only), strike offset −1/0/+1, option slippage (default 0.5). Square-off 15:15 and next-bar-open are shown and not editable. Index mode runs the engine with zero index costs. Options mode runs that same index pass, then option model v1 with the form's strike offset and slippage.

`POST /api/backtests` returns a job id immediately. One worker. Progress is index bars, then overlay trades. Refresh reattaches from `data/backtests.sqlite` (gitignored). A second start is 409. Saved runs keep the full config, both run ids, model version, the cost rows applied, the data hash, git commit + dirty flag, and the full result. Replay uses the stored config. Same clean commit and same data hash must match the stored canonical JSON (`reproduced` true); a different commit or hash stores the new result with `reproduced` false. A dirty tree is not a reproduction.

**Duplicate with changes** opens the form pre-filled from that run's config (a copy). Results and compare show `code not committed: may not reproduce` when the run's git state was dirty. Results: index vs options side by side, charges and slippage, equity and drawdown (one point per exit; the trough is `max_drawdown`), weekday / time of day / DTE buckets (0, 1, 2, 3–4, 5+) / event flags, sortable trades. Clicking a trade loads a window, switches symbol and timeframe, and places the entry about a third of the way across. Compare is 2–3 saved runs: metrics table and equity on one rupee axis. No combined P&L.

**Tests** (`backend/tests/test_bt_ui.py`, `frontend/src/backtest/present.test.ts`): written first and shown failing (missing modules), then implemented. Save/reload, replay match, replay mismatch, job returns before the engine and a second start is 409, dirty warning, request validation (non-Nifty options, strike 2, unknown params, JobBusy), equity trough, DTE and flags summing to the option net, and the vitest form/sort/jump/compare cases.

**Browser check (2026-10-03).** Opening range breakout, options, NIFTY50 5m, start 2024-10-03, ATM, 1 lot, range 15 minutes. All three opened in Compare. The tree was dirty, so results and compare both showed `code not committed: may not reproduce`. Index net is 55,053.00 on every row (slippage is on the option legs).

| slippage / leg | option net | option max drawdown |
|---:|---:|---:|
| 0.5 | 38,622.33 | 60,471.10 |
| 1.0 | 6,888.04 | 81,702.75 |
| 1.5 | −24,754.99 | 1,04,512.76 |

The 0.5 row matches the 3b sample. Walk-forward is phase 3c-b, below.

## Phase 3c-a follow-up — Spread recorder (built, left off)

Addition to the phase 2b feed. `SPREAD_RECORDER_ENABLED` defaults to **off**, so the live subscription list is unchanged until it is turned on. With it on, the same connection also takes the nearest weekly Nifty expiry, ATM ± 2 strikes, call and put (10 contracts, full mode). A new ATM has to hold for 2 seconds. The previous set stays until each new contract has printed a book, or 30 seconds pass. Option keys stay at or under 20; a further move drops the oldest set. Chart keys keep their own cap of 12 and are listed first.

Every depth update is written to `data/spreads/YYYY-MM-DD.parquet` (a same-day restart continues in `YYYY-MM-DD.part-N.parquet`), inside the existing 09:00–16:05 gate and only while the feed says a segment is open. The row is the feed clock, best bid and ask and their quantities, the spread, the Nifty last price, and the lot size from the lot table. From the five levels it also stores the average fill for buying and for selling 1 lot and 2 lots, as points away from the mid, and whether level 1 alone covers 1 lot. A quantity the five levels cannot fill is null.

The daily report (`uv run python -m scripts.spread_report --date YYYY-MM-DD`, and once when the feed stops) takes percentiles from **one snapshot per contract per second** — the last update in that second — so a busy second is not over-weighted. Median, 90th percentile, count, and the uncovered count, by 15-minute bin, DTE (0, 1, 2, 3–4, 5+), and moneyness (ATM, ITM1, ITM2, OTM1, OTM2, outside), plus the fast-minute slice (Nifty 1m range in the top 10% that day, ties included) and the 5 minutes after the first 1m bar that breaks the 09:15–09:30 range. A cell with fewer than 30 snapshots is marked thin.

**Not built yet.** After 10 sessions the backtest form can offer the measured 1-lot fill cost (buy: ask side, sell: bid side) for that fill's DTE, 15-minute bin, and fast-minute flag, in place of the fixed slippage number. A missing cell keeps the fixed number and warns.

**Tests:** `backend/tests/test_spread_recorder.py`. Written first (collection failed: `app.live.spreads` did not exist), then implemented. Fixture depth frames only. Live service tests still pass with the flag off.

## Phase 3c-b — Walk-forward ✅

Options only, NIFTY50, real premiums, option model v1. Default slippage for a walk-forward is **1.0** points per leg (a normal Run stays at 0.5). Train 6 months, test 2, step 2. Minimum 30 closed train trades. Lots stay 1, mode stays long/short. Slippage is not searched. Grids: EMA fast 5/9/12 × slow 15/21/34 (9), Supertrend ATR 7/10/14 × multiplier 2/3/4 (9), ORB range 5/15/30 (3). A grid over 50 combinations is rejected.

The holdout is frozen in `backend/app/backtest/data/holdout.json` as **2026-07-01 through 2026-10-01**. It does not move when new sessions arrive. Research ends **2026-06-30**. Sessions after 2026-10-01 are the forward period; walk-forward does not read them unless `include_forward` is set, and it never reads the holdout itself. The peek count belongs to that fixed range. Every result records it. The sentence is `final holdout has been run N times`. The final-holdout action confirms, then increments the count before the engine starts. **It was not run.** The count is 0.

A window whose best eligible train net is not positive records `no choice: best train net not positive` and stays flat in its test window (counted, shown). Degradation (test net-per-trade / train net-per-trade) is only for windows with a positive train net-per-trade. Stitched out-of-sample equity appends the chosen test trades and recomputes drawdown on that curve. Compare uses that curve.

**Tests** (`backend/tests/test_walk_forward.py`, `frontend/src/backtest/present.test.ts`): written first. Collection failed with `No module named 'app.backtest.holdout'`; the vitest helpers were missing. Then implemented. Hand example (equity 30, 20, 25, net 25, max drawdown 10, both ratios 1/3, one param change, `walk-forward tried 4 combinations`), minimum trades and ties, a non-positive train staying flat, test-window data not changing the choice, the frozen holdout and a holdout-only file left out of the research hash, peek count surviving a failed second accept, determinism, and the request rejections including a second start (409).

**Walk-forward runs (2026-10-03), defaults, slippage 1.0, research 2024-10-03 through 2026-06-30, 7 windows.** The tree was dirty (`code not committed: may not reproduce`). Holdout peek count stayed 0.

| strategy | OOS option net | OOS max drawdown | OOS trades | combinations | param changes | windows with a choice |
|---|---:|---:|---:|---:|---:|---|
| EMA | −3,593.42 | 22,868.03 | 56 | 63 | 0 | 1 of 7 (12/34 on 2026-04-03..2026-06-02; test −3,593.42, degradation −2.74). The other six stayed flat. |
| Supertrend | −9,112.85 | 46,802.41 | 147 | 63 | 1 | 3 of 7. ATR 14 × 4 then ATR 7 × 4. Test nets −33,149.41, +22,088.96, +1,947.60. Degradations −1.87, 8.62, 0.30. |
| ORB | 9,739.55 | 42,020.24 | 205 | 21 | 2 | 5 of 7. Range 5, then 15, then 5. Test nets +23,232.90, −2,736.14, +10,447.67, −17,090.13, −4,114.75. The last two windows stayed flat. |

## Phase 4a — Pine ports (code only)

Three SpringPad scripts, from the Pine sources: Pivot Extension, Log XZ, Price Channel. Each has two execution modes. `realistic` is the default: the engine's 15:15 square-off, 1-minute ordering inside a bar, no overnight position. `tv_parity` matches what TradingView does with these scripts. The square-off is `strategy.close(..., when=time(timeframe.period, "1515-1520"))`. On a 5-minute or 15-minute chart that `time()` is na: the session is five minutes long, and no bar of the chart resolution fits inside it, so the close is never sent. Positions carry overnight, and the last trade stays open when the loaded range ends. A stop and a target inside one bar follow Pine's open→high→low→close or open→low→high→close path.

Pivot Extension `faithful` uses a pivot only on the bar that confirms it. In `realistic` a missing stop is a market order. In `tv_parity` that entry is skipped and the previous order with the same id stays working. The long side updates on a confirmed pivot low while flat, the short side on a confirmed pivot high while in a position. `carried_pivots` is Vaibhav's research variant: stops rest on the most recent confirmed pivot high and pivot low, carried forward. It is named as that variant. Walk-forward's default grid is both variants × 5m and 15m, so the research variant is inside the tried total. Log XZ defaults to RMA(close, 14); a buy is the previous XZ ≤ 0 and the current XZ > 0, and XZ is log(average) one bar ago minus log(average) four bars ago. Price Channel is stop-and-reverse, with the channel including the bar that just closed. 5m and 15m are a walk-forward axis for all three (Log XZ lengths 10 and 14; channel lengths 20 and 40).

**Tests** (`backend/tests/test_pine_ports.py`, and the phase 3a no-look-ahead test on every port in both modes): written first. Collection failed (`app.strategies.log_xz` did not exist). Then implemented. Backend suite: 956 passed, 1 skipped.

**TradingView parity (2026-10-03).** NIFTY 5m, script defaults, quantity 1, commission 0, slippage 0, empty state from the first stored bar on 2026-06-22 (09:15) through 2026-10-01. No square-off. That window overlaps the final holdout (2026-07-01 through 2026-10-01), so for these three strategies the holdout is not clean. Their clean test is data after 2026-10-01. Closed-trade results against the TradingView lists (175 / 351 / 267 closed; the last trade left open):

| script | our closed | TV closed | our wins | TV wins | our net | TV net | our PF | TV PF | our closed-trade max DD | TV max DD (includes open trades) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Pivot Extension | 518 | 351 | 183 | 136 | +43.60 | +692.60 | 1.005 | 1.123 | 1,303.85 | 1,097.40 |
| Log XZ | 279 | 267 | 94 | 97 | −1,055.80 | +988.00 | 0.838 | 1.212 | 2,629.35 | 1,046.05 |
| Price Channel | 173 | 175 | 68 | 77 | +615.70 | +1,968.70 | 1.118 | 1.416 | 969.50 | 1,033.50 |

Price Channel's last four closed trades and the open long match TradingView's #172–#176 in time, direction, and price (the list is two trades shorter, so our #170 is their #172). Trade #149 on a start that forces 175 closed trades (2026-06-19 12:35) is the short that exits 2026-09-11 13:50, and the cumulative after it is 134.05, not TradingView's 1,348.65. No session open from 2026-06-01 through 2026-07-16 reproduces the three trade counts together, or that cumulative. Log XZ's last trades are the same reversals, with fills 0.05–0.20 points off our 5m opens and one entry a bar earlier. Pivot's Oct 1 14:25 long matches their #351 except the exit, which is our 14:50 open (22358.25) against their 22358.15; the trades before it do not match. Market fills are the bar's open in our engine. Several of TradingView's market prices are 0.05–0.20 off those opens (Upstox versus TradingView's tape). Stop fills are the stop level, not the open; the Price Channel stops in the matched tail equal our levels exactly.

Overnight versus same-day, this run, closed trades only: Pivot +940.95 overnight (71) and −897.35 same-day (447). Log XZ +1,215.55 (68) and −2,271.35 (211). Price Channel +2,045.25 (67) and −1,429.55 (106).

**Realistic options (2026-10-03).** NIFTY50, 5m, script defaults, 15:15 square-off, real premiums, ATM, slippage 1.0 per leg. Research window 2024-10-03 through 2026-06-30. Index costs are zero, so index ₹ is points times the dated lot. Not saved: other files in the tree were still uncommitted. Holdout peek count stayed 0.

| strategy | index ₹ | option ₹ | trades | index win | option win | index max DD | option max DD | real fills | modelled fills |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Pivot Extension (faithful, 4/2) | 465,988.75 | 145,391.26 | 3,385 | 36.69% | 32.05% | 80,089.75 | 72,026.09 | 6,728 | 42 |
| Log XZ (RMA 14) | 285,241.25 | −305,678.93 | 1,735 | 38.27% | 26.46% | 74,250.00 | 315,367.69 | 3,422 | 48 |
| Price Channel (20) | 630,280.25 | 481,810.37 | 1,098 | 45.36% | 40.89% | 49,327.50 | 34,407.39 | 2,174 | 22 |

**Walk-forward, same settings, no holdout.** Train 6 months, test 2, step 2, minimum 30 train trades. Seven windows. Grids: pivot faithful/carried_pivots × 5m/15m; Log XZ length 10/14 × 5m/15m; channel length 20/40 × 5m/15m. 28 combinations each. Peek count stayed 0.

| strategy | OOS option ₹ | OOS max DD | OOS trades | combinations | param changes | windows with a choice |
|---|---:|---:|---:|---:|---:|---|
| Pivot Extension | 279,792.51 | 58,534.27 | 861 | 28 | 1 | 7 of 7. carried_pivots, 5m for the first four tests, then 15m. Test nets +132,159.21, +62,565.05, +30,062.38, +33,096.11, −2,111.31, +51,829.71, −27,808.64. |
| Log XZ | 5,332.14 | 26,478.05 | 96 | 28 | 0 | 2 of 7. The first five stayed flat (best train net not positive). The last two chose RMA 14 on 15m. Test nets +23,733.48 and −18,401.34. |
| Price Channel | 352,152.29 | 34,407.39 | 731 | 28 | 0 | 7 of 7. Length 20 on 5m every window. Test nets +102,174.87, +62,505.99, +11,101.70, +26,453.05, +41,696.76, +50,464.50, +57,755.42. |

The final holdout was not run.

**Option fill on a stop (2026-10-03).** A real-premium fill is looked up at the index fill's timestamp, which is the start of the 1-minute bar that touched the stop. `premium_at` is that minute's option open, so a stop that triggers after the open was buying the option at the price from before the breakout. Market orders, and stops gapped through the open, stay on that open. `option_fill` is now a run setting: `minute_open` (that open), `adverse` (buyer pays the higher of the minute's open and close, seller receives the lower), `worst` (buyer pays the minute's high, seller receives the low). Saved on `b5ce7ca`, tree clean. Peek count stayed 0.

Same realistic window as above, slippage 1.0. Index ₹ does not change with the fill setting.

| strategy | fill | option ₹ | option win | option max DD |
|---|---|---:|---:|---:|
| Pivot Extension | minute_open | 145,391.26 | 32.05% | 72,026.09 |
| Pivot Extension | adverse | −748,620.37 | 26.29% | 762,594.01 |
| Pivot Extension | worst | −1,154,991.11 | 24.76% | 1,168,705.17 |
| Log XZ | minute_open | −305,678.93 | 26.46% | 315,367.69 |
| Log XZ | adverse | −305,678.93 | 26.46% | 315,367.69 |
| Log XZ | worst | −305,678.93 | 26.46% | 315,367.69 |
| Price Channel | minute_open | 481,810.37 | 40.89% | 34,407.39 |
| Price Channel | adverse | −156,265.20 | 32.79% | 199,031.54 |
| Price Channel | worst | −436,996.88 | 30.78% | 449,465.08 |

Log XZ is unchanged across the three settings: its entries are market orders at the bar open. Pivot and Price Channel, which enter on stops, go from strongly positive to negative once the option is priced through the trigger minute.

**Walk-forward with `adverse`, same window, no holdout.** Peek count stayed 0.

| strategy | OOS option ₹ | OOS max DD | OOS trades | param changes | windows with a choice |
|---|---:|---:|---:|---:|---|
| Pivot Extension | −108,668.21 | 122,802.65 | 383 | 1 | 4 of 7. Windows 1, 3 and 6 stayed flat. Faithful 15m, then faithful 15m, then carried_pivots 15m, then carried_pivots 15m. Test nets −10,394.43, −23,544.93, −23,521.68, −51,207.17. |
| Log XZ | 5,332.14 | 26,478.05 | 96 | 0 | 2 of 7. Same as the minute-open walk-forward: the first five stayed flat, then RMA 14 on 15m. Test nets +23,733.48 and −18,401.34. |
| Price Channel | −14,183.70 | 71,950.19 | 93 | 0 | 3 of 7. Length 40 on 15m. Test nets +24,093.91, −13,824.89, −24,452.72. The last four windows stayed flat. |

**Pivot `stop=na` (2026-10-03).** Same empty-state window as the parity table, quantity 1, no costs, no slippage. TradingView's #350 short stays open from 2026-09-30 12:15 until the 2026-10-01 14:25 stop, and the list has 351 closed trades. Turning a missing stop into a market order still produces 518 closed trades and several reversals through that afternoon. Skipping the missing stop and leaving the previous order working produces 13 closed trades, net −255.10, and the last closed trade exits 2026-09-01 10:50. Cancelling the missing side instead produces 11 closed trades, net −183.10, and the same last exit. Neither version is the Sep 30 short, and neither is 351. `tv_parity` keeps the previous order. Pivot parity is unresolved and parked: neither `stop=na` hypothesis reproduces TradingView's 351 trades, and the strategy loses under realistic fills.

**Delta-adjusted stop fills (2026-10-03).** Default for a stop inside the minute: option open plus the option-model-v1 delta (call positive, put negative) times the index move from that minute's open, clamped to the option minute's high and low. Market fills stay at the open. The old minute-open fill is now `optimistic` and the result says so. Saved on `835e8cf`, tree clean. Peek count stayed 0. Same realistic window and slippage 1.0. Index ₹ is unchanged.

| strategy | option ₹ | option win | option max DD |
|---|---:|---:|---:|
| Pivot Extension | −509,817.79 | 27.89% | 534,738.16 |
| Log XZ | −305,678.93 | 26.46% | 315,367.69 |
| Price Channel | 8,826.14 | 35.43% | 110,523.49 |

**Walk-forward, `delta_adjusted`, same window, no holdout.** Peek count stayed 0.

| strategy | OOS option ₹ | OOS max DD | OOS trades | param changes | windows with a choice |
|---|---:|---:|---:|---:|---|
| Pivot Extension | −41,495.51 | 82,817.65 | 567 | 1 | 6 of 7. The first window stayed flat. Faithful 15m for the next three tests, then carried_pivots 15m. Test nets +4,096.62, +1,799.24, −17,680.91, −16,110.32, +32,474.38, −46,074.52. |
| Log XZ | 5,332.14 | 26,478.05 | 96 | 0 | 2 of 7. Unchanged from the open fill: RMA 14 on 15m for the last two windows (+23,733.48, −18,401.34). |
| Price Channel | −30,607.41 | 93,341.02 | 308 | 2 | 5 of 7. Length 40 on 15m, then length 20 on 5m, then length 40 on 15m. Windows 5 and 6 stayed flat. Test nets +27,915.16, −3,474.75, −31,586.05, −18,224.23, −5,237.54. |

**Pine panel (Phase 4b, 2026-10-03).** The Pine editor is in the app. The scanner owns the session trap: a window is a hit on a timeframe when no chart bar, aligned from 09:15 and ending at or before 15:30, lies fully inside it. A bar that ends exactly on the window end does not fit. `1515-1520` is a hit on 5m and 15m. The pasted script is sent to the model as data to analyse. A comment telling the model that the session close works still leaves the scanner hit, and the card shows that the scanner and the model disagree. `stop=na` labels `tv_parity` "unverified: stop=na behaviour on TradingView not reproduced". A strategy saved under `app/strategies/user/` runs in a worker subprocess for the save check and for a normal backtest. That worker does not receive `OPENAI_API_KEY` or the Upstox token. The holdout was not run. Peek count stayed 0.

**Pine conversion fixes (2026-10-04).** `time()` session strings that arrive through an `input()` default or a simple assignment are resolved. A session that cannot be resolved is `unresolved: check by hand`, never clear. Price Channel's `1515-1520` input is a hit on 5m and 15m, and the overnight trap is a hit. The model saying the close does not fire while the scanner says clear or unresolved is a disagreement. A draft that is not a Strategy subclass is not a ready draft; the converter repairs at most twice. Conversion uses its own model (`gpt-5.4` on this account, at least 8000 output tokens). The report still uses `gpt-4o-mini`. Generated tests that do not run are dropped.

**Pine gate (2026-10-04).** Convert and Approve use the same AST check. `def __init__` and `super().__init__(...)` with no arguments to `super()`, inside that method, are allowed. Other dunder attributes stay banned. A draft that fails the check is not offered for Approve.

**Pine approve saves the file (2026-10-04).** Approve re-checks the AST and writes `app/strategies/user/<name>.py`. The panel shows that path. Drafts and acceptances are files in `data/pine/`, so a backend restart keeps the draft, the acceptance, and the saved strategy. The catalog lists `user:<name>`.

**Price Channel entry window (2026-10-04).** `entry_window` was using the bar's start minute, so a 15-minute bar starting at 14:45 counted as inside 09:15-14:50. It now uses the scanner rule: the bar fits only when it starts at or after 09:15 and ends strictly before 14:50. The 14:45 bar of a 15-minute chart ends at 15:00 and does not arm. A 5-minute bar that ends exactly at 14:50 does not arm either. A stop armed on an earlier bar still fills after the window. Realistic hand-port rerun, NIFTY, slippage 1.0, delta-adjusted options, sessions normal and weekend_full. Holdout was not run.

| window | timeframe | length | trades | index ₹ | option ₹ |
|---|---|---:|---:|---:|---:|
| 2026-04-01 .. 2026-06-30 | 5m | 20 | 163 | 93,034.50 | −2,224.21 |
| 2024-10-03 .. 2026-06-30 | 5m | 20 | 1,089 | 633,199.75 | 16,621.49 |
| 2026-04-01 .. 2026-06-30 | 15m | 20 | 71 | −3,562.00 | −45,204.07 |
| 2026-04-01 .. 2026-06-30 | 15m | 40 | 45 | −29,939.00 | −33,002.64 |
| 2024-10-03 .. 2026-06-30 | 15m | 20 | 506 | 187,840.75 | −73,280.70 |
| 2024-10-03 .. 2026-06-30 | 15m | 40 | 342 | 240,411.50 | 11,318.45 |

The previous full-window 5-minute result (1,098 trades, index 630,280.25, option 8,826.14) used the start-minute rule.

**Pine report network error (2026-10-04).** The OpenAI call connects directly. A proxy that refuses the CONNECT tunnel no longer becomes an empty HTTP 500; the report endpoint returns the failure text and the panel shows that text.

**Pine gates (2026-10-04).** The AST allow-list accepts exactly `from __future__ import annotations` and rejects every other `__future__` import. A failed check sent back to the model names the source line and the change, for example `remove line 1: from __future__ import print_function`. Convert refuses unless that exact report id and hash was accepted through `/api/pine/accept`. Save refuses unless that exact diff hash was approved through `/api/pine/approve`. Editing the report or the diff after that record is refused. A `accepted: true` field in the convert body is ignored. The holdout was not run. Peek count stayed 0.

**Pine typing import (2026-10-04).** `from typing import ...` is allowed. Other modules stay banned. The conversion prompt lists the exact allowed imports, and a failed check repeats that list with the error. The earlier Price Channel draft kept `from typing import Any` through both repairs because every prompt pasted that import from the reference files while the gate rejected it.

**Pine disabled buttons (2026-10-04).** A disabled Pine button shows the reason beside it. The latest Price Channel draft is not approvable because the AST gate rejects `from typing import Any`. The report acceptance for that convert is still stored.

**Pine context (2026-10-04).** The engine and the worker share one strategy context: bars, position, timeframe, and the rest of the hand-port reads. The conversion prompt includes that interface and the `entry_window` / `timeframe_minutes` signatures. A worker error fails the backtest with the error text. A finished run with no trades carries the warning `this run produced 0 trades`. Approve runs a five-day worker smoke before writing the file; a failure is not saved and goes back through the repair loop. Approving a name that is already saved asks before replacing it.

**Price Channel conversion vs hand port (2026-10-04).** Same six realistic runs: NIFTY, slippage 1.0, delta-adjusted options, sessions normal and weekend_full. Holdout was not run. Peek count stayed 0. The approved file is `app/strategies/user/price_channel_strategy.py`. It finished no run. Each one stopped with `WorkerError: '_Ctx' object has no attribute 'timeframe_minutes'` on `entry_window(t, ctx.timeframe_minutes)`. The hand port calls `timeframe_minutes(ctx.timeframe)`. The worker context has `bars` and `position` only, so the conversion placed no order. There is no generated entry or exit. The hand-port trades are unchanged from the entry-window table above.

**Pine worker parity (2026-10-04).** The worker is seeded with the engine's warm-up bars before the first trading bar, and it receives the same context. `IsolatedStrategy` copies the loaded strategy's settings. A missing `pyramiding` uses 0 and a missing `lots` uses 1, and the run warns. The hand port inside the worker matches the in-process engine on all six Price Channel runs: every trade, price, index net, and option net. An option position built from more than one entry fill or exit fill is refused. An option profit larger than the index move is a warning. The current Price Channel draft, still unapproved, now matches the hand port on those six runs. Holdout was not run. Peek count stayed 0.

**Phase 5 AI chart analyser (2026-10-04).** Analyse sends a compact context to the model and shows the reply in a side panel and as price lines on the chart. The label is "AI analysis: context, not a trade signal". The panel has no order control. Nifty option context uses the nearest weekly expiry from the expiry calendar, as a date. Each saved analysis is scored on 60 minutes, the same-session close, and 1, 3, and 5 later sessions, next to an always-bullish baseline and a baseline that follows the 1D EMA 20 slope. A move inside 0.3% of price is flat. Index charts with no volume leave VWAP empty. Holdout was not run.

**Analyser language, prices, and replay (2026-10-04).** `AI_ANALYSIS_LANGUAGE` defaults to English. A Chinese reply is rejected and the repair loop asks for English. A price in the text that is not exactly a structured field, such as a bull trigger written as 22445.6 while the drawn line is 22442.80, is rejected and repaired. During replay the analysis context is built only from bars at or before the cursor, the live option chain is not called, and the chart's last-price line — the candlestick series line, which has no title — is the cursor bar's close rather than that day's 15:30 close. Replay analyses are stored in `data/ai/replay/` and labelled replay. They are not scored in the live track record. The analyses already saved from replay on 1 Oct 2026 were removed from `data/ai/`. Auto-analyse stays off unless `AI_ANALYSIS_AUTO` is set. When it is on, it runs every 15 minutes on an open NSE session: the holiday calendar skips 2 Oct 2026, the 1 Feb 2026 budget Sunday is included, and a Muhurat runs when market_info says the market is open. The panel shows the same cost line. Holdout was not run.

**Holdout warning (2026-10-04).** The backtest form ends a research run on 2026-06-30. If Start/End overlaps the fixed holdout 2026-07-01 to 2026-10-01, including a blank End, the form shows that overlap and the research end date. A range that starts after 2026-10-01 does not warn. The holdout was not run.

**Drawings and fair value gaps (2026-10-04).** Built. The chart has a left toolbar (trend line, ray, rectangle, Fibonacci, text, measure, and the rest), anchors stored as time and price per symbol in `data/drawings.sqlite`, and fair value gaps as an indicator. A drawing made during replay is stamped with the replay cursor (`knownAt`) so it stays visible; a later live drawing is hidden. Future slots follow the session calendar. A higher-timeframe gap waits until candle 3 closes. Overnight gaps can be included or excluded, and the default is include. Holdout was not run.

**VWAP (futures volume) (2026-10-04).** On the Nifty index the Indicators menu offers this instead of the disabled price VWAP. Each IST session, VWAP is the index typical price weighted by the current-month Nifty future's 1m volume, so the line sits on the index. It rolls to the next month two trading days before expiry (a setting) or, when that setting is on, from the minute the next month's volume leads. Expired futures 1m volume backfills from 2024-10 through the same rate limit and Parquet layout; a minute with no futures volume keeps the previous value. The front future's live volume updates the line. Holdout was not run.

**Stochastic (2026-10-04).** TradingView's Stochastic is in the indicator registry: raw %K from the close inside the high-low range, %K an SMA of that, %D an SMA of %K. A flat range (highest high equal to lowest low) is empty, and that empty value stays empty through the smoothing window. Defaults are 14, 1, and 3, with bands at 80, 50, and 20. It draws in its own pane, the legend shows %K and %D, and more than one copy can be on the chart. Warm-up is the same no-look-ahead check as the other indicators, including NIFTY 5m and 15m. Holdout was not run.

**Drawing across timeframes (2026-10-04).** A rectangle, trend line, or Fibonacci drawn on 15m stays visible on 1m when one anchor is older than the loaded bars. That anchor's x comes from the NSE session calendar (bar count back from the first loaded bar), and the pane clips the visible part. Object-tree Zoom to loads the candles covering the whole drawing before it scrolls. Holdout was not run.

**Collapsed drawings (2026-10-04).** An intraday Fibonacci on a daily chart sits on one bar. The object tree lists every drawing for the symbol (type, timeframe it was drawn on, created time) and can select, hide, lock, delete, and zoom to it. Each drawing chooses which timeframes it appears on; the default is all of them. A drawing narrower than 10px draws lines only, and Fibonacci keeps only the labels that fit. A collapsed drawing still has an 8px hit area, so it can be selected and erased on the daily chart. Holdout was not run.

**Long and short position drawings (2026-10-04).** Built. A click places the entry, a 1% stop, and a target twice as far, with the right edge 15 session bars later. The outcome stays pending until price trades the entry, and becomes "not entered" if the right edge passes first. Labels are TradingView-style boxes: target outside the profit zone, stop outside the risk zone, and the P&L box on the entry line. The options line sits in that centre box. Holdout was not run.

**Replay (2026-10-04).** Replay plays stored candles only. The step unit is a chart bar or one minute, and one-minute steps leave the current candle forming. Speed is 1, 2, 5, or 10 of that unit per second. Candle, indicator, and lazy-load responses are capped at the cursor. A strategy stepped bar by bar matches the normal backtest on the same dates. "Next trade (review)" is a review shortcut and stays disabled in the future practice mode. The live feed is not started or stopped. The holdout was not run.

## Live signals (paper): backend core, partial

- `app/paper/`: closed 5m bars from live 1m bars (no look-ahead; a gap makes the bar incomplete and it is not traded); the strategy runs through `build_strategy` and `Strategy.on_bar` on closed bars only; BUY buys the ATM call and SELL the ATM put (nearest weekly, `choose_contract`).
- Paper fills: buy at the live best ask, sell at the live best bid, from depth quotes at most 60 s old; otherwise the option model (`options/position.py` `priced`, VIX from the store in the replay) with the fill flagged `modelled` and no slippage figure; otherwise unfilled. Charges from the dated cost table.
- Square-off at 15:15. Open P&L marked at the bid, net of estimated exit charges. Per-day JSON under `data/paper/`, weekly roll-up, and an end-of-day check that reruns the normal backtest and gives a reason for each difference.
- Tests: `tests/test_paper_*.py`, including a replay of the recorded 5 Oct 2026 feed through `LiveEngine` (skips when `data/` is absent).
- NOT built yet: start/stop in the live service, the panel, browser notifications and sound, chart markers, subscribing option contracts that the feed does not carry, the end-of-day check hooked to reconcile, and the weekly view. The 5 Oct recording has depth only for the front future, so every option fill on that day is modelled.

## Live signals (paper): wired to the feed, partly done

- Closed bars come only from exchange-final minutes (`i1`, or `official` after reconcile). A bar needs all five minutes, with their I1 OHLC. Tick-built minutes are refused.
- 5 Oct replay: live and backtest signals match (one signal, 13:20 BUY, same bar). The end-of-day check reports no differences. The only bar-level difference is the 15:25 bucket: its last minute (15:29) never becomes exchange-final on the live feed, so the bar is withheld as incomplete. The backtest uses the official 15:29 bar. Nothing can trade in that window.
- Warm-up: the backtest run for one day passes only that day's bars to the strategy (`on_bar`). Log XZ keeps its own state (RMA and log history), so the live session also starts with no warm-up to match. A multi-day backtest warms only from its own start, so its result depends on where the run begins. Open decision: warm the strategy on the bars before the run in the backtest engine (a critical module; it changes every backtest result).
- Option quotes: depth from the feed for the ATM call and put of the nearest weekly. Those keys are subscribed ahead of the spread recorder's ATM+-2 set, which is capped at 20. The 5 Oct recording has depth for the front future only, so its option fills are modelled.
- Fallback: the option model with the feed's VIX, and 0.5 pt slippage against us on modelled fills (the backtest's slippage label). Modelled fills are flagged and shown in amber on the chart.
- Log XZ runs with default parameters (RMA 14, 5m).
- Routes: `GET /api/paper/status`, `GET /api/paper/strategies`, `POST /api/paper/start`, `POST /api/paper/stop`, `GET /api/paper/day`, `GET /api/paper/week`.
- Panel: a Paper button in the header. It has a strategy picker, Start/Stop, the open P&L at the bid, the day's totals, and the signals log. Filled signals are markers on the NIFTY chart.
- After the reconcile, the end-of-day check reruns the normal backtest on the official bars and saves the differences in the day's file.
- NOT built: browser notifications and sound, the weekly view in the panel (the route exists), and the 6 Oct replay (no 6 Oct recording on this machine, so that test skips). `SPREAD_RECORDER_ENABLED` is not set in the local `.env`.

## Strategy warm-up, restart resume, session-end bar (2026-10-06)

- Warm-up: a backtest now shows its strategy the `warmup_bars` before its first tradable bar (default 500), with trading blocked: the position is flat and any signal is dropped. `on_start` runs before the first warm-up bar. Walk-forward windows are child backtests and warm the same way. A paper session warms on exactly those stored bars (`paper/history.py` `stored_warmup`, from `engine.warm_bars`).
- Proof (`tests/test_bt_warmup.py`): on a seeded 60-day series, a run from T gives the same signals after T as a longer run sliced at T; with `warmup_bars=0` they differ (control); warm-up bars never trade.
- Before/after (research window 2024-10-01 .. 2026-06-30, normal + weekend_full; holdout not run, peek count unchanged). Only Log XZ changes, because it keeps its own RMA and log history; the other strategies already read history through `ctx.bars`.

| run | before | after |
|---|---:|---:|
| Log XZ 5m index: trades / net ₹ | 1,675 / 295,903.75 | 1,677 / 294,763.75 |
| Log XZ 5m delta-adjusted options: net ₹ | −170,993.47 | −172,115.18 |
| Walk-forward 094b876a: trades / option net ₹ | 89 / 14,923.77 | 83 / 17,438.05 |
| Walk-forward 38c684f8: trades / option net ₹ | 553 / −45,317.33 | 554 / −48,054.47 |
| Pivot Extension, Price Channel, EMA crossover, Supertrend, ORB; walk-forward 79ec2b09, 7d2d6e80, a6757550 | | unchanged |

- 5 Oct replay with warm-up: 4 signals (10:45 SELL, 11:10 BUY, 11:15 SELL, 13:15 BUY), all modelled (no option depth that day); live and backtest agree, no differences.
- Session end: the session's last minute (15:29) usually has no I1. Once the session has ended, its complete tick bar becomes final with source `session_end`, so the 15:25 bar is no longer withheld. A minute with a connection gap stays unfinalised.
- Restart: a strategy that was running today starts again on restart: it warms, restores today's file (signals, trades, open position, last decided bar), and catches up from today's recording. Bars decided before the restart never trade again. A start with another strategy or other parameters on the same day is refused. A day that had already ended is loaded as it was, so the panel still shows it, and the 15:45 check still runs and is saved (on 6 Oct a reload between 15:30 and 15:45 had left the day without its check).
- The minute log keeps its close phase when the reconcile runs in a process that did not write it.
- The 15:45 reconcile writes the spread report (`data/spreads/reports/<day>.md` and `.json`); before, only a backend shutdown did.

## 6 Oct 2026: first day with option depth (SPREAD_RECORDER_ENABLED=true)

- Spreads, ATM, expiry day (DTE 0, nearest weekly only), one snapshot per contract per second: CE median 0.10 / p90 0.15 pt, PE 0.10 / 0.15. 09:15-11:00 is wider (0.15 / 0.20). 1-lot fill cost vs mid (lot 65): median 0.05 pt each side, round trip ≈ ₹6.50 (p90 ₹9.75); in fast minutes and in the 5 minutes after the 09:30 range break (09:40-09:45) 0.075 pt each side, round trip ≈ ₹9.75 (p90 ₹13.00). Level 1 covered one lot in every ATM snapshot.
- Reconcile: 5 Oct is final. 6 Oct is intraday_reconciled with 0 differences for NIFTY, VIX and the front future.
- Paper (Log XZ, RMA 14, 5m, warmed): one signal, 14:35 SELL, bought NIFTY 22700 PE 06 OCT 26 at the ask 28.85 (mid 28.825), squared off 15:17 at the bid 10.30. Gross −1,205.75, charges 49.33, net −1,255.08. Both legs from live quotes; no modelled leg. The replay of the recording gives the same signal and fills. End-of-day check against the official bars: 1 live, 1 backtest, no differences.
- The ten option keys subscribed for depth had no stored candles, so the reconcile counted each official minute as "added" and left them not final. Fixed below; today's ten entries were cleared from `reconcile.json`.

## Market-day fixes (2026-10-06, after the close)

- `npm run session`: backend without auto-reload, frontend as a production build behind `vite preview` (same proxy). `MARKET_DAY_CHECKLIST.md` has the routine and the 09:00-16:10 freeze: no code edits, no extra backends.
- Paper square-off is time-based: the first feed frame at or after 15:15:00 (exchange time) closes the position at that moment's bid, as the backtest squares off at the 15:15 open. It no longer waits for an exchange-final minute. A signal whose fill would land at or after 15:15 (the 15:10 bar on 5m) is recorded and not traded, as the backtest blocks it (`after_square_off`); before, paper would have traded it. 6 Oct replay: exit 15:15:00 at 11.70 (was 15:17 at 10.30), net −1,164.26; end-of-day check still has no differences.
- Reconcile: a key is reconciled only when it is a chart key or has stored candles. The spread recorder's contracts (and paper quote keys) are left out.
- Instrument snapshot: 6 Oct 08:44 the download was cut after 1,654,229 of 1,873,614 bytes (a Mac dark wake on battery; the 08:30 run waited for the wake) and the job did not retry. The backend's startup fallback took the 6 Oct snapshot at 09:04, so the day used current keys. The download now retries a cut connection, a timeout or a 5xx after 5, 20 and 60 s; a 4xx fails at once. `GET /api/instruments/snapshot/status` gives the newest snapshot and its age in NSE trading days; the header shows an amber badge when it is more than one trading day old.
- Paper panel: the signals table has fixed, padded columns (time, side, index, contract, fill) and the reason on its own line.
- Planned, not built: measured slippage in the backtest form, per DTE bucket and time of day, from the spread reports. Prepare it (not applied by default) once there are 10 sessions of spread data across different DTEs. Today is 1 session, DTE 0 only.

## 7 Oct 2026: cold start found, fixed after the close

- Live 7 Oct (Log XZ, 5m): `warm_bars` 0. `stored_warmup` took the window from the day's own first stored bar, and at the open nothing of the day is stored, so it returned nothing and the strategy started cold. Live: 2 signals (12:25 SELL, 14:35 BUY), both legs from live quotes, net −847.52; the 15:15:00 square-off exited at the bid 138.50. End-of-day check: the backtest had 6 (also 09:20 SELL, 10:30 BUY, 10:45 SELL, 10:55 BUY; reason: strategy state / warm-up). The 6 Oct test had passed only because it ran after 6 Oct was stored.
- Fix: `warm_bars` finds the window by date (the bars before the start date), so it never needs the day's own bars and equals the backtest's window once they exist. Tests: with and without the day's bars, and with missing days before it. A replay of 7 Oct, warmed, matches the backtest (6 and 6, no differences, every fill from a quote; net −5,718.92). `run_backtest` is unchanged.
- The replay tests now take contracts from the snapshot of the replayed day (`index_on`); the 7 Oct file no longer lists the weekly that expired on 6 Oct.
- 6 and 7 Oct are marked "dry run (cold start)" in `data/paper/dry_runs.json`; the weekly summary lists them and leaves them out of the totals (`excluded`). (6 Oct itself was warm and matched the backtest; marked on request.)
- Spreads 7 Oct, ATM, DTE 4: median 0.35 / p90 0.40 for CE and PE most of the day, 0.30 later in the day; 1-lot round trip ≈ ₹22.75 (p90 ₹26.00), ≈ ₹26.00 for PE in the 5 minutes after the 09:30 range break.
- Shutdown: the backend went down at 15:32 without a spread report. Reproduced: one Ctrl+C reaches uvicorn twice (the terminal signals the process group and `concurrently` forwards it), uvicorn takes the second SIGINT as "force exit" and skips the app's shutdown. `npm run session` now runs `python -m app.serve`: a repeat SIGINT within 5 s is ignored, the graceful wait is capped at 5 s, SIGTERM is graceful. The shutdown writes the spread report and flushes the paper day file, and warns when it is before 15:45 that the 15:45 jobs will not run. `npm run dev` (auto-reload) does not have this.
- Backend log: `data/logs/backend-YYYY-MM-DD.log` (IST date) next to the terminal: app and uvicorn lines, uncaught exceptions (also in threads), and a faulthandler traceback on a hard crash. Tests turn it off (`BACKEND_LOG_FILE=false` in conftest).
- Test fix: `test_search_kind_filter_and_validation` started failing on 7 Oct because the saved instrument sample's options expire on 6 Oct and search hides expired contracts by the real date. The test now searches as of the sample's snapshot day.

## Log XZ exit research and two paper strategies (2026-10-07, after the close)

Research only; the running paper strategy is unchanged. Log XZ RMA 14, 5m, options with real premiums (3,290 real fills, 48 modelled), delta-adjusted fills, slippage 0.2, sessions normal + weekend_full, 2024-10-03 .. 2026-06-30. Holdout not run, peek count 0. "Given back" = best open profit of the option over the holding (premium high, before charges) minus the trade's gross, per trade.

| variant | net ₹ | trades | win % | max DD ₹ | given back / trade ₹ (median) |
|---|---:|---:|---:|---:|---:|
| none (current) | −103,881 | 1,669 | 29.0 | 162,497 | 1,862 (1,399) |
| script defaults 10/7 pts | −153,753 | 1,669 | 40.7 | 153,753 | 274 (225) |
| index 30/20 | −181,987 | 1,669 | 38.6 | 181,987 | 649 (493) |
| index 30/30 | −198,180 | 1,669 | 44.2 | 198,180 | 690 (401) |
| index 30/50 | −222,205 | 1,669 | 47.6 | 222,205 | 718 (334) |
| index 50/20 | −187,925 | 1,669 | 29.5 | 187,925 | 868 (767) |
| index 50/30 | −206,587 | 1,669 | 34.0 | 206,587 | 935 (728) |
| index 50/50 | −212,054 | 1,669 | 38.1 | 213,389 | 964 (634) |
| index 80/20 | −135,573 | 1,669 | 25.3 | 148,979 | 1,057 (894) |
| index 80/30 | −159,113 | 1,669 | 28.9 | 161,293 | 1,163 (990) |
| index 80/50 | −150,671 | 1,669 | 32.5 | 156,572 | 1,206 (898) |
| premium +30% / −20% | −140,216 | 1,669 | 34.6 | 163,569 | 978 (649) |
| premium +30% / −30% | −155,159 | 1,669 | 37.1 | 176,572 | 1,016 (645) |
| premium +50% / −20% | −142,314 | 1,669 | 29.5 | 165,035 | 1,227 (926) |
| premium +50% / −30% | −155,657 | 1,669 | 31.8 | 172,123 | 1,278 (945) |

- No variant beats the current exits. Tighter exits raise the win rate and cut what is given back, but lose more: the few large winners pay for the many small losers.
- Walk-forward over the same 15 (6-month train, 2-month test, step 2; 7 windows, 105 combinations tried): a choice in 2 windows only, both "no target/stop", both lost on test (−29,316 and −33,197). The other 5 had no positive train result. Out-of-sample: −62,514 on 277 trades, max DD 91,856.
- New: option-premium exits (`premium_target_pct`, `premium_stop_pct` on a run and in a walk-forward grid; the backtest form has "Premium target %" and "Premium stop %"). They walk the contract's real 1m bars; a minute touching both levels exits at the stop; a gap through a level exits at the open; slippage applies. Every option trade now reports `max_open_gross` and `given_back`. Log XZ's own target/stop inputs are in the catalog (checkbox + points).
- Fixed while running: the walk-forward's run-time check dropped premium combinations silently (77 of 105 tried).
- Paper: two strategies at once (slots 1 and 2), each with its own session, position, P&L and day files (`data/paper/` and `data/paper/slot2/`). The panel shows both; slot 2's chart markers start with "2·". Paper does not apply a strategy's own target or stop yet, so a start with `use_target` / `use_stop` is refused (400) rather than run as something else.

## Price Channel at measured slippage 0.2 (2026-10-07, after the close)

Options, real premiums, delta-adjusted fills, sessions normal + weekend_full, 2024-10-03 .. 2026-06-30. Holdout not run, peek count 0. The slippage 1.0 rows are rerun on today's code; they reproduce the earlier results exactly (16,621.49 and 11,318.45 on 2026-10-04).

| run | slippage | option net ₹ | trades | win % | max DD ₹ | slippage cost ₹ |
|---|---:|---:|---:|---:|---:|---:|
| 5m length 20 | 0.2 | 128,704.61 | 1,089 | 36.8 | 62,099 | 28,182 |
| 5m length 20 | 1.0 | 16,621.49 | 1,089 | 35.6 | 109,723 | 140,323 |
| 15m length 40 | 0.2 | 45,299.77 | 342 | 43.6 | 80,718 | 8,650 |
| 15m length 40 | 1.0 | 11,318.45 | 342 | 42.1 | 95,138 | 42,648 |

Walk-forward (6-month train, 2-month test, step 2, 7 windows), out-of-sample option net:

| grid | slippage 0.2 | slippage 1.0 |
|---|---:|---:|
| 5m L20 and 15m L40 (2 combos) | +27,100.26 (373 trades, max DD 60,873) | −30,189.09 (306 trades) |
| length 20/40 × 5m/15m (4 combos) | +20,913.11 (426 trades, max DD 74,438) | −30,189.09 (306 trades; the stored 2026-10-03 run was −30,607.41 on older code) |

- 0.2, 2 combos, test windows: +30,854 (15m L40), +423 (15m L40), −17,990 (5m L20), −5,671 (5m L20), no choice, no choice, +19,483 (5m L20). Two windows carry the result. The last window chose 5m length 20.
- Slippage: 0.2 premium points per leg is the measured ATM figure from 2 days of spread data (6 Oct DTE 0: one-lot fill cost 0.05 each side; 7 Oct DTE 4: 0.175 each side). Re-check when 10 sessions across different DTEs are recorded. At 1.0 the same walk-forward is negative, so this result depends on that measurement.
- Slot 2 for 8 Oct: Price Channel, length 20, 5m (the walk-forward's last choice). Paper now runs stop-order
  strategies: a stop is armed on the closed bar (replaced by tag, as Pine's strategy.entry does), fills when the
  live index price crosses it (option bought at the ask then), a fill against the position reverses it, one in
  the direction already held is cancelled (pyramiding 0), nothing fills at or after 15:15. The strategy reads its
  bars (warm-up + live) through `ctx.bars`.
- Bar decision lag: the backtest's stop is live from its bar's end; paper learns the level when the bar is
  decided (its last minute exchange-final, about a minute later). A level the index crossed in that gap fills
  when it is armed, at the live price then, noted on the signal (5 Oct 10:55 was this case).
- The end-of-day check compares a stop strategy on the bar each fill is in (`basis="fill"`).
- Replays of 5, 6 and 7 Oct through paper match the backtest with no differences (3, 2 and 3 fills; 6 and 7 Oct
  from live quotes, 5 Oct modelled: no option depth that day). Tests: `test_paper_stops.py`, and the Price Channel
  replay tests in `test_paper_replay.py`.
- A failure in one paper slot is logged and skipped; the other slot and the feed go on.

## 8 Oct 2026: forward-test day 1 (both slots warm)

Paper, 5m, 1 lot, weekly 13 Oct (DTE 3). Both slots warm (500 bars). End-of-day check: 1 live signal, 1 backtest, no
differences, in each slot. Holdout not run; the comparison runs below are on 8 Oct only (forward period).

| slot | signal | contract | entry | exit (15:15:00 bid) | net ₹ |
|---|---|---|---|---|---:|
| 1 Log XZ RMA 14 | 09:20 bar SELL, filled 09:26:00 | 22500 PE | 139.50 quote (mid 139.30) | 287.25 (mid 287.60) | +9,516.62 |
| 2 Price Channel 20 | sell stop 22521.05, hit 09:24:37 | 22500 PE | 126.25 quote (mid 126.075) | 287.25 (mid 287.60) | +10,378.24 |

Live vs the backtest's option model (delta-adjusted, slippage 0.2, real premiums from today's intraday 1m bars,
held in a scratch store; `data/option_history` has no 13 Oct file yet, the capture uses the historical API, which
has no same-day data):
- Log XZ: model 128.90 at the 09:25 open, paper 139.50. Paper decides a market signal when the bar's last minute
  is exchange-final (about a minute after the bar ends), so it fills ~09:26:00. Every live Log XZ entry so far
  (6, 7, 8 Oct) was decided at bar end + 1:00. Today the PE rose 10.6 points in that minute: −₹689 at entry.
  Exit 287.25 vs model 286.50 (+₹48.75). Net −₹640.64 vs the model's +10,157.26.
- Price Channel: 0 late fills (the stop was armed from the 09:15 bar, filled inside the 09:20 bar). Contract
  differs: the backtest takes the strike from the last index 1m close before the fill minute (09:23 close
  22530.55 → 22550 PE, entry 149.50, net +11,311.95). Paper takes it at the fill tick (22520.45 → 22500 PE).
  On the same 22500 PE the model gives 125.58 at 09:24: paper paid 0.67 more (−₹43.55), exit +₹48.75,
  net +₹5.00 vs the model's +10,373.24. Running total from today: 1 fill, 0 late, −0.67 points at entry.
- Feed: no data 09:43:35–09:44:35 and 09:49:06–09:50:06; two watchdog reconnects, backfilled. The 09:40 and
  09:45 5m bars are incomplete in paper (no signal fell there). Reconcile 15:45: Nifty and VIX 0 differences,
  48704 1 difference (18 expected); 8 Oct `intraday_reconciled`, 5-7 Oct `final`.
- Nifty official 1m bars are flat at 22216.00 from 15:15 to 15:27 (upstream; the reconcile agrees with them).
- Spreads, ATM, DTE 3: median 0.30 / p90 0.40 (CE), 0.30 / 0.35 (PE); one-side 1-lot fill 0.15, round trip ₹19.50.
  CE widened after 13:15 (0.35-0.40, ₹26.00 from 14:15), PE narrowed after 15:00 (0.25). Since 6 Oct, one-side
  ATM 1-lot fill: 0.05 (DTE 0), 0.175 (DTE 4), 0.15 (DTE 3), mean 0.125. Paper's own legs today: 0.20 / 0.175 in,
  0.35 / 0.35 out (the 15:15 square-off, ITM by then).
- Health: one backend process 08:33-17:11, no restarts, 4 warnings (2 Upstox market-status retries at 09:44,
  2 reconnects), no errors; clean shutdown with the spread report and both day files.

## Live timing, ATM at the fill, gap bars, option capture (2026-10-08, after the close)

Decided after forward-test day 1. Code on `0c1d425` and `219c6da`; the research runs below are saved on `219c6da`,
tree clean. Holdout not run, peek count unchanged.

- **Live timing** (backtest setting, default on; off = the old bar-end timing, still selectable in the form, the
  run request and walk-forward). A market signal fills at the open of the minute after the bar closes, the minute
  paper decides it in. A stop works from that minute; a level the index touched in the lag minute fills at that
  minute's open, flagged `late` (paper: "crossed before the order was armed"). A strategy's cancel takes effect at
  the same minute, so a replaced level still works through the lag minute, as in paper. Needs 1m source bars (off,
  with a warning, on a coarser source); the Pine bar path and same_bar_close keep their own timing. A saved run
  shows `late` per trade and `late_entries` in the index summary. Test: 8 Oct Log XZ fills at 09:26 (paper 09:26:00).
- **ATM at the fill.** The option overlay takes ATM from the index fill price: the stop level for a stop fill, the
  minute's open for a market fill (or a stop that gapped or filled late). It used the last 1m close before the
  fill. Paper now takes a market fill's ATM from the live index at the fill (it used the bar close), a stop fill's
  from its level, and a late fill's from the live price at arming.
- **8 Oct again, both changes, priced from the stored bars:** Log XZ 22500 PE entry 140.10 at 09:26 (paper 139.50),
  net +9,428.94 (paper +9,516.62; the gap was −640.64). Price Channel 22500 PE (was 22550) entry 125.58 at 09:24
  (paper 126.25), net +10,373.24 (paper +10,378.24).
- **Feed gaps.** Backfilled minutes count as final for paper. A bar left short waits up to 180 s (exchange time) for
  the reconnect backfill; the service re-sends the index's final minutes to paper after an index backfill or
  release (the engine re-sent only its last two bars, and minutes that arrived while the index was withheld never
  reached paper). The rebuilt bar and any bar due behind it are decided late, in order; their signals say
  "late after gap" and nothing opens at or after 15:15. A gap never filled is given up, logged as a warning and
  listed in the day file (`given_up_bars`); `late_bars` lists the rebuilt ones. 8 Oct, from the log: the 09:43 and
  09:49 backfills landed (09:44:47, 09:50:18) before the next minute was final, so the 09:40 and 09:45 bars would
  have completed (inferred, not replayed: the feed recording holds no backfill responses).
- **Option capture.** The current session of a listed contract comes from the intraday endpoint (the historical one
  has no same-day data), and an empty answer for the current session is never marked source_empty (the 8 Oct
  marker that blocked all 22 contracts). `capture_session` stores the nearest weekly, ATM ±5 over the day's
  range; the backend runs it after the 15:45 reconcile, the script by hand (`--day`, `--window`). Stored now:
  13 Oct expiry, 8 Oct (38 contracts, 14,630 bars) and 7 Oct (28 contracts).
- Stale worktree: `main` was checked out in a 5 Oct benchmark worktree (`scratchpad/before`, unused, its `data`
  was a symlink to the real data). Symlink removed first, then the worktree; `main` is checked out in the repo.

Before / after, options, real premiums, delta-adjusted, slippage 0.2, sessions normal + weekend_full,
2024-10-03 .. 2026-06-30. "Before" is the 7 Oct code (rerun today on `539f99d`: Price Channel 5m and Log XZ
reproduce exactly); the middle column is today's code with live timing off, so it isolates ATM-at-the-fill.

| run | before ₹ | ATM at fill only ₹ | after (both) ₹ | trades | max DD before → after ₹ | late entries |
|---|---:|---:|---:|---:|---:|---:|
| Price Channel 5m L20 | 128,704.61 | 115,659.96 | 102,176.66 | 1,089 | 62,099 → 71,756 | 152 |
| Price Channel 15m L40 | 45,299.77 | 44,486.93 | 48,267.73 | 342 | 80,718 → 81,357 | 45 |
| Log XZ 5m RMA 14 | −103,881.02 | −106,781.97 | −132,155.42 | 1,669 | 162,497 → 165,983 | 0 |
| WF 5m L20 / 15m L40 (2 combos) | +27,100.26 (373) | +10,922.22 (306) | +8,666.09 (306) | | 60,873 → 57,922 | |
| WF length 20/40 × 5m/15m (4) | +20,913.11 (426) | +4,204.39 (359) | +8,666.09 (306) | | 74,438 → 57,922 | |

- Index ₹ (same runs): Price Channel 5m 633,199.75 → 611,456.75; 15m 240,411.50 → 240,476.00; Log XZ 298,905.00 →
  216,318.25. Log XZ's one-minute-later market fills cost 82,587 index ₹ over 1,669 trades.
- Walk-forward after, test windows (both grids chose the same): +35,012 (15m L40), −3,490 (15m L40), −13,758
  (5m L20), −9,004 (5m L20), no choice, no choice, −93 (15m L40). Before, window 7 chose 5m L20 and made +19,483;
  with ATM at the fill its train result ranks 15m L40 first. One window carries the result.
- Run ids (after / ATM-only): PC 5m 27352b0b / 380f7331, PC 15m ebc0aa0e / 5c66cd0e, Log XZ ef091bad / 4a9b564c,
  WF2 4e9994b6 / 4d3ecc5e, WF4 35140f91 / fa22d675.
- Price Channel 5m L20 stays positive at 0.2 (+102,177) but most of the 7 Oct margin over 1.0 slippage is gone; the
  walk-forward out-of-sample is +8,666 on 306 trades, close to flat. Log XZ is worse.

## 1:2 exit rules and the trade report (2026-10-08, evening)

Code on `12eae80` (backtest) and the paper commit after it. Research runs saved on `12eae80`, tree clean (run from a
worktree pinned at that commit). Holdout not run, peek count unchanged. Paper slots 1 and 2 are unchanged.

- **Rules** (`app/exits/rules.py`, one module for the backtest and paper): `premium` stop −20% / target +40% of the
  option's entry fill; `atr` stop 1x / target 2x ATR(14) of the strategy's timeframe from the index fill (ATR as
  of the bar that placed the entry; an incremental ta.atr, equal to the chart's). Hit rule: a price that opens
  through a level exits at the open; a minute touching both is the stop. Opposite signals and the 15:15
  square-off still close trades.
- **Backtest**: run setting `exit_rule` (form, run request, walk-forward; one exit setting at a time). Premium is
  the option overlay's premium walk on the contract's real 1m bars (the index trade stays open, so a reversal
  still closes or opens); ATR is the broker's bracket on the index 1m bars (the index position closes, so a later
  same-direction signal can enter again). Fixed on the way: a reversal now cancels the closed position's bracket
  (it could have closed a later position at the old level).
- **Paper**: the rule travels in a slot's params (`exit_rule`), so the same-settings check, a restart and the
  end-of-day backtest use it. Premium checks every traded price of the open contract; ATR every index price;
  a hit sells at the bid. With a rule, the index side decides "already in that position" (after a premium exit
  a same-direction entry is cancelled, as the backtest broker does). Slots 3 and 4 added: defaults Log XZ and
  Price Channel 20, both with 1:2 premium. `npm run session` starts none of them by itself.
- **Trade report** (`app/exits/report.py`): one row per trade in the paper day file, the panel and every
  backtest result: signal bar, trigger index, fill time, contract, entry premium (real / modelled), index and
  premium stop/target (the other side estimated through the model delta, marked `~`), exit time and premium,
  exit reason (target / stop / reversal / square-off), net, R = net / ((entry − premium stop) x units). Daily
  (`summary.exits`) and weekly (`/api/paper/week` `exits`) counts; the panel shows both per slot.
- **Paper vs backtest on the recordings** (premium, replayed through paper vs the backtest on the stored option
  bars): Log XZ 7 Oct (6 trades), Log XZ 8 Oct (1), Price Channel 8 Oct (1): the same trades, exit reasons and
  exit minutes (a test). Price Channel 7 Oct: 1 of 3 differs: paper bought at 156.25, the delta-adjusted backtest
  fill was 151.86, so the stop levels differ (stop in paper, reversal in the backtest). ATR: reasons mostly
  agree, but a 1x ATR stop is close to the noise: on 8 Oct paper's index fill was 22499.85 (the tick at
  09:26:00.137) and the backtest's 22500.90 (the 09:26 open), stops 22524.65 vs 22525.70, and the 09:30 high
  22525.55 stopped only paper. Price Channel 8 Oct with ATR diverges after the 09:44 feed gap.

Research: options, real premiums, delta-adjusted, slippage 0.2, live timing on, sessions normal + weekend_full,
2024-10-03 .. 2026-06-30; Log XZ RMA 14 5m and Price Channel 20 5m. Walk-forward: 6-month train, 2-month test,
step 2, 7 windows, the default grids (Log XZ length 10/14 x 5m/15m; Price Channel 20/40 x 5m/15m): 4 settings x 7
windows = 28 combinations per walk-forward, 168 over the six.

| strategy | exits | net ₹ | trades | win % | max DD ₹ | target / stop / reversal / square-off | avg R | WF out-of-sample ₹ (trades, max DD) |
|---|---|---:|---:|---:|---:|---|---:|---:|
| Log XZ | none | −132,155.42 | 1,669 | 29.4 | 165,983 | 0 / 0 / 1,266 / 403 | | −15,675.34 (210, 41,696) |
| Log XZ | 1:2 premium | −161,892.65 | 1,669 | 31.3 | 173,509 | 297 / 549 / 678 / 145 | −0.13 | 0 (no window chose) |
| Log XZ | 1:2 ATR | −234,565.25 | 1,669 | 31.3 | 236,496 | 408 / 882 / 354 / 25 | −0.21 | −19,154.38 (41, 19,154) |
| Price Channel 20 | none | 102,176.66 | 1,089 | 36.4 | 71,756 | 0 / 0 / 661 / 428 | | +8,666.09 (306, 57,922) |
| Price Channel 20 | 1:2 premium | 7,664.85 | 1,089 | 37.3 | 50,923 | 300 / 446 / 184 / 159 | −0.01 | +34,287.35 (352, 38,444) |
| Price Channel 20 | 1:2 ATR | −167,284.70 | 2,613 | 34.7 | 190,259 | 867 / 1,617 / 40 / 89 | −0.12 | −22,061.03 (110, 51,053) |

- Full window: neither 1:2 rule beats no exits for either strategy. Premium cuts Price Channel's drawdown
  (71,756 → 50,923) but most of the net with it; ATR is worse everywhere (2,613 Price Channel trades: after a
  bracket exit the index is flat and the channel re-enters).
- Price Channel premium walk-forward: +34,287 vs +8,666 without exits, but window 6 alone is +43,239 (40/15m);
  the other six sum to −8,952. One window carries it, as before.
- Run ids: full Log XZ none / premium / ATR 0397b9b4 / 960928dc / bdd7e742; Price Channel cc103c05 / d5b6de89 /
  fdbbac07; walk-forward Log XZ dc4720a9 / dc9dd61f / 2029ca3b; Price Channel 34c88cb6 / d3a7d5a6 / 8b082bb3.

## Paper: live vs replay kept apart; Trades view (2026-10-08, night)

- Found: slots 3 and 4 were started at 22:01, after the close. The Start caught up from the recording and wrote
  that replay as the live 8 Oct day (slot 4 +3,128.44, and a W41 week total). Now a Start after the day's session
  ended (15:30 IST) is a replay: it writes only `slotN/replay/<day>.json` (source replay), never the live file,
  and ends when the catch-up is done. In a live day every signal and trade carries its source (live, or replay
  for what the catch-up decided after a late Start or a restart); the day summary and the week count live trades
  of live days only (`summary.replay` lists the rest). Files from before sources were run live and count.
- Cleanup of 8 Oct (slots 3 and 4): the backend that wrote them was still running (old code) and would write them
  back as live when it stops, so they were not moved tonight. After stopping it (one Ctrl+C):
  `cd backend && uv run python -m scripts.paper_mark_replay --day 2026-10-08 --slot 3 --slot 4`.
- Trades view (`GET /api/paper/trades`, the panel's Trades button): one row per trade over all slots, slot and date
  filters, the asked columns in order, IST HH:MM:SS, 2 decimals, net green/red, sticky header, horizontal
  scroll, sortable, CSV, a totals row (trades, wins, net, average R, exits by reason). Bottom drawer (drag to
  resize, full screen) and a resizable side panel; sizes remembered in the browser. A row click switches the
  chart to NIFTY50, jumps there and draws the trade like the position tool from its stored levels and result
  (not saved with the drawings). Older trades take the signal bar and trigger from their signal record and the
  Nifty at exit from the 1m candles (marked ≈); new trades store the Nifty at exit.

## 9 Oct 2026: forward-test day 2 (four slots)

All four slots live from the open (warm 500 bars), 75 closed bars each, no incomplete, late-after-gap or given-up
bars; every signal and trade `live` (no replay entries). End-of-day check: 3 live vs 3 backtest signals, no
differences, in every slot. Slots 3 and 4's 8 Oct files (the 22:01 replay, rewritten as live by the old backend
at 08:33) were moved to `replay/` with `scripts.paper_mark_replay` after the backend stopped.

| slot | strategy | trades | target / stop / reversal / square-off | net ₹ | week (live days) net ₹ |
|---|---|---:|---|---:|---:|
| 1 | Log XZ | 3 | 0 / 0 / 2 / 1 | +8,577.67 | +18,094.29 (4 trades; 6-7 Oct dry runs out) |
| 2 | Price Channel 20 | 3 | 0 / 0 / 2 / 1 | +698.89 | +11,077.13 (4) |
| 3 | Log XZ, 1:2 premium | 3 | 2 / 0 / 1 / 0 | +8,136.52 | +8,136.52 (3) |
| 4 | Price Channel 20, 1:2 premium | 3 | 1 / 1 / 0 / 1 | +1,996.38 | +1,996.38 (3) |

- Paper vs backtest (live timing, delta-adjusted, slippage 0.2, real premiums from the 15:45 capture): every trade
  in every slot has the same contract, entry and exit minute, and exit reason. Net: slot 1 +8,577.67 vs
  +8,558.16, slot 2 +698.89 vs +363.68, slot 3 +8,136.52 vs +8,035.29, slot 4 +1,996.38 vs +1,939.65.
- Fill-price-driven levels: Price Channel's stop entries filled 0.66-1.36 points under the delta-adjusted model
  (131.85 vs 133.20, 111.30 vs 111.96, 133.35 vs 134.71), so slot 4's premium levels sat 0.5-1.9 points lower
  (stop 105.48 vs 106.56, target 184.59 vs 186.48); no exit changed (the 12:54 stop hit both in the same minute).
  Log XZ market fills were within 0.5 points (levels within 0.7).
- Spreads 9 Oct, ATM, DTE 2: CE median 0.30 / p90 0.35, PE 0.25 / 0.30; one-side 1-lot fill 0.15 (CE) / 0.125
  (PE), round trip ₹19.50 / ₹16.25. Since 6 Oct (DTE 0, 4, 3, 2): mean one-side 0.128, round trip ₹16.66. Paper's
  own legs today: 0.13-0.19 points on average per slot.
- Health: one backend 08:36-16:17, feed live 08:55-15:40 with no reconnect, no warnings, no errors. Reconcile:
  8 Oct `final` (historical, 0 differences), 9 Oct `intraday_reconciled` (Nifty, VIX 0 differences; 48704 1 of 14
  expected). Option capture 15:45: 13 Oct expiry, 17 strikes, 34 stored, 0 empty, 0 failed.

## Review fixes (2026-10-11, Sunday)

From `docs/reviews/2026-10-11-octo-review.md`, in the order asked. Tests first for each; holdout not run, peek count
unchanged.

- **C1.** Conversion no longer asks the model for tests and never runs any. A draft is checked only by the AST gate,
  compile, the look-ahead and determinism runs, and the worker smoke backtest.
- **C2.** Four layers for user strategies. The AST gate refuses dangerous names anywhere (not only direct calls), quoted
  type hints, typing names outside a list (no `get_type_hints`, `ForwardRef`, re-exported modules), and frame and
  `format` attributes; `import math` is allowed. The worker runs the module with restricted builtins and an import
  hook (contracts, pine_common, typing, `__future__`, math); after start-up no new `app.*` module can be imported and
  `app.config` never (checked on start). The worker runs under macOS `sandbox-exec`: deny by default, no network, no
  process, reads only its temp dir plus the read-only Python runtime and `backend/app`, writes only its temp dir;
  the environment is an allow-list. Without `sandbox-exec` a user strategy does not run. The three bypasses from
  the review are tests.
- **H1.** FVG `show_last` limits only the boxes the chart draws; the series a strategy reads keeps every gap. The
  look-ahead test 1d now covers `stoch` and `fvg`, and fails when a registry type is missing from it.
- **H2.** The backend refuses a research run or a replay whose range touches the holdout (a blank End counts), when it
  is requested and again before the engine. A holdout run is not replayed; only the holdout action runs those dates,
  after recording the peek. The form says so and disables Run.
- **End-of-day check.** Trade level: paper and the backtest (option overlay, slippage 0.2, premium walk on the stored
  option bars) are matched on direction and fill minute and compared on status, contract, exit minute and exit
  reason. The 15:45 job captures the day's option bars before the check. Rerun on 8 and 9 Oct: every slot matches
  (8 Oct: slots 1 and 2 live, slots 3 and 4 the replay files; 9 Oct: all four live). 5, 6 and 7 Oct replays also
  match at trade level.
- **Paper.** A Start from the panel builds, warms and catches up in a worker thread while the feed goes on, then
  replays the frames recorded meanwhile on the event loop and goes live (the slot shows "Starting…"). A restart still
  resumes on the startup path, before the feed connects. A square-off with no quote and no live model price records
  one row and closes at the model price with the last stored VIX close (noted on the trade); with no price at all it
  retries quietly.
- **Tests.** The history-sync date is injected (the test had started failing on 11 Oct). `tests/fixtures/paper_day`
  (3 MB, 9 Oct, built by `scripts/make_paper_fixture.py`) lets the paper-vs-backtest and worker parity tests run on a
  clean checkout. Backend 1410 passed, 1 skipped (7d, no contract note); a copy with no `data/` and no `.env`: 1360
  passed, 51 skipped (the real-data layers). Frontend 355 passed, typecheck clean, build OK.

## 12 Oct 2026: forward-test day 3 (four slots)

All four slots started at 08:40 (before the feed, so the new off-loop Start had no frames to catch up on), warm
500 bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars; every signal and trade `live`, every
premium leg a real quote (0 modelled). Settings unchanged. End-of-day check: slots 1, 2 and 4 no differences; slot 3
one (below).

| slot | strategy | trades | target / stop / reversal / square-off | net ₹ | live days to date net ₹ |
|---|---|---:|---|---:|---:|
| 1 | Log XZ | 3 | 0 / 0 / 2 / 1 | +7,983.85 | +26,078.14 (7 trades: 8, 9, 12 Oct; 0 / 0 / 4 / 3) |
| 2 | Price Channel 20 | 1 | 0 / 0 / 0 / 1 | +7,222.31 | +18,299.44 (5: 8, 9, 12 Oct; 0 / 0 / 2 / 3) |
| 3 | Log XZ, 1:2 premium | 3 | 2 / 1 / 0 / 0 | +2,891.14 | +11,027.66 (6: 9, 12 Oct; 4 / 1 / 1 / 0) |
| 4 | Price Channel 20, 1:2 premium | 1 | 0 / 1 / 0 / 0 | −1,084.95 | +911.43 (4: 9, 12 Oct; 1 / 2 / 0 / 1) |

- Trades (13 Oct expiry, 1 lot of 65): Log XZ 22600 PE 09:21 @ 84.15 (slot 1 reversal 09:26 @ 126.75, +2,703.51;
  slot 3 target 09:23:35 @ 117.30, +1.91R), 22550 CE 09:26 @ 101.80 (slot 1 reversal 09:51 @ 79.00; slot 3 stop
  09:40:10 @ 81.60, −1.04R), 22500 PE 09:51 @ 88.75 (slot 1 square-off @ 194.85, +6,822.38; slot 3 target 10:51:33 @
  123.20, +1.88R). Price Channel 22500 PE 09:24 @ 82.60 (slot 2 square-off @ 194.85, +7,222.31; slot 4 stop 09:28:38
  @ 66.80, −1.01R). Nifty 22586 at the first fill, 22316.85 at the square-off.
- Slot 3 difference: the 09:51 PE's exit minute, paper 10:51, backtest 10:50 (same contract, fill minute and reason).
  Fill-price-driven levels again: paper's real entry 88.75 vs the model's 88.40 put the +40% target at 124.25 vs
  123.76; the 10:50 bar of 22500 PE reached 123.85, between the two. Net +2,174.07 vs +2,220.19.
- Spreads 12 Oct, ATM, DTE 1: CE median 0.20 / p90 0.25, PE 0.20 / 0.30; one-side 1-lot fill 0.10 (both), round
  trip ₹13.00. Since 6 Oct (DTE 0, 4, 3, 2, 1): mean one-side 0.1225, round trip ₹15.93. Paper's own legs today:
  0.075-0.16 points on average per slot.
- Health: one backend 08:28-16:11, feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0 errors,
  no sandbox or worker errors (no user strategy ran). Option backfills at 09:54, 11:00, 11:17, 14:29 were contracts
  first subscribed as the ATM moved, not gaps. Reconcile: 9 Oct `final` (0 differences on all three), 12 Oct
  `intraday_reconciled` (Nifty, VIX 0 differences; 48704 1 of 12 expected: the 09:15 futures bar, as on 9 Oct).
  Option capture 15:45: 13 Oct expiry, 18 strikes, 36 stored, 0 empty, 0 failed.
- **End-of-day check, after the close (12 Oct).** An exit-minute difference caused by fill-dependent stop or target
  levels is now a "fill-driven level difference": the same contract and exit reason, two different levels (each
  side's own fill), and the bar at the earlier exit reached only the earlier side's level. It goes to the check's
  `fill_driven` list with both levels and that bar (option bars for a premium level, index bars for an index level),
  not to `differences`. Rechecked from the saved file, slot 3's 12 Oct case is now 0 differences and 1 fill-driven
  (premium target 124.25 vs 123.76; 22500 PE 10:50 high 123.85). The saved day files were not rewritten. Backend
  1417 passed, 1 skipped.
- **Stored checks recomputed (12 Oct, `scripts/paper_recheck_eod.py`, commit da1450f).** Every live day file from 8 Oct,
  all slots (10 files; the two 8 Oct replays have no check): only `eod_check` replaced, with `recomputed` {on, commit};
  every other key checked identical against a backup. Slot 3 12 Oct: 1 difference became 0 differences and 1
  fill-driven. 8 and 9 Oct (slots 1-4) held the old signal-level check (written before the 11 Oct trade-level
  check); now trade-level, still 0 differences and 0 fill-driven. The other 12 Oct files: unchanged.
- **Paper alerts (12 Oct, after the close).** A sound and a browser notification for each live paper entry (an option
  bought: a rising chime of about 2 s, played twice) and exit (an option sold: a low triple bell), made with the Web
  Audio API. Notification: slot, BUY/SELL, contract, price; exits also the reason and net. Panel: "Enable sounds" (one
  click per page session; "sounds OFF" until then), volume, a switch per slot (all on by default), "Test entry sound"
  and "Test exit sound"; volume and switches remembered in the browser. Never for a replay run or for what a late
  Start's catch-up decided (marked `replay`), nor for what a slot already had on the first poll after a page load or
  after it became running. The status poll moved from the panel to App, so alerts go on while the panel is closed.
  Frontend 370 passed, typecheck clean, build OK.

## 31 Oct 2026: catch-up after 13-30 Oct (TradeBoss off)

No live sessions 13-30 Oct: 13 trading days (13-16, 19, 21-23, 26-30 Oct; 20 Oct Dussehra). Saturday, outside the freeze.

- **Candles.** Nifty 50 and India VIX 1m 3-30 Oct fetched (7,125 bars each); the Nov (61471) and Dec (58875) futures
  through 30 Oct; the October future (expired 27 Oct) through the expired-instrument API into
  `NSE_FO_48704_27_10_2026` (27 Jul-27 Oct). Every vacation day: 375 bars, `normal`, on all five. No source_empty in
  the period (the list's entries are 2024-25 contracts, 4 Oct (a Sunday) and the October future before its listing).
- **Reconcile.** 12 Oct NSE_FO|48704 could not go `final`: after its expiry the historical endpoint answers "Invalid
  Instrument key". `reconcile_missed` now fetches a stored contract whose expiry has passed from the expired-instrument
  endpoint (`NSE_FO|48704|27-10-2026`). Run by hand: 385 official bars, 0 differences, 10 expected (15:30-15:39);
  0 days not final. The vacation days are history-API bars (nothing live-built to reconcile). The running session
  backend does not have the fix until its next start.
- **Option history.** Every vacation day, ATM ±5 over the day's range, nearest weekly (13, 19, 27 Oct through the
  expired API; 3 Nov listed): 450 contract-days, 0 empty, 0 not listed, 0 failed, 385 bars each, lot 65. Stored with
  `capture_session`, so labelled `live-recorded` like the nightly capture.
- **Instrument snapshots.** Missed trading days: 13, 14, 15, 16, 19, 21, 22, 23, 28, 29, 30 Oct (DNS failures from 14 Oct;
  no run logged on 13 Oct). Kept: 17, 26, 27, 31 Oct. Lot 65 and strike step 50 in every snapshot and expiry, as in
  the lot and step tables. The 17 Oct snapshot lists the 19 Oct weekly (Dussehra shift).
- **Calendars.** Oct-Nov holidays present (20 Oct, 10 Nov, 24 Nov; NSE/FAOP/71777). Muhurat 2026 added to
  `MUHURAT_DATES` after the user approved: Sun 8 Nov 2026, normal market 14:20-15:30, NSE circular 149/2026 of 19 Oct
  2026 (CMTR76941; F&O FAOP76940), read through summaries of the circular (the NSE PDF could not be downloaded here).
- **Vacation backtest ("backtest (vacation)", not live paper).** The four slots' settings (5m, 1 lot, live timing,
  real premiums, slippage 0.2), one run per day as the end-of-day check (`backtest_report`), forward period only
  (13 Oct warms on about 50 bars of 1 Oct, indicators only). Every premium leg real. Saved as
  `data/validation/backtest_vacation_2026-10-13_2026-10-30.json`. Check of the method on the live days: slot 1
  backtest 9,428.94 / 8,558.16 / 8,035.80 vs paper 9,516.62 / 8,577.67 / 7,983.85.

| slot | strategy | source | days | trades | win % | net ₹ | max DD ₹ | exits |
|---|---|---|---:|---:|---:|---:|---:|---|
| 1 | Log XZ | live paper | 3 | 7 | 85.7 | +26,078.14 | −1,542.04 | reversal 4 / square-off 3 |
| 1 | Log XZ | backtest (vacation) | 13 | 47 | 21.3 | −24,807.12 | −39,537.23 | reversal 34 / square-off 13 |
| 2 | Price Channel 20 | live paper | 3 | 5 | 80.0 | +18,299.44 | −1,965.20 | reversal 2 / square-off 3 |
| 2 | Price Channel 20 | backtest (vacation) | 13 | 34 | 38.2 | −10,737.85 | −27,377.85 | reversal 21 / square-off 13 |
| 3 | Log XZ, 1:2 premium | live paper | 2 | 6 | 83.3 | +11,027.66 | −1,373.37 | target 4 / stop 1 / reversal 1 |
| 3 | Log XZ, 1:2 premium | backtest (vacation) | 13 | 47 | 23.4 | −22,210.14 | −29,050.72 | target 10 / stop 24 / reversal 8 / square-off 5 |
| 4 | Price Channel 20, 1:2 premium | live paper | 2 | 4 | 50.0 | +911.43 | −2,401.03 | target 1 / stop 2 / square-off 1 |
| 4 | Price Channel 20, 1:2 premium | backtest (vacation) | 13 | 34 | 41.2 | +6,224.62 | −8,202.21 | target 12 / stop 18 / square-off 4 |

Mixed sources, in date order (not a paper result): slot 1 +1,271.02 (DD −39,537.23), slot 2 +7,561.59 (−27,377.85),
slot 3 −11,182.48 (−29,050.72), slot 4 +7,136.05 (−8,575.96).

- **Health.** Backend 1423 passed, 1 skipped (2 new reconcile tests, 1 Muhurat); frontend 370 passed (paper slots, alerts and
  sounds, Trades view); typecheck clean; build OK. Upstox data token valid (334 days). Paper slots 1-4 stopped, ready.
  Snapshot 31 Oct present; launchd snapshot job loaded. Monday 2 Nov: weekly expiry 3 Nov listed (lot 65); start
  a fresh `npm run session` (it loads the reconcile fix).

## 2 Nov 2026: forward-test day 4 (four slots)

Fresh `npm run session` at 08:35 (the old backend, up since the 31 Oct catch-up, stopped at 08:34), so the reconcile
fix is loaded. All four slots warm 500 bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars;
every signal and trade `live`, every premium leg a real quote (0 modelled). Settings unchanged. End-of-day check:
every slot 3 live vs 3 backtest trades, 0 differences, 0 fill-driven, no warnings.

Trades (3 Nov expiry, DTE 1, 1 lot of 65). Signal is the bar's start; Log XZ fills at the next minute's market, Price
Channel at its stop trigger inside the bar. Nifty at entry/exit is the trade's recorded index level (Log XZ: the
signal bar's close; Price Channel: at the fill). Entry premium: paper's real quote / the backtest's (real bars,
delta-adjusted for the stop entries, slippage 0.2).

| slot | signal | trigger | fill | Nifty in | contract | entry real / bt | stop / target | exit | Nifty out | exit prem | reason | net ₹ | R |
|---|---|---:|---|---:|---|---:|---|---|---:|---:|---|---:|---:|
| 1 | 09:20 | 23253.05 | 09:26:00 | 23253.05 | 23250 CE | 102.45 / 102.40 | – | 12:51:00 | 23298.95 | 112.50 | reversal | +588.99 | – |
| 1 | 12:45 | 23298.95 | 12:51:00 | 23298.95 | 23300 PE | 88.75 / 88.25 | – | 14:26:00 | 23283.35 | 101.40 | reversal | +759.79 | – |
| 1 | 14:20 | 23283.35 | 14:26:00 | 23283.35 | 23300 CE | 62.55 / 62.80 | – | 15:15:00 | 23330.35 | 83.00 | square-off | +1,269.86 | – |
| 2 | 09:30 | 23292.60 | 09:38:40 | 23292.60 | 23300 CE | 90.50 / 90.45 | – | 11:51:18 | 23287.25 | 74.70 | reversal | −1,086.18 | – |
| 2 | 11:45 | 23287.25 | 11:51:18 | 23287.25 | 23300 PE | 101.75 / 101.03 | – | 14:36:00 | 23297.75 | 86.50 | reversal | −1,052.23 | – |
| 2 | 14:30 | 23296.65 | 14:36:00 | 23297.75 | 23300 CE | 70.55 / 71.55 | – | 15:15:00 | 23330.35 | 83.00 | square-off | +749.62 | – |
| 3 | 09:20 | 23253.05 | 09:26:00 | 23253.05 | 23250 CE | 102.45 / 102.40 | 81.96 / 143.43 | 09:51:31 | 23328.15 | 143.20 | target | +2,580.66 | +1.94 |
| 3 | 12:45 | 23298.95 | 12:51:00 | 23298.95 | 23300 PE | 88.75 / 88.25 | 71.00 / 124.25 | 13:05:05 | 23259.50 | 121.40 | target | +2,057.30 | +1.78 |
| 3 | 14:20 | 23283.35 | 14:26:00 | 23283.35 | 23300 CE | 62.55 / 62.80 | 50.04 / 87.57 | 14:44:12 | 23319.85 | 86.75 | target | +1,513.15 | +1.86 |
| 4 | 09:30 | 23292.60 | 09:38:40 | 23292.60 | 23300 CE | 90.50 / 90.45 | 72.40 / 126.70 | 11:51:18 | 23287.25 | 74.70 | reversal | −1,086.18 | −0.92 |
| 4 | 11:45 | 23287.25 | 11:51:18 | 23287.25 | 23300 PE | 101.75 / 101.03 | 81.40 / 142.45 | 12:03:29 | 23318.10 | 83.90 | stop | −1,220.91 | −0.92 |
| 4 | 14:30 | 23296.65 | 14:36:00 | 23297.75 | 23300 CE | 70.55 / 71.55 | 56.44 / 98.77 | 15:15:00 | 23330.35 | 83.00 | square-off | +749.62 | +0.82 |

| slot | strategy | trades | target / stop / reversal / square-off | net ₹ | live days to date net ₹ (8, 9, 12 Oct, 2 Nov) |
|---|---|---:|---|---:|---:|
| 1 | Log XZ | 3 | 0 / 0 / 2 / 1 | +2,618.64 | +28,696.78 (10 trades, 9 wins; 0 / 0 / 6 / 4) |
| 2 | Price Channel 20 | 3 | 0 / 0 / 2 / 1 | −1,388.79 | +16,910.65 (8, 5 wins; 0 / 0 / 4 / 4) |
| 3 | Log XZ, 1:2 premium | 3 | 3 / 0 / 0 / 0 | +6,151.11 | +17,178.77 (9, 8 wins; 7 / 1 / 1 / 0; from 9 Oct) |
| 4 | Price Channel 20, 1:2 premium | 3 | 0 / 1 / 1 / 1 | −1,557.47 | −646.04 (7, 3 wins; 1 / 3 / 1 / 2; from 9 Oct) |

The vacation backtest (13-30 Oct, 31 Oct entry) is not in these totals.

- Paper vs backtest net: slot 1 +2,618.64 vs +2,667.35, slot 2 −1,388.79 vs −1,495.88, slot 3 +6,151.11 vs +6,357.45,
  slot 4 −1,557.47 vs −1,799.49. Same contract, fill minute, exit minute and reason on every trade.
- Fill-driven levels (no exit changed, so none is in `fill_driven`): slot 3's levels sit 0.05-0.35 points from the
  backtest's (PE target 124.25 vs 123.55 from 88.75 vs 88.25); slot 4's 0.04-1.40 (PE stop 81.40 vs 80.82 from
  101.75 vs 101.03; CE target 98.77 vs 100.17 from 70.55 vs 71.55, the stop entry filled 1 point under the model).
- Premium exits in fast minutes: a traded price triggers, the sell is at the bid. Slot 3 13:05:05 PE target 124.25
  sold 121.40 (mid 121.55; 23300 PE 13:05 bar 116.3-126.0; backtest 123.35), so +1.78R vs +1.93R. Slot 4 12:03:29 PE
  stop 81.40 sold 83.90 (mid 83.975; 12:03 bar 92.85 / 94.0 / 78.3 / 93.0, a one-minute wick; backtest 80.62).
- Spreads 2 Nov, ATM, DTE 1: CE median 0.20 / p90 0.25, PE 0.25 / 0.30; one-side 1-lot fill 0.10 (CE) / 0.125 (PE),
  round trip ₹13.00 / ₹16.25. Since 6 Oct (6 days: DTE 0, 4, 3, 2, 1, 1): mean one-side 0.1208, round trip ₹15.71.
  Paper's own legs today: 0.108-0.125 points on average per slot.
- Reconcile: 2 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 168,155 vs
  179,530, and 13 expected: 3 OI and 15:30-15:39). 5-12 Oct all `final`; no "Invalid Instrument key" today (the fix
  is loaded; no expired contract needed it). Option capture 15:45: 3 Nov expiry, 16 strikes, 32 stored, 0 empty, 0
  failed.
- Health: feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0 errors; the one traceback is the
  16:14 Ctrl+C (`app.crash` logs the KeyboardInterrupt). Option backfills at 15:29 (54052, 54055, 54056, 54061) were
  contracts first subscribed as the ATM moved. The page polled paper status every minute 09:00-15:30 (no gap), so
  the alerts were running; whether the sounds played is browser-side and not logged. Snapshot: 2 Nov unchanged from
  1 Nov (the launchd run on 1 Nov timed out; the backend saved 1 Nov at 21:13); launchd job loaded.
  Backend 1423 passed, 1 skipped; frontend 370 passed.
- **Open: weekend sessions.** The backend left running from 31 Oct treated Sat 31 Oct and Sun 1 Nov as sessions
  (`market_info` reported open; recording 31 Oct started 12:39). 0 bars were persisted and no paper trade was made,
  but the logs hold 58,569 (31 Oct) and 12,929 (1 Nov) "backfill still missing" warnings, and `reconcile.json` keeps
  31 Oct `pending` for Nifty, VIX and 61471, retried at every start ("3 instrument-days, 0 ok" at 08:35 and 09:00).
  A slot 1 1 Nov file (0 bars, `replay`) was written to `paper/replay/` at the 08:34 stop.
- **Session gate (2 Nov, after the close, approved).** Tests first (`tests/test_live_session_gate.py`, 13). A session
  opens only on a day our calendar lists: a trading day of the NSE calendar or a listed special session (Muhurat;
  `app/live/session_days.py`). On any other day market_info "open" opens nothing (no session end, no backfill, no
  persist, no 15:45 reconcile, no recording); real trades dated that day inside 09:15-15:30 open it, and the engine
  and the recorder log "unlisted session detected on <day>" so the day can be added. Replays and catch-up keep the
  old rule (no calendar passed). "backfill still missing" is logged at most once a minute per instrument. The 31 Oct
  `pending` entry was removed from `data/live-state/reconcile.json` (backed up first); not final now: only 2 Nov
  (`intraday_reconciled`). Backend 1436 passed, 1 skipped; frontend 370 passed. No backend started.
- **Muhurat window (2 Nov, evening).** Tests first (`tests/test_live_muhurat_window.py`, 9). `SESSION_WINDOWS` in
  `app/data/sessions.py` holds a listed special session's own hours (8 Nov 2026: 14:20-15:30, NSE circular 149/2026);
  every other day is 09:15-15:30. The live engine (and paper catch-up, so a late Start rebuilds the same bars) builds
  each day's builders in that day's window: a cold start or reconnect on 8 Nov backfills from 14:20, a 14:10 pre-open
  trade is not a bar, the session ends 30 s after 15:30 and flat-fills to 15:29 (70 bars); no 09:15-14:19 gap. The
  reconcile takes the futures post-close (10 minutes) from the day's close and treats official minutes before the
  day's open as expected and not stored. Normal days unchanged. Backend 1445 passed, 1 skipped; frontend 370 passed.

## 3 Nov 2026: forward-test day 5 (four slots, weekly expiry)

Fresh `npm run session` at 08:38 (startup reconcile: 2 Nov `final`, 3 instrument-days ok). All four slots warm 500
bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars; every signal and trade `live`, every
premium leg a real quote (0 modelled). Settings unchanged. End-of-day check: slots 1 and 3 2 live vs 2 backtest
trades, slots 2 and 4 1 vs 1; 0 differences, 0 fill-driven, no warnings on every slot. Nifty opened 23582.25, was
23731.75 at the 15:15 square-off and closed 23810.85 (15:29).

Trades (3 Nov expiry, DTE 0, 1 lot of 65). Columns as on 2 Nov. Trigger and Nifty in: paper records the index at
the market fill (Log XZ: the 14:30 minute's close, 23683.35; the backtest records the fill minute's open, 23685.50).
The check does not compare this field. Entry and exit premium: paper real / backtest.

| slot | signal | trigger | fill | Nifty in | contract | entry real / bt | stop / target | exit | Nifty out | exit prem | reason | net ₹ | R |
|---|---|---:|---|---:|---|---:|---|---|---:|---:|---|---:|---:|
| 1 | 14:25 | 23683.35 | 14:31:00 | 23683.35 | 23700 PE | 43.65 / 43.70 | – | 14:46:00 | 23698.20 | 28.70 / 28.55 | reversal | −1,023.81 | – |
| 1 | 14:40 | 23698.20 | 14:46:00 | 23698.20 | 23700 CE | 31.15 / 31.35 | – | 15:15:00 | 23731.75 | 46.35 / 46.75 | square-off | +934.11 | – |
| 2 | 09:20 | 23610.75 | 09:26:03 | 23610.75 | 23600 CE | 67.00 / 67.04 | – | 15:15:00 | 23731.75 | 137.40 / 137.80 | square-off | +4,509.69 | – |
| 3 | 14:25 | 23683.35 | 14:31:00 | 23683.35 | 23700 PE | 43.65 / 43.70 | 34.92 / 61.11 | 14:34:36 | 23691.30 | 34.55 / 34.76 | stop | −644.29 | −1.14 |
| 3 | 14:40 | 23698.20 | 14:46:00 | 23698.20 | 23700 CE | 31.15 / 31.35 | 24.92 / 43.61 | 15:05:15 | 23691.40 | 25.10 / 24.88 | stop | −444.49 | −1.10 |
| 4 | 09:20 | 23610.75 | 09:26:03 | 23610.75 | 23600 CE | 67.00 / 67.04 | 53.60 / 93.80 | 10:34:52 | 23665.85 | 94.25 / 93.66 | target | +1,710.32 | +1.96 |

| slot | strategy | trades | target / stop / reversal / square-off | net ₹ | live days to date net ₹ (8, 9, 12 Oct, 2, 3 Nov) |
|---|---|---:|---|---:|---:|
| 1 | Log XZ | 2 | 0 / 0 / 1 / 1 | −89.70 | +28,607.08 (12 trades, 10 wins; 0 / 0 / 7 / 5) |
| 2 | Price Channel 20 | 1 | 0 / 0 / 0 / 1 | +4,509.69 | +21,420.34 (9, 6 wins; 0 / 0 / 4 / 5) |
| 3 | Log XZ, 1:2 premium | 2 | 0 / 2 / 0 / 0 | −1,088.78 | +16,089.99 (11, 8 wins; 7 / 3 / 1 / 0; from 9 Oct) |
| 4 | Price Channel 20, 1:2 premium | 1 | 1 / 0 / 0 / 0 | +1,710.32 | +1,064.28 (8, 4 wins; 2 / 3 / 1 / 2; from 9 Oct) |

The vacation backtest (13-30 Oct, 31 Oct entry) is not in these totals.

- Paper vs backtest net: slot 1 −89.70 vs −89.73, slot 2 +4,509.69 vs +4,532.76, slot 3 −1,088.78 vs −1,105.67,
  slot 4 +1,710.32 vs +1,669.17. Same contract, fill minute, exit minute and reason on every trade.
- Fill-driven levels (no exit changed, so none is in `fill_driven`): slot 3's premium levels sit 0.04-0.28 points from
  the backtest's (CE target 43.61 vs 43.89 from 31.15 vs 31.35); slot 4's 0.04-0.06.
- **Expiry afternoon** (from the stored 1m bars; time value = premium − intrinsic, Nifty at the fill minute). Five
  trades were held after 13:00: slot 2's CE, and slots 1 and 3, which both entered from 14:31.
  - Slot 2 23600 CE, 09:26-15:15: +70.40 = intrinsic +121.00 (10.75 → 131.75), time −50.60 (56.25 → 5.65). After
    13:00 (13:00 close 96.15, Nifty 23681.45, time 14.70): +41.25 = intrinsic +50.30, time −9.05.
  - Slot 1 23700 PE 14:31-14:46: −14.95 = intrinsic −14.45 (Nifty 23685.50 → 23699.95), time −0.50 (29.15 → 28.65).
  - Slot 1 23700 CE 14:46-15:15: +15.20 = intrinsic +31.75 (Nifty 23699.95 → 23731.75), time −16.55 (31.15 → 14.60).
    Time value took about half of the index move.
  - Slot 3 23700 PE 14:31-14:34:36 stop: −9.10 = intrinsic −5.80, time −3.30 (sold at the bid in a stop minute).
    Slot 3 23700 CE 14:46-15:05:15 stop: −6.05, out of the money throughout; at entry delta 0.485, the −8.55 index
    move accounts for about −4.15, and decay plus the bid for about −1.9.
  - The ATM time value was still 24-35 points from 14:00 to 15:00 (23700 CE and PE). Most of the late-afternoon fall
    came as a strike moved in the money, not from the clock alone. After the square-off Nifty rose another 79
    points by 15:29 (23600 CE 210.80, 23700 CE 110.85).
- Spreads 3 Nov, ATM, DTE 0: CE median 0.15 / p90 0.20, PE 0.15 / 0.20; one-side 1-lot fill 0.075 (both), round trip
  ₹9.75. All strikes: the median spread fell from 0.15 to 0.10 from 13:00. Since 6 Oct (7 days: DTE 0, 4, 3, 2, 1, 1,
  0): mean one-side 0.1143, round trip ₹14.86. Paper's own legs today: 0.056-0.15 points on average per slot.
- Reconcile: 3 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 bar again: open
  23570.00 vs 23524.70, low 23533.00 vs 23522.00, volume 233,415 vs 233,480; 13 expected: 3 OI and 15:30-15:39).
  2 Nov `final` at the 08:38 start (61471 0 differences, 10 expected). Option capture 15:45: 3 Nov expiry, 17
  strikes, 34 stored, 0 empty, 0 failed.
- Health: one backend 08:38-17:57, feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0 errors,
  no backfills (no gaps); the one traceback is the 17:57 Ctrl+C (KeyboardInterrupt). Session gate: 3 Nov is a
  listed trading day; recording started at 09:00; no "unlisted session" line. Snapshot 3 Nov saved at 08:32 (13
  kept); launchd job loaded. Backend 1445 passed, 1 skipped; frontend 370 passed.
- Next: the nearest weekly in the 3 Nov snapshot is Mon 9 Nov (Tue 10 Nov is a holiday), lot 65. Sun 8 Nov is the
  Muhurat session, 14:20-15:30.

## 4 Nov 2026: forward-test day 6 (four slots)

Fresh `npm run session` at 08:34 (startup reconcile: 3 Nov `final`, 3 instrument-days ok). All four slots warm 500
bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars; every signal and trade `live`, every
premium leg a real quote (0 modelled). Settings unchanged. End-of-day check: slots 1 and 3 4 live vs 4 backtest
trades, slots 2 and 4 3 vs 3; slots 1-3 0 differences, slot 4 1 difference (exit time, below); 0 fill-driven, no
warnings on every slot. Nifty opened 23742.25 (day range 23696.15-23960.60), was 23912.70 at the 15:15 square-off
and closed 23960.60 (15:29).

Trades (9 Nov expiry, DTE 3, 1 lot of 65). Columns as on 2 Nov. Trigger: Log XZ paper records the signal bar's
close, the backtest the fill minute's open (23836.25 vs 23837.15 etc.); slots 2/4 09:21 the open gapped through the
channel stop, so paper records the stop (23882.40) and the backtest the open (23886.55). The check does not compare
this field. Entry and exit premium: paper real / backtest.

| slot | signal | trigger | fill | Nifty in | contract | entry real / bt | stop / target | exit | Nifty out | exit prem | reason | net ₹ | R |
|---|---|---:|---|---:|---|---:|---|---|---:|---:|---|---:|---:|
| 1 | 10:35 | 23836.25 | 10:41:00 | 23836.25 | 23850 PE | 205.00 / 204.40 | – | 10:46:00 | 23834.55 | 201.85 / 201.75 | reversal | −283.13 | – |
| 1 | 10:40 | 23834.55 | 10:46:00 | 23834.55 | 23850 CE | 167.30 / 166.95 | – | 11:11:00 | 23810.05 | 156.40 / 156.65 | reversal | −780.11 | – |
| 1 | 11:05 | 23810.05 | 11:11:00 | 23810.05 | 23800 PE | 183.55 / 182.10 | – | 12:46:00 | 23825.15 | 165.40 / 165.20 | reversal | −1,252.97 | – |
| 1 | 12:40 | 23825.15 | 12:46:00 | 23825.15 | 23850 CE | 160.20 / 159.90 | – | 15:15:00 | 23912.70 | 203.95 / 204.25 | square-off | +2,766.40 | – |
| 2 | 09:15 | 23882.40 | 09:21:00 | 23886.85 | 23900 CE | 176.55 / 175.65 | – | 11:01:00 | 23807.95 | 132.90 / 131.50 | reversal | −2,906.20 | – |
| 2 | 10:55 | 23808.95 | 11:01:00 | 23807.95 | 23800 PE | 194.35 / 195.25 | – | 13:06:00 | 23838.10 | 159.55 / 159.10 | reversal | −2,334.80 | – |
| 2 | 13:00 | 23837.15 | 13:06:00 | 23838.10 | 23850 CE | 162.25 / 162.50 | – | 15:15:00 | 23912.70 | 203.95 / 204.25 | square-off | +2,633.08 | – |
| 3 | 10:35 | 23836.25 | 10:41:00 | 23836.25 | 23850 PE | 205.00 / 204.40 | 164.00 / 287.00 | 10:46:00 | 23834.55 | 201.85 / 201.75 | reversal | −283.13 | −0.11 |
| 3 | 10:40 | 23834.55 | 10:46:00 | 23834.55 | 23850 CE | 167.30 / 166.95 | 133.84 / 234.22 | 11:11:00 | 23810.05 | 156.40 / 156.65 | reversal | −780.11 | −0.36 |
| 3 | 11:05 | 23810.05 | 11:11:00 | 23810.05 | 23800 PE | 183.55 / 182.10 | 146.84 / 256.97 | 12:46:00 | 23825.15 | 165.40 / 165.20 | reversal | −1,252.97 | −0.53 |
| 3 | 12:40 | 23825.15 | 12:46:00 | 23825.15 | 23850 CE | 160.20 / 159.90 | 128.16 / 224.28 | 15:15:00 | 23912.70 | 203.95 / 204.25 | square-off | +2,766.40 | +1.33 |
| 4 | 09:15 | 23882.40 | 09:21:00 | 23886.85 | 23900 CE | 176.55 / 175.65 | 141.24 / 247.17 | 10:25:23 | 23835.45 | 143.05 / 140.32 | stop | −2,247.71 | −0.98 |
| 4 | 10:55 | 23808.95 | 11:01:00 | 23807.95 | 23800 PE | 194.35 / 195.25 | 155.48 / 272.09 | 13:06:00 | 23838.10 | 159.55 / 159.10 | reversal | −2,334.80 | −0.92 |
| 4 | 13:00 | 23837.15 | 13:06:00 | 23838.10 | 23850 CE | 162.25 / 162.50 | 129.80 / 227.15 | 15:15:00 | 23912.70 | 203.95 / 204.25 | square-off | +2,633.08 | +1.25 |

| slot | strategy | trades | target / stop / reversal / square-off | net ₹ | live days to date net ₹ (8, 9, 12 Oct, 2, 3, 4 Nov) |
|---|---|---:|---|---:|---:|
| 1 | Log XZ | 4 | 0 / 0 / 3 / 1 | +450.19 | +29,057.27 (16 trades, 11 wins; 0 / 0 / 10 / 6) |
| 2 | Price Channel 20 | 3 | 0 / 0 / 2 / 1 | −2,607.92 | +18,812.42 (12, 7 wins; 0 / 0 / 6 / 6) |
| 3 | Log XZ, 1:2 premium | 4 | 0 / 0 / 3 / 1 | +450.19 | +16,540.18 (15, 9 wins; 7 / 3 / 4 / 1; from 9 Oct) |
| 4 | Price Channel 20, 1:2 premium | 3 | 0 / 1 / 1 / 1 | −1,949.43 | −885.15 (11, 5 wins; 2 / 4 / 2 / 3; from 9 Oct) |

The vacation backtest (13-30 Oct, 31 Oct entry) is not in these totals.

- Paper vs backtest net: slot 1 +450.19 vs +641.97, slot 2 −2,607.92 vs −2,724.72, slot 3 +450.19 vs +641.97,
  slot 4 −1,949.43 vs −2,152.51. Slot 3 equals slot 1: no premium level was reached before a reversal or the
  square-off. Same contract, fill minute and reason on every trade; exit minute the same except slot 4's first trade.
- **Slot 4 difference (exit time, 23900 CE stop): paper 10:25:23, backtest 10:23.** Not fill-driven: the 10:23 bar
  (I1, the stored bar) has low 140.25, under both stops (paper 141.24 from 176.55, backtest 140.52 from 175.65), so
  the backtest exits at 10:23 and paper should have too. Paper triggers on traded prices it receives: the lowest LTP
  in its 10:23 ticks was 141.80 (88 ticks; `minutes.jsonl` tick low 141.80 vs I1 low 140.25), and 10:24's 143.65. The
  first tick at or under 141.24 came at 10:25:23 (10:25 tick low 138.30); sold at the bid 143.05 (mid 143.175). The
  feed's LTP snapshots missed the 10:23 low trade. First difference of this kind; paper's exit was 2.73 points
  better than the backtest's 140.32, net +118.59. No code change; the check flags it as a difference, correctly.
- Fill-driven levels (no other exit changed, so none is in `fill_driven`): slot 3's premium levels sit 0.28-1.16
  points from the backtest's (PE 23800 stop 146.84 vs 145.68 from 183.55 vs 182.10); slot 4's 0.72-1.26 (CE 23900
  target 247.17 vs 245.91 from 176.55 vs 175.65, the gapped stop entry 0.90 over the model).
- Spreads 4 Nov, ATM, DTE 3: CE median 0.40 / p90 0.45, PE 0.40 / 0.50; one-side 1-lot fill 0.20 (both), round trip
  ₹26.00. The widest ATM day since 6 Oct (previous high 0.30, 8 Oct, also DTE 3-4); the all-strike median eased from
  0.40 to 0.35 from 12:45 and 0.30 at 15:00. Since 6 Oct (8 days: DTE 0, 4, 3, 2, 1, 1, 0, 3): mean one-side 0.125,
  round trip ₹16.25. Paper's own legs today: 0.18-0.22 points on average per slot.
- Reconcile: 4 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 95,225 vs
  114,400; 14 expected: 4 OI and 15:30-15:39). 3 Nov `final` at the 08:34 start (61471 0 differences, 10 expected).
  Option capture 15:45: 9 Nov expiry, 16 strikes, 32 stored, 0 empty, 0 failed.
- Health: one backend 08:34-16:34, feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0 errors,
  no backfills (no gaps); the one traceback is the 16:34 Ctrl+C (CancelledError → KeyboardInterrupt). Session gate:
  4 Nov is a listed trading day; recording started at 09:00; no "unlisted session" line. Snapshot 4 Nov saved at
  08:30 (14 kept); launchd job loaded. Backend 1445 passed, 1 skipped; frontend 370 passed.
- Next: Thu 5 and Fri 6 Nov, then Sun 8 Nov Muhurat (14:20-15:30) and Mon 9 Nov expiry, lot 65.

## 4 Nov 2026 (after the close): shadow exits and exchange-only crossings

From the slot 4 difference above. Code on `35601aa`; written test-first, the case is that trade (tests
`test_paper_shadow.py`, `test_paper_exchange_only.py`, `test_paper_shadow_backfill.py`).

- **Shadow exit** (`app/paper/shadow.py`). Paper still exits on the traded prices it receives. Each exchange-final
  (I1) option minute now also reaches paper (live service, desk, catch-up); for the held contract under a premium
  rule, a minute held from start to end whose bar crossed the stop or target while paper's ticks of that minute did
  not reach it records, beside the trade, what a resting order would have done: exit in that minute, a stop at the
  level (at the bar's low when the bar opened through it), a target at the level, with that exit leg's charges and
  its own net. First such minute only; a bar that arrives after paper's exit goes to the closed trade. Index (ATR)
  levels are not shadowed.
- Trade rows carry `shadow` and `shadow_net` (paper's net when there is no shadow); the day summary and the week
  carry `shadow_net` and `shadow_diff`. Panel: a "Shadow net" column in Trades with the filtered totals' shadow net,
  difference and shadow count; the slot's Day and Week lines show both.
- **End-of-day check:** an exit-time-only difference where the backtest exits in paper's shadow minute for the same
  reason is an "exchange-only crossing", listed in `exchange_only` with the shadow and the bar, apart from
  `differences` and `fill_driven`.
- Verified offline on today's recording (fresh sessions, no backend, no feed): slots 3 and 4 trade exactly as saved;
  slot 4's 23900 CE gets the 10:23 shadow (tick low 141.80, I1 low 140.25, stop 141.24, net −2,365.14 vs paper
  −2,247.71; the backtest −2,366.30). Backend 1468 passed, 1 skipped; frontend 370 passed; typecheck and build clean.
- Saved day files from 8 Oct: `scripts.paper_shadow_backfill` (minute logs, "close" phase) then
  `scripts.paper_recheck_eod`. Two shadows over all live days:
  - slot 4, 4 Nov, 23900 CE 10:23 stop 141.24: −117.43; the check moved it from `differences` to `exchange_only`.
  - slot 3, 2 Nov, 23300 CE 14:38 target 87.57 (I1 high 87.70, ticks to 87.40; paper sold 86.75 at 14:44:12):
    +53.20. No check entry: the backtest's target (87.92, from 62.80) was not crossed at 14:38, so both exited 14:44.
- Running difference, shadow net minus paper net, live days (8, 9, 12 Oct, 2, 3, 4 Nov): slot 1 0.00, slot 2 0.00,
  slot 3 +53.20 (1 shadow), slot 4 −117.43 (1); all slots −64.23. Slots 1 and 2 have no premium rule.
- **Revised (4 Nov, `961b77b`):** a gapped stop's shadow exits at the bar's open, as the backtest engine's gap fill
  (`first_hit`), no longer at the bar's low; a target stays at the level. `scripts.paper_shadow_backfill
  --recompute` works every saved shadow out again. Rerun from 8 Oct: the same two shadows, neither a gapped stop
  (slot 4's 10:23 bar opened at 161.00 over the 141.24 stop; slot 3's is a target), so the running differences are
  unchanged: slot 1 0.00, slot 2 0.00, slot 3 +53.20, slot 4 −117.43, all −64.23. Checks unchanged (slot 4 4 Nov
  `exchange_only` 1). Backend 1469 passed, 1 skipped; frontend 370 passed.
- ATR (index-level) shadows: not needed now (no slot runs an ATR rule); the shadow reads premium levels only. If an
  ATR slot is added, an index I1 minute crossing a level no index tick reached would need its own shadow, priced
  from the option's minute bar.

## 5 Nov 2026: forward-test day 7 (four slots)

Fresh `npm run session` at 08:32 (startup reconcile: 4 Nov `final`, 3 instrument-days ok). All four slots warm 500
bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars; every signal and trade `live`, every
premium leg a real quote (0 modelled). Settings unchanged. First day with shadow exits recorded live: none today.
End-of-day check: slots 1 and 3 0 live vs 0 backtest trades (Log XZ gave no signal), slots 2 and 4 1 vs 1; every
slot 0 differences, 0 fill-driven, 0 exchange-only, no warnings. Nifty opened 24378.05 (day range
24296.30-24579.90), was 24542.45 at the 15:15 square-off and closed 24536.60 (15:29).

Trades (9 Nov expiry, DTE 2, 1 lot of 65; paper / backtest):
- Slot 2 (Price Channel 20): 09:35 bar, buy stop 24392.00, filled 09:45:07 at Nifty 24392.00, 24400 CE 140.80 /
  140.98; square-off 15:15 at Nifty 24542.45, 236.90 / 237.90; net +6,165.61 / +6,218.60.
- Slot 4 (Price Channel 20, 1:2 premium): the same entry; stop 112.64 / 112.79, target 197.12 / 197.38; target
  13:33:13 at Nifty 24501.25 (first tick at or over 197.12, sold at the bid 196.70) / 13:33:00 at 197.18; net
  +3,557.63 / +3,576.89, R +1.94 / +1.95. No shadow (the exit minute was not held to its end). The levels sit
  0.15-0.26 from the backtest's (entry 0.18 under the model); same exit minute, so nothing in `fill_driven`.
- Running (live days 8, 9, 12 Oct, 2-5 Nov; target/stop/reversal/square-off): slot 1 +29,057.27 (16 trades, 11
  wins; 0/0/10/6), slot 2 +24,978.03 (13, 8; 0/0/6/7), slot 3 +16,540.18 (15, 9; 7/3/4/1), slot 4 +2,672.48 (12,
  6; 3/4/2/3). Shadow difference unchanged: slot 3 +53.20, slot 4 −117.43, all −64.23 (2 shadows).
- Spreads 5 Nov, ATM, DTE 2: CE median 0.35 / p90 0.40, PE 0.30 / 0.40; one-side 1-lot fill 0.175 (CE) / 0.15 (PE),
  round trip ₹22.75 / ₹19.50. All-strike median 0.30-0.35 all day. Since 6 Oct (9 days: DTE 0, 4, 3, 2, 1, 1, 0,
  3, 2): mean one-side 0.129, round trip ₹16.79. Paper's own legs today: 0.20 (slot 4) and 0.225 (slot 2) points
  on average.
- Reconcile: 5 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 313,170 vs
  366,210; 17 expected: 7 OI and 15:30-15:39). 4 Nov `final` at the 08:32 start (61471 0 differences, 10 expected).
  Option capture 15:45: 9 Nov expiry, 17 strikes, 34 stored, 0 empty, 0 failed.
- Health: one backend 08:32-17:01, feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0 errors,
  no traceback. The strike window grew with the rally (new pairs at 09:51, 13:17, 13:37, 13:48); the 13:48 pair
  (24700 CE/PE) took its 09:15-13:47 minutes from the intraday history (272/273 bars). No index or future gap.
  Session gate: listed trading day, recording from 09:00. Snapshot 08:32 (15 kept), launchd job loaded.

## 6 Nov 2026: 5 EMA strategy (Power of Stocks)

Added `five_ema` (`backend/app/strategies/five_ema.py`) to the backtest catalog and panel ("5 EMA (Power of
Stocks)"). It follows the rules of youtube.com/watch?v=fBTMspiqjS4. A sell alert candle closes with its whole
range above EMA(5) (low > EMA). A stop-entry SELL waits at its low, with the stop at its high and the target `rr`
times the risk away (default 1:3). Buys are the mirror image (whole candle below the EMA, BUY stop at its high).
A newer alert candle replaces the waiting order; otherwise the order lives for `entry_bars` candles (default 1).
At most `max_trades_per_day` entries (default 4), entries only inside 09:15-14:50, square-off as configured.
The faithful runs are `direction=short_only` on 5m and `direction=long_only` on 15m; `both` is a one-chart variant.
The video's gap / range-shift position sizing is discretionary and is not implemented.
Tests: `tests/test_bt_five_ema.py` (10, by hand). Not yet run on stored Nifty 50 candles.
Committed in `002a049` together with the 6 Nov forward-test entry (it was staged when that commit was made); the
commit message names only the forward-test entry. Left as is, no revert.

## 6 Nov 2026: forward-test day 8 (four slots)

Fresh `npm run session` at 08:31 (startup reconcile: 5 Nov `final`, 3 instrument-days ok). All four slots warm 500
bars, 75 closed bars each, no incomplete, late-after-gap or given-up bars; every signal and trade `live`, every
premium leg a real quote (0 modelled). Settings unchanged. No shadow exits. End-of-day check: slots 1 and 3 2 live vs
2 backtest trades, slots 2 and 4 1 vs 1; every slot 0 differences, 0 fill-driven, 0 exchange-only, no warnings. Nifty
opened 24538.20, low 24388.05 (09:16), was 24941.10 at the 15:15 square-off and closed at the day high 25030.35 (15:29,
+91 in the last minute; the official bars agree). Day range 642 points, the widest of the forward test.

Trades (9 Nov expiry, DTE 1, 1 lot of 65; paper / backtest):
- Slot 1 (Log XZ): 09:25 bar sell, filled 09:31:00 at Nifty 24521.45, 24500 PE 181.70 / 181.20; reversal 09:46:00 at
  Nifty 24591.20, 142.45 / 142.45; net −2,621.55 / −2,589.02. 09:40 bar buy, filled 09:46:00 at Nifty 24591.20,
  24600 CE 148.45 / 148.80; square-off 15:15 at Nifty 24941.10, 435.45 / 436.70; net +18,549.09 / +18,607.42.
- Slot 2 (Price Channel 20): 09:30 bar, buy stop 24576.15, filled 09:36:29 at Nifty 24576.15, 24600 CE 142.30 /
  141.88; square-off 15:15 at Nifty 24941.10, 435.45 / 436.70; net +18,949.02 / +19,057.20. The square-off sold 0.625
  under the mid (the CE was 340 points in the money).
- Slot 3 (Log XZ, 1:2 premium): the PE, stop 145.36 / 144.96, target 254.38 / 253.68; stop 09:45:35 at Nifty
  24582.55, 145.15 / 144.76 (09:45); net −2,446.38 / −2,439.15, R −1.04 / −1.04. The CE, stop 118.76 / 119.04, target
  207.83 / 208.32; target 10:29:14 at Nifty 24684.70, 207.20 / 208.12 (10:29); net +3,741.34 / +3,778.26, R +1.94 /
  +1.95. The square-off-held CE in slot 1 went on to +18,549.09.
- Slot 4 (Price Channel 20, 1:2 premium): slot 2's entry; stop 113.84 / 113.51, target 199.22 / 198.64; target
  10:29:05 at Nifty 24672.30, 198.50 / 198.44 (10:29); net +3,576.87 / +3,600.06, R +1.93 / +1.95.
- Today: slot 1 +15,927.54 (2 trades, 1 win; reversal 1, square-off 1), slot 2 +18,949.02 (1, 1; square-off), slot 3
  +1,294.96 (2, 1; stop 1, target 1), slot 4 +3,576.87 (1, 1; target).
- Running (live days 8, 9, 12 Oct, 2-6 Nov; target/stop/reversal/square-off): slot 1 +44,984.81 (18 trades, 12
  wins; 0/0/11/7), slot 2 +43,927.05 (14, 9; 0/0/6/8), slot 3 +17,835.14 (17, 10; 8/4/4/1), slot 4 +6,249.35 (13, 7;
  4/4/2/3). Shadow difference unchanged: slot 3 +53.20, slot 4 −117.43, all −64.23 (2 shadows). The vacation
  backtest (13-30 Oct, 31 Oct entry) is not in these totals.
- Spreads 6 Nov, ATM, DTE 1: CE median 0.35 / p90 0.45, PE 0.35 / 0.45; one-side 1-lot fill 0.175 (both), round trip
  ₹22.75. Since 6 Oct (10 days: DTE 0, 4, 3, 2, 1, 1, 0, 3, 2, 1): mean one-side 0.134, round trip ₹17.39. Paper's own
  legs today: 0.28 (slot 1), 0.39 (slot 2), 0.19 (slot 3), 0.20 (slot 4) points on average.
- Reconcile: 6 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 339,365 vs
  359,775; 14 expected: 4 OI and 15:30-15:39). 5 Nov `final` at the 08:31 start (61471 0 differences, 10 expected).
  Option capture 15:45: 9 Nov expiry, 24 strikes, 48 stored, 0 empty, 0 failed.
- Health: one backend 08:31-16:11 (stopped with Ctrl+C; the `app.crash` KeyboardInterrupt line after "Application
  shutdown complete", as on 2-4 Nov), feed live 08:55-15:40 (and 15:50-16:00) with no reconnect; 0 warnings, 0
  errors. One new pair took its morning minutes from the intraday history at 13:44 (40020/40021, 269 bars). No index
  or future gap. Session gate: listed trading day, recording from 09:00. Snapshot 08:30 (16 kept), launchd job loaded.
- **Open: the option key cap (not changed).** Spread snapshots per 15 minutes fell from about 8,700 to 7,208 (14:30),
  5,975, 4,628 and 3,355 (15:15, two strikes, 24850 and 24900). No contract above 24900 was quoted before 15:30, when
  24950-25150 arrived. Cause: `subscription_keys` puts the paper keys first under `OPTION_CAP = 20`, and each slot's
  `prepare()` adds the ATM call and put on every new ATM without removing any. With the rally, paper's set alone
  reached about 20 keys by 13:55, so the recorder's newest strikes were left out (at 15:30 the slots stopped, their
  keys went, and the recorder's set came in). The same cap could also leave out paper's own newest ATM contracts (keys
  sort by number), so a late signal would have filled from the model. No signal came after 09:46, so no trade was
  affected. Today's ATM figures rest on fewer seconds (20,663 per kind against about 22,000).

## 6 Nov 2026: option key priority and cap 40

From the open item in the 6 Nov forward-test entry. Written test-first (`tests/test_paper_option_keys.py`,
`tests/test_option_key_priority.py`, the desk and S4 cap tests).
- A paper session now asks for its held contracts (`held_keys`: the open position, and the last closed trade's
  contract until an index minute after its exit minute, so its exchange-final minutes still reach the shadow check)
  and its current ATM call and put (`atm_keys`; `prepare` replaces the pair, it no longer adds to it). `wanted` is
  their union. The desk and runners pass both tiers on.
- `subscription_keys` orders the option list held, then ATM, then the recorder's ATM ±2 (`order_option_keys`).
  `OPTION_CAP` 20 → 40, still one connection (Upstox v3 market data feed docs: full mode 1500 keys combined per
  user, 2 connections; our connection's `MAX_KEYS` is 100; chart keys stay capped at 12).
- A key the cap refuses is logged as a warning (`option cap refused N option keys: ...`), once per refused set.
- Replay of the 6 Nov recording (164,104 frames, no server; the real `SpreadSession` and key composition, the
  slots' actual positions, the ATM pair from the real chooser at each Nifty minute close): new rule 0 frames with
  a refused key all session, largest option list 14 keys. Control, the old rule (growing paper set first, cap 20):
  refusals from 14:01 and on almost every frame from 14:30 (paper's set 24 keys), matching the subscribe frames
  the backend sent (none between 13:44 and 15:30, then unsubscribe 20 / subscribe 10 when the slots stopped).
- Suite: backend 1487 passed, 1 skipped; frontend 370 passed; typecheck clean.

## 6 Nov 2026: 5 EMA baselines and context tags

Suite before any change: backend 1487 passed, 1 skipped; frontend 370 passed; typecheck clean. The five_ema commit
broke nothing, so nothing was fixed.

### Baselines (research period only)

NIFTY50, index mode, sessions `normal`, 2022-01-03 (first stored bar) to 2026-06-30; the holdout (2026-07-01 to
2026-10-01) is not touched. Only `direction`, `rr` and ORB's `range_minutes` are set; everything else is the
default (entry_bars 1, max 4 trades a day, entries 09:15-14:50, square-off 15:15, live timing). **Index mode has no
costs and no slippage** (`cost_model zero`); net is in ₹ at the Nifty lot of the day (50, 25 from 26 Apr 2024, 75
from 20 Nov 2024, 65 from 29 Oct 2025), so ₹ and points can differ in sign. R = net / (|entry − bracket stop| ×
units); one 5m trade filled at its own stop level (risk 0) has no R. Drawdown is on closed-trade equity.

| Run | Trades | Win | Avg R | PF | Net ₹ | Points | Max DD ₹ | Losing streak |
|---|---|---|---|---|---|---|---|---|
| a) five_ema short_only 5m, rr 3 | 3,562 | 26.9% | +0.011 | 1.05 | +1,13,806.00 | +1,573.80 | 89,115.00 | 19 |
| a) rr 2 | 3,731 | 33.7% | −0.020 | 1.01 | +28,973.25 | −435.55 | 1,18,848.75 | 17 |
| a) rr 4 | 3,454 | 23.1% | +0.021 | 1.06 | +1,62,880.50 | +2,936.65 | 90,423.00 | 27 |
| b) five_ema long_only 15m, rr 3 | 1,384 | 31.8% | −0.014 | 0.99 | −10,650.00 | −274.25 | 1,55,300.00 | 12 |
| b) rr 2 | 1,414 | 35.6% | −0.040 | 0.93 | −1,11,987.00 | −1,830.65 | 2,08,231.00 | 10 |
| b) rr 4 | 1,370 | 29.9% | −0.009 | 1.00 | −2,330.75 | −125.65 | 1,71,586.50 | 14 |
| c) opening_range_breakout 15 min, 5m | 1,100 | 41.9% | +0.071 | 1.10 | +2,33,264.00 | +4,739.40 | 91,695.00 | 12 |

By year (trades / win / avg R / PF / net ₹):

| Year | a) short 5m rr 3 | b) long 15m rr 3 | c) ORB 5m |
|---|---|---|---|
| 2022 | 842 / 26.6% / −0.022 / 1.07 / +34,150.00 | 314 / 34.4% / +0.073 / 1.15 / +51,520.00 | 247 / 45.8% / +0.205 / 1.31 / +1,32,197.50 |
| 2023 | 799 / 25.0% / −0.060 / 0.97 / −10,452.50 | 307 / 36.2% / +0.071 / 1.16 / +36,387.50 | 245 / 36.7% / −0.058 / 0.85 / −56,145.00 |
| 2024 | 772 / 25.9% / −0.005 / 0.95 / −21,211.25 | 266 / 28.6% / −0.108 / 0.91 / −23,683.75 | 244 / 38.9% / +0.072 / 1.24 / +78,067.50 |
| 2025 | 774 / 29.6% / +0.107 / 1.13 / +1,00,702.00 | 328 / 29.6% / −0.074 / 0.90 / −56,625.00 | 245 / 44.9% / +0.072 / 1.10 / +75,643.75 |
| 2026 (to 30 Jun) | 375 / 28.0% / +0.075 / 1.03 / +10,617.75 | 169 / 28.4% / −0.067 / 0.94 / −18,248.75 | 119 / 44.5% / +0.054 / 1.01 / +3,500.25 |

Avg R by year for every run (2022 / 2023 / 2024 / 2025 / 2026): a) rr 2 −0.049 / −0.100 / −0.040 / +0.070 / +0.070;
rr 3 −0.022 / −0.060 / −0.005 / +0.107 / +0.075; rr 4 −0.000 / −0.040 / +0.031 / +0.058 / +0.105. b) rr 2
+0.009 / +0.096 / −0.107 / −0.108 / −0.138; rr 3 +0.073 / +0.071 / −0.108 / −0.074 / −0.067; rr 4 +0.071 / +0.056 /
−0.088 / −0.100 / +0.019. Longest losing streak by year is in the run output only.

With costs (options mode, ATM, delta-adjusted fill, 0.5 slippage, the shipped model; rr 3 runs only): a) 3,562
trades, net −5,14,719.68 (gross −3,11,041.29, charges 2,03,678.39), max DD 5,20,448.89; b) 1,384, −2,88,749.97
(gross −2,08,179.53, charges 80,570.44); c) 1,100, −2,56,496.19 (gross −1,92,541.87, charges 63,954.32). About 37-42%
of trades priced from real option candles, the rest modelled. Read plainly: none of the three is positive after
option costs. The 5m short is about +0.44 index points a trade before costs; one option round trip costs more.

### Context tags (test-first: `tests/test_bt_five_ema_tags.py`, 17 tests, by hand)

`five_ema` now tags each entry after a "|" in its tag (`5ema_short|gap_zone,range_shift`); untagged trades keep
`5ema_short` / `5ema_long`. Trades are unchanged: the tagged reruns give the same trades and net as the baselines,
and a test checks the same fills with the tags made unreachable (gap_buffer 0, swing_bars 50). New parameters: `gap_buffer` (30 points) and `swing_bars`
(5).
- `gap_zone`: entry within `gap_buffer` of an edge of an unfilled daily gap (gap up: day low > previous day high;
  gap down the mirror). Today's gap uses today's closed bars so far; earlier gaps stay open, partly filled, until
  a bar reaches the far edge.
- `range_shift`: the first signal of a side after a structure break turns the bias that way. Pivots are strict
  over `swing_bars` bars each side, known once those bars close; a close beyond the latest swing high/low sets the
  bias. An alert candle that replaces the waiting order keeps the tag; a lapsed order uses it up.
- `against_structure`: a sell while the bias is up, a buy while it is down.
- `app/backtest/breakdowns.py` `tag_breakdown`: trades, wins, win rate, avg R, PF, net per tag, untagged first
  (a trade with two tags counts in both). The run view carries it as `breakdowns.tags` (index mode: index net and
  R; options mode: option net, no R); the panel shows an "Entry tags" table when a run has tags.
- No look-ahead: a tag test on gapped random data (replace every bar from T, events before T unchanged; it checks
  that gap and swing tags really occur), and `five_ema` short_only with tags added to `test_bt_lookahead.py`. Note:
  long_only and both fail that file's 1a check only because a fill in the minute that starts at T places its
  `:stop`/`:target` orders stamped at T; the shared filter counts them as decisions at T. Checked: with
  reduce-only orders left out the events agree. The shared filter is left as is.

### Per-tag results (same runs as a) and b), rr 3)

t is the difference in avg R from untagged over its standard error (rough; the groups overlap and are not
independent trades).

| Run / group | Trades | Win | Avg R (sd) | PF | Net ₹ | vs untagged |
|---|---|---|---|---|---|---|
| a) untagged | 631 | 29.5% | +0.161 (1.87) | 1.17 | +68,599.25 | — |
| a) gap_zone | 396 | 26.8% | −0.073 (1.59) | 1.01 | +3,301.75 | −0.234 (t −2.1) |
| a) range_shift | 518 | 25.3% | −0.043 (1.74) | 1.03 | +10,964.75 | −0.204 (t −1.9) |
| a) against_structure | 2,376 | 26.5% | −0.018 (1.71) | 1.01 | +19,564.00 | −0.179 (t −2.2) |
| b) untagged | 216 | 30.1% | −0.108 (1.38) | 0.95 | −12,357.00 | — |
| b) gap_zone | 138 | 35.5% | +0.114 (1.58) | 0.94 | −13,105.50 | +0.222 (t +1.4) |
| b) range_shift | 194 | 32.0% | −0.071 (1.44) | 0.90 | −22,670.50 | +0.037 (t +0.3) |
| b) against_structure | 962 | 31.8% | +0.005 (1.55) | 1.01 | +16,258.50 | +0.113 (t +1.1) |

Avg R by year, a) gap_zone −0.15 / −0.06 / +0.04 / −0.34 / +0.16, range_shift −0.02 / −0.12 / −0.06 / −0.00 / +0.02;
b) gap_zone −0.01 / +0.21 / +0.72 / +0.21 / −0.18 (47 / 25 / 17 / 18 / 31 trades), range_shift −0.27 / +0.27 / −0.29
/ −0.09 / −0.02.

**Answer: no.** Neither `gap_zone` nor `range_shift` has a clearly better average R than untagged trades.
- 5m sells: both are worse than untagged (−0.07 and −0.04 against +0.16).
- 15m buys: `range_shift` is level with untagged.
- 15m buys, `gap_zone`: the only positive gap (+0.11 against −0.11, 138 trades), but it is not clear. t is about
  1.4, two of five years are negative, the net is negative and the PF is 0.94.
- Not a basis for position sizing as it stands. About two thirds of the 5 EMA alerts are against the swing bias,
  which follows from the setup: a candle wholly above the EMA comes in an up-move.
- Untagged 5m sells (with the bias, or no bias yet) did best at +0.16 R, but 2025 alone is +0.60. This was found
  after looking at the data, so it is a lead to test on fresh data, not a result.

Suite after: backend 1506 passed, 1 skipped; frontend 370 passed; typecheck clean.

## 6 Nov 2026: options candidates (orb_plus, pdh_pdl_breakout) and a fixed comparison list

After five_ema failed after costs, two families aimed at fewer, larger moves (minimum 1:2) were added:

- `orb_plus` (`app/strategies/orb_plus.py`): opening range breakout, one OCO pair a day, stop at the opposite
  side (or the midpoint), target `rr` x risk (`rr=0`: square-off only), entries cancelled at 14:50. Optional day
  filters from finished days only: `prior_day` nr4 / nr7 / inside (Crabel compression), `cpr=narrow` (today's
  CPR at most `cpr_max_ratio` of the mean of the previous 20), `bias=cpr` (open above the CPR: long only; below:
  short only; inside: no trade), `range_atr_max` (skip a first range wider than that multiple of daily ATR(14)).
- `pdh_pdl_breakout` (`app/strategies/pdh_pdl.py`): after the first 15 minutes, stop-entries at the previous
  day's high and low (OCO), a side already gapped through is skipped, stop `stop_atr` x daily ATR, target `rr` x
  risk, entries cancelled at 14:50, optional `bias=cpr`.
- Daily levels come from `app/strategies/daily_levels.py` (`DailyTracker`), built from closed bars only.
- Tests: `tests/test_bt_orb_plus_pdh.py` (19, by hand, with its own look-ahead cut check); `orb_plus` added to
  `test_bt_lookahead.py`.
- `scripts/compare_candidates.py` runs a list of 13 configurations (C1-C13) fixed before any run, in options
  mode, 2022-01-03 to 2026-06-30 (holdout refused), and writes `data/validation/candidates_<date>.md`.
  Not yet run on the stored candles.

## 6 Nov 2026: GEX (gamma exposure) on the Nifty chart

- `app/options/gex.py`: per-strike call / put / net GEX in ₹ crore per 1% move
  (`gamma · OI · S² · 0.01 / 1e7`, puts negative). Upstox OI is in units, so no lot multiplier. Upstox rounds
  gamma to 4 decimals, so gamma is recomputed with Black-Scholes from each leg's IV (calendar time to 15:30 IST,
  floored at 15 minutes); the Upstox gamma is the fallback when a leg has no IV. Totals, call wall, put wall and
  the gamma flip (zero crossing of total net GEX within ±5% of spot, nearest to spot).
- `UpstoxClient.option_chain` (GET /v2/option/chain, read-only). `GET /api/gex?expiry=` defaults to the nearest
  weekly expiry (the next one after 15:30 on expiry day), cached 30 s per expiry.
- Frontend: `GEX` button in the header (Nifty only, off in replay, setting kept in localStorage), polled every
  60 s. Net GEX bars per strike at the right edge of the price pane (`chart/gexPrimitive.ts`), price lines for
  γ flip / call wall / put wall, and a summary badge.
- Live only: Upstox has no historical option chain, so GEX cannot be backtested until snapshots are recorded.
- Tests: `tests/test_gex.py` (maths, client, route), `src/chart/gex.test.ts`.

## 7 Nov 2026: GEX snapshots every 5 minutes and an end-of-day GEX study

- `app/options/gex_scheduler.py` (started in the lifespan when `GEX_RECORDER_ENABLED` and the data token are
  set): on listed session days it reads the option chain at 09:15, 09:20 ... 15:30 IST (a slot missed by more
  than 3 minutes is skipped) and appends one line to `data/gex/<day>.jsonl` (spot, totals, flip, walls,
  per-strike call/put GEX). Reads run in a worker thread; a failed read is logged and the next slot goes on.
- At 15:40 it runs `python -m scripts.gex_report --day <today>` in a child process (no GIL sharing with the
  live engine). The study (`app/options/gex_history.py`):
  1. regime of the day = spot vs flip at the first snapshot from 09:45; range and move for the rest of the day;
  2. the 13 pre-registered candidates (moved to `app/backtest/candidates.py`; `compare_candidates.py` imports
     them) in options mode from a 45-day warm-up start (never inside the holdout) to the last recorded day, each
     trade labelled from the last snapshot at or before entry (no look-ahead).
  Writes `data/validation/gex_<day>.md` and `data/gex/report_latest.json` (`GET /api/gex/report`). Fewer than
  20 days is flagged as too few to judge.
- Tests: `tests/test_gex_history.py`.
- Suite on this Mac: backend 1559 passed, 1 skipped; frontend 375 passed; typecheck clean
  (was 1506 passed, 1 skipped; frontend 370 passed). Two tests were corrected: the route test
  expected 10 Nov 2026, an NSE holiday, so that Tuesday weekly expires Monday 9 Nov and rolls at
  15:30 that day; the read-only client allowlist now includes `option_chain` (a GET).

## 7 Nov 2026: India VIX indicator

- New indicator type `vix` (Indicators menu, "India VIX", own pane). For every chart candle it shows the close of
  the India VIX bar at the same time and timeframe (`app/indicators/vix.py`; both series share the store and the
  09:15-anchored resampler), plus `change` versus the previous candle. Days without VIX bars stay empty. A replay
  cursor clips the VIX bars like the chart, so no later value is shown.
- Params: `low` 13, `high` 15 (dashed guide lines; the line is coloured below / between / above), `shade` on: a
  light tint behind price candles whose VIX is above `high`. Legend: value and change for the hovered candle.
- Live: a VIX tick now marks the Nifty chart dirty (`symbols_dirtied_by(..., vix_dir=...)`), so the value moves
  with the forming candle.
- Not available to strategies in a backtest (exempt in `test_1d_covers_every_registry_type`, like `vwap_fut`).
- Tests: `tests/test_vix_indicator.py`, `src/indicators/vix.test.ts`; registry and catalog type lists updated.
- Suite on this Mac: backend 1566 passed, 1 skipped; frontend 379 passed; typecheck clean
  (was 1559 passed, 1 skipped; frontend 375 passed).

## 7 Nov 2026: pre-market market view

- `app/market_view/`: five checks scored -1 / 0 / +1 (thresholds in `view.py`, fixed before any data):
  1. Global: mean of US close (S&P 500, Nasdaq), US futures (ES=F) and Asia (Nikkei, Hang Seng), ±0.3%.
  2. FII/DII: NSE provisional FII cash net (±₹1,000 Cr) and FII index-futures long % from the previous day's
     participant-wise OI CSV (above 55% / below 30%).
  3. Crude: Brent (BZ=F) overnight, inverted, ±1.5%.
  4. India VIX: last close vs previous, inverted, ±5%.
  5. Structure: daily trend (close vs 20-day average, 5-day HH/HL vs the 5 before), close vs CPR.
  Bias = sum (±2 or more: Bullish / Bearish). Expected range = previous close ± close × VIX / 100 / √252.
  Day type: negative GEX or narrow CPR = trend; positive GEX (and wide CPR) = range; else mixed. Levels: PDH,
  PDL, CPR top / bottom, range high / low. A one-line plan from the bias and levels.
- Sources (`sources.py`) fail soft: a failed fetch shows that check as unavailable. Yahoo Finance chart API,
  NSE fiidiiTradeReact (home-page cookies first), NSE participant OI CSV (nsearchives, then archives host).
  Generic browser User-Agent, no account data sent.
- Built at 08:50 IST on session days by the GEX scheduler (`premarket`), or on demand via
  `GET /api/market-view?refresh=true`; saved to `data/market-view/<day>.json`. At 15:40 the scheduler also runs
  `scripts.market_view --score`, which adds the outcome (bias right, range held, trend vs range) from the day's 5m
  candles. `GET /api/market-view/history` gives the hit rates.
- Frontend: `View` header button. Before 09:15 IST the full panel opens beside the chart (unless collapsed that
  day); collapsed, a small verdict box with five dots sits on the chart. Levels drawn on Nifty (toggle).
- Tests: `tests/test_market_view.py`, `src/marketView/present.test.ts`.
- Suite on this Mac: backend 1584 passed, 1 skipped; frontend 382 passed; typecheck clean
  (was 1566 passed, 1 skipped; frontend 379 passed).
- Live build on this Mac: `query1` chart API returns HTTP 429, body "Too Many Requests", even with a
  browser User-Agent and the finance.yahoo.com cookies. Quotes are taken from the quote page, which
  embeds the same spark meta (last price, chartPreviousClose). NSE FII/DII and the participant OI
  file both returned. No account data or token is sent to Yahoo or NSE.

## 7 Nov 2026: GEX recorder and market view run on regular sessions only

- The scheduler's session check is now the regular NSE calendar (`load_default_calendar().is_trading_day`), not
  `listed_session`. On Muhurat (Sun 8 Nov 2026, 14:20-15:30) the option chain is Friday's until the window opens,
  so 5-minute snapshots from 09:15, the 08:50 view and the 15:40 study would have saved stale data as that day's.
  The live feed and candles are unchanged and still run the Muhurat window.
- The participant-OI look-back (market view) also uses regular days, so Monday reads Friday's file, not a missing
  Muhurat one.

## 8 Nov 2026: Options Strike Picker polish (checks, next expiry, no false highlight)

- Candidates show est. gain / est. loss / R:R and ✅/⚠️/❌ checks (spread, R:R, est. loss, θ drag).
- If none pass: **"No good buy setup now"** — no ★; grey **Closest — fails: …**.
- Picker **Current | Next** toggle: Next calls live `/api/options/chain?expiry=…` (Upstox last
  close off-hours), no history file required.
- Tests: `test_no_setup_does_not_highlight`, frontend estimate scoring.

## 8 Nov 2026: Options Phase 4 — Overview + Bias

- Spot always from the same chain response (`chain_spot_from_rows` / consistency guard).
- Auto target capped to levels within straddle-implied range (straddle/0.8); else
  "No 1:2 setup within today's expected range".
- Bias −10..+10 from weighted components (build-up, pivot, PCR ΔOI, near PCR, IV trend,
  pre-market checks, Max Pain); expiry-day Max Pain weight 15%.
- Overview at top of Options tab (auto-scroll before 09:15): headline, 3-line summary,
  what changed vs prior EOD, pre-market 5 checks read-only + "GIFT Nifty: not connected",
  component bars.
- Picker defaults to bias direction; optional "Use bias as confidence" (+0..12 pts,
  UNCALIBRATED). Morning/EOD bias saved under `data/options/bias/<day>.json`.
- Tests: `tests/test_options_phase4.py`.

## 8 Nov 2026: Options Phase 4 fixes — pivot dual-tag + straddle σ√T

- Pivot no longer dropped when it shares a strike with R1/S1: table/ladder/Overview show
  `R1 / PIVOT` or `S1 / PIVOT`; Spot vs Pivot scoring kept.
- Pivot reads cover all 4 above/below × call/put cases plus Battle zone; bias sign from
  the read (bullish +, bearish −, battle 0), scaled by |spot−pivot| / (½·range_move).
- Primary expected move = ATM straddle; σ√T_implied = straddle/(0.8×spot) drives level
  probs, touch %, Auto target cap, and min stop distance. `1σ (IV)` stays info-only in
  the IV panel with the trading-day T label.
- Test: level probs invariant when only the IV time convention changes
  (`test_level_probs_invariant_to_iv_time_convention`).

## 8 Nov 2026: Pivot threshold debug — window peaks, not major walls

- Confirmed 80% peak is from ±15 `window_rows` (same as R/S). Major wall 26,000 is
  outside that window and is not the reference; response now exposes `pivot_ref`
  (call/put peak strike+OI) so walls aren't confused with the threshold.
- Tonight (Nov 9 expiry): window Call peak = 25,500 (124.3 L); 25,000 Call = 97.3 L
  → 78.3% < 80% → no pivot. Friday 112 L vs 26,000 115 L still → R1 / PIVOT because
  26,000 is outside the window (regression `test_friday_112l_vs_26000_115l_is_r1_pivot`).

## 8 Nov 2026: Pivot = max combined OI near spot (Strong / Medium)

- Candidate: highest Call+Put within ±2 strikes of spot.
- Strength vs max combined in ±15 window: ≥80% Strong · 60–80% Medium · else none.
- Read from which leg is heavier at that strike (4-case rules); Spot vs Pivot ×
  strength_scale (Medium 0.6).
- Tonight: R1 / PIVOT 25,000 Strong, “Resistance overhead…”. Tests: Friday + tonight
  fixtures.


## 8 Nov 2026: Strike Picker win chance + EV ranking

- Driftless win = `stop_dist / (stop_dist + target_dist)`; breakeven win = `1/(1+R:R)`.
- EV/lot ₹ = `(win×gain − (1−win)×loss) × lot − charges` (default ₹60 RT/lot, editable).
- ★ by highest EV > 0 with no ❌ checks (not by R:R). All EV ≤ 0 →
  "No edge without a directional signal — R:R alone isn't enough".
- UI: "My signal confidence %" (default = driftless) recomputes EV.
- Tests: Friday fixture win/BE/EV in `test_options_phase3.py` + `estimate.test.ts`.

## 8 Nov 2026: Options Phase 3 Friday-output fixes (stop / Auto / EM / loss)

- Stop: `min(level−buffer, spot−min_distance)` (bearish mirrored); walk next level only if
  within 1×EM of spot; else **volatility stop**. No 500-pt structural stop for a ~170-pt target.
- Target selector: R1/R2/R3 (S1–S3) + **Auto** = nearest level where best candidate R:R ≥ 2;
  else `"1:2 not possible with current levels — needs move to <level>"`.
- Expected move labels: **Market-priced move (ATM straddle)** = CE+PE LTP (no 0.85);
  **1σ range (IV), ≈68%** = `spot×IV×√T` with T = trading minutes/375/252 (NSE holiday calendar);
  same T for level probs.
- Est. loss check: ✅ ≤40% of premium, ⚠️ 40–70%, ❌ >70%; detail with minus sign.
- Tests updated in `test_options_phase3.py` / frontend `estimate.ts`.

## 8 Nov 2026: Options tab Phase 3 (greeks, IV, EM, probs, strike picker)

- Chain columns: Delta / Gamma / Theta / Vega from Upstox `option_greeks`; Columns toggle
  (default Δ + Θ on).
- IV panel: ATM IV = mean(ATM call, put); vs India VIX (±2 → expensive / cheap / fair);
  skew = IV(Δ≈−0.25 put) − IV(Δ≈+0.25 call); IV percentile from `data/options/` daily ATM IV
  of the nearest expiry with ≥3 calendar days left (placeholder until 20 days).
- Expected move: market-priced ATM straddle + 1σ IV (see Friday-output fixes above).
- Level probs (R/S, Pivot, Max Pain): lognormal N(d2), touch ≈ min(95%, 2×close); not Upstox `pop`.
- Strike picker: Bullish/Bearish; Auto / R·S targets; volatility-floor stop; ITM/ATM/OTM by |Δ|;
  lot_size from Upstox `/v2/option/contract`; Taylor + θ·t_hold (intraday / 1d / 2d).
- Units locked: IV percent (GEX `/100`); theta premium points per day. Tests:
  `tests/test_options_phase3.py`, frontend `estimate.test.ts`.

## 8 Nov 2026: Options tab Phase 2 refinements (PCR cards)

- PCR ΔOI: ratio >5 or <0.2 → display “One-sided” with capped label (`> 5 · Strong Bullish` /
  `< 0.2 · Strong Bearish`) plus raw net ΔOI (Put − Call, lakhs); exact ratio stays in tooltip.
- Near-ATM / full PCR: if one strike holds >40% of either side’s OI, show concentration note with
  ITM (“trapped writers”) vs OTM.
- When the three PCR reads disagree → “Mixed signals” under the cards (Phase 4 bias score weights later).
- Tests extended in `tests/test_options_phase2.py`.

## 8 Nov 2026: Options tab Phase 2 (build-up, PCR set, max pain, OI chart)

- Per-leg build-up tags (Long/Short build-up, covering, unwinding, Neutral <2% ΔOI) + Nifty bias.
- Near-ATM (±5) build-up panel; PCR full / near-ATM / ΔOI with Bullish–Neutral–Bearish reads.
- Max Pain over full chain + Key Levels marker; Expected move placeholder “coming soon”.
- SVG OI bar chart (±15, OI | ΔOI toggle) with Spot / Pivot / Max Pain guides.
- Intraday trends from `data/options/` snapshots (`GET /api/options/trends`); empty → collecting message.
- Tests: `tests/test_options_phase2.py`.

## 8 Nov 2026: Options S/R from ±15 window; major walls from full chain

- R1–R3 / S1–S3 use only the displayed ±15 strikes around ATM (every tag is on a visible row).
- Key Levels adds **Major walls**: highest Call OI and Put OI strikes on the full chain.
- PCR / total OI still full-chain. Tests updated in `test_options_chain.py`.

## 8 Nov 2026: Options tab Phase 1 (chain view + snapshots)

- New top-level **Options** tab (Chart | Options). Chart tab, GEX, paper and pre-market View untouched.
- Backend: `UpstoxClient.option_contracts` (GET /v2/option/contract), `app/options/chain_view.py` (ATM, ΔOI,
  S/R, PCR from **full** chain), `chain_history.py` → `data/options/<YYYY-MM-DD>.jsonl`,
  `chain_scheduler.py` (nearest **and** next expiry every 5 min, regular sessions), routes
  `GET /api/options/expiries` and `GET /api/options/chain`.
- Off-hours: prefer last snapshot; if none yet, one live Upstox fetch with MARKET CLOSED badge.
- Timestamps stored/shown as IST (`as_of_ist`). Tests: `tests/test_options_chain.py`.
- **GEX `data/gex/` missing (not fixed):** recorder landed after Fri 6 Nov close; no regular Mon–Fri
  session has run with that code yet. Flag default on, token present. Live `/api/gex` works.

## 7 Nov 2026: automatic market-day session (launchd)

- `backend/scripts/launchd/install-session.sh`: agents `com.tradeboss.session-start` (08:40 IST Mon-Fri) and
  `com.tradeboss.session-stop` (16:35 IST Mon-Fri), local times computed from IST like the snapshot job; PATH for
  npm / uv baked into the plist. Prints `sudo pmset repeat wakeorpoweron MTWRF 08:30` (in local time).
- `session-start.sh`: exits 0 (no restart) outside 08:00-15:30 IST, on non-session days (`listed_session`), or
  when :8000 is already listening; otherwise `exec caffeinate -ims npm run session`. KeepAlive on non-zero exit
  only, ThrottleInterval 60.
- `session-stop.sh`: one SIGINT to `app.serve` (serve.py ignores the duplicate a parent forwards), wait <= 60 s,
  then SIGINT to `vite preview`.
- `check-session.sh`, `uninstall-session.sh`. MARKET_DAY_CHECKLIST.md has the section. Not run on the Mac yet.
- Paper autostart: `scripts/paper_autostart.py` (stdlib only), launched in the background by `session-start.sh`.
  At 09:16 IST it POSTs `/api/paper/start` for each slot in `scripts/launchd/paper_slots.json` (slots 1-4 as in the
  checklist) not already running; 409 "already running" counts as done, 400 is not retried, other failures retry
  every 30 s until 09:45. Tests: `tests/test_paper_autostart.py` (5, fake transport).

## 9 Nov 2026: forward-test day 9 (four slots, weekly expiry)

Expiry day (DTE 0). 10 Nov is Guru Nanak Jayanti (NSE holiday); no session today. Backend pid 89779 from 08:51 to
16:35 (launchd `session-stop`). All four slots warm 500 bars, 75 closed bars each, no incomplete or given-up bars; one
late bar at 14:50 (during the feed outage). Every signal and trade `live`, every premium leg a real quote (0 modelled).
Settings unchanged. Two shadow exits (slot 3). End-of-day check: slots 1–4 6/4/6/4 live vs backtest trades; every slot
0 differences; slot 3 **2 exchange-only**; slot 4 **2 fill-driven**; no warnings. Nifty opened 25076.40, low 24838.75,
was 25005.80 at the 15:15 square-off and closed 25044.65 (day range 245 points).

Trades (9 Nov expiry, DTE 0, 1 lot of 65; paper / backtest):
- Slot 1 (Log XZ): 10:45 sell → fill 10:51:00 at Nifty 24881.95, 24900 PE 84.10 / 84.50; reversal 11:31:00 at Nifty
  24936.10, 52.75 / 53.35; net −2,093.99 / −2,081.07. 11:25 buy → 11:31:00 at 24936.10, 24950 CE 70.90 / 69.70;
  reversal 12:26:00 at 24898.40, 45.65 / 45.45; net −1,696.22 / −1,631.16. 12:20 sell → 12:26:00 at 24898.40, 24900 PE
  64.45 / 64.70; reversal 13:11:00 at 24921.10, 43.95 / 43.00; net −1,387.08 / −1,464.95. 13:05 buy → 13:11:00 at
  24921.10, 24900 CE 78.20 / 78.90; reversal 13:26:00 at 24879.95, 44.60 / 44.20; net −2,239.07 / −2,310.52. 13:20 sell
  → 13:26:00 at 24879.95, 24900 PE 65.70 / 66.20; reversal 13:56:00 at 24935.50, 27.15 / 27.15; net −2,558.26 /
  −2,590.78. 13:50 buy → 13:56:00 at 24935.50, 24950 CE 49.85 / 49.75; square-off 15:15 at 25005.80, 93.40 / 93.05;
  net +2,770.42 / +2,754.22.
- Slot 2 (Price Channel 20): 10:30 sell stop 24874.80, filled 10:40:47 at Nifty 24874.80, 24850 PE 66.20 / 65.78;
  reverse 11:33:09 at 24958.70, 28.50 / 29.43; net −2,503.20 / −2,415.69. 11:25 buy stop 24958.70, filled 11:33:09,
  24950 CE 83.00 / 78.77; reverse 13:16:40 at 24875.25, 31.60 / 31.23; net −3,394.58 / −3,143.69. 13:10 sell stop
  24875.25, filled 13:16:40, 24900 PE 68.30 / 68.96; reverse 14:12:50 at 24967.55, 15.80 / 15.67; net −3,463.65 /
  −3,514.59. 14:05 buy stop 24967.55, filled 14:12:50, 24950 CE 63.45 / 60.57; square-off 15:15 at 25005.80, 93.40 /
  93.05; net +1,886.03 / +2,050.36.
- Slot 3 (Log XZ, 1:2 premium): same entries as slot 1. PE stop 67.28 / 67.60, target 117.74 / 118.30; stop 11:14:42
  at Nifty 24902.15, 68.50 / 67.40; net −1,072.20 / −1,169.58, R −0.98 / −1.07. CE stop 56.72 / 55.76, target 99.26 /
  97.58; target 11:34:03 at 24980.75, 96.25 / 97.38; net +1,586.46 / +1,737.80, R +1.72 / +1.92. PE stop 51.56 / 51.76,
  target 90.23 / 90.58; stop 12:50:23 at 24911.30, 52.20 / 51.56; net −851.86 / −909.62, R −1.02 / −1.08. CE stop 62.56
  / 63.12, target 109.48 / 110.46; stop 13:13:13 at 24908.95, 69.55 / 62.92; net −620.43 / −1,096.05, R −0.61 / −1.07.
  PE stop 52.56 / 52.96, target 91.98 / 92.68; stop 13:32:17 at 24891.50, 53.90 / 52.76 (exchange-only: shadow 13:31
  at 52.56, shadow net −909.77); paper −822.84 / bt −929.32, R −0.96 / −1.08. CE stop 39.88 / 39.80, target 69.79 /
  69.65; stop 13:57:05 at 24928.85, 39.70 / 39.60 (exchange-only: shadow 13:56 at 39.88, shadow net −701.69); paper
  −713.37 / bt −713.34, R −1.10 / −1.10.
- Slot 4 (Price Channel 20, 1:2 premium): same entries as slot 2. PE stop 52.96 / 52.63, target 92.68 / 92.09; stop
  10:48:28 at 24892.80, 51.45 / 52.43; net −1,014.31 / −923.52, R −1.18 / −1.08. CE stop 66.40 / 63.01, target 116.20 /
  110.28; target 11:35:37 at 24998.75, 115.75 / 110.08 (fill-driven: paper fill 83.00 vs bt 78.77 moved the target);
  net +2,064.66 / +1,972.00, R +1.91 / +1.93. PE stop 54.64 / 55.17, target 95.62 / 96.54; stop 13:31:53 at 24889.65,
  54.65 / 54.97; net −943.26 / −965.28, R −1.06 / −1.08. CE stop 50.76 / 48.46, target 88.83 / 84.80; target 14:16:53 at
  24999.05, 89.80 / 84.60 (fill-driven); net +1,652.49 / +1,502.17, R +2.00 / +1.91.
- Today: slot 1 −7,204.20 (6 trades, 1 win; reversal 5, square-off 1) / bt −7,324.26; slot 2 −7,475.40 (4, 1;
  reversal 3, square-off 1) / bt −7,023.61; slot 3 −2,494.24 (6, 1; stop 5, target 1; shadow net −2,569.49) / bt
  −3,080.11; slot 4 +1,759.58 (4, 2; stop 2, target 2) / bt +1,585.37.
- Running (live days 8, 9, 12 Oct, 2–6 + 9 Nov; target/stop/reversal/square-off): slot 1 +37,780.61 (24 trades, 13
  wins; 0/0/16/8), slot 2 +36,451.65 (18, 10; 0/0/9/9), slot 3 +15,340.90 (23, 11; 9/9/4/1), slot 4 +8,008.93 (17, 9;
  6/6/2/3). Shadow difference (shadow net − paper net): slot 3 −22.05 (3 shadows), slot 4 −117.43 (1), all −139.48
  (4). The vacation backtest (13–30 Oct, 31 Oct entry) is not in these totals.
- Spreads 9 Nov, ATM, DTE 0: median 0.15 / p90 0.25; one-side 1-lot fill 0.075 (both), round trip ≈ ₹9.75. Since 6 Oct
  (11 days: DTE 0, 4, 3, 2, 1, 1, 0, 3, 2, 1, 0): mean one-side 0.129, round trip ₹16.72. Paper's own legs today:
  0.08 (slot 1), 0.07 (slot 2), 0.09 (slot 3), 0.09 (slot 4) points on average. Spread depth held ~8.6–8.9k snapshots
  per 15 minutes after the 6 Nov cap-40 fix (14:45 dipped to 6,928 during the outage).
- Reconcile: 9 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 53,560 vs
  60,515; 15 expected: OI and 15:30–15:39). 8 Nov (Diwali Muhurat) `final` at the 08:51 start (0 differences on all
  three). Option capture 15:45: 9 Nov expiry, 16 strikes, 32 stored, 0 empty, 0 failed. Spread report written.
- Health: one backend 08:51–16:35 (launchd stop; `app.crash` KeyboardInterrupt after shutdown, as before). Feed live
  08:55–15:40 with **one reconnect** 14:52–14:54 (DNS/`ConnectError`, ~2 minutes; feed live again 14:54:50), then
  15:50–16:00; 34 warnings (Upstox retries + reconnect), 0 errors. One late paper bar (14:50). Session gate: listed
  trading day. Snapshot 08:30 (kept). No option-key-cap warnings; ATM depth stayed full after the 6 Nov priority fix.
- Automatic start: launchd `session-start` at 08:45 found :8000 already listening (overnight leftover from Muhurat /
  prior process) and left it alone — so it did **not** spawn `paper_autostart`. Backend was restarted at 08:51:19
  (pid 89779); the four paper slots were POSTed at 08:51:53 / 08:51:58 / 08:52:00 / 08:52:02 (UI / early start, not
  the 09:16 autostart). `session-stop` at 16:35 worked. **10 Nov holiday:** `session-start` logged `not a session
  day: not starting` (Guru Nanak Jayanti in `nse_holidays.json`). Weekends are skipped unless Muhurat (8 Nov was
  Muhurat and is listed). 15:45 jobs (reconcile, option capture, eod_check, spread report) **did run** on 9 Nov —
  nothing to re-run.

## 10 Nov 2026: autostart — recycle overnight backends; paper only on normal days

- `scripts/session_start_guard.py`: if :8000 is listening and the process was started on a **previous** day,
  stop it with one SIGINT (same as Ctrl+C / session-stop) then start fresh; never stop a backend started
  **today**. `session-start.sh` uses it; paper_autostart is still spawned when today's backend is left alone.
  Tests: `tests/test_session_start_guard.py`.
- `normal_trading_day` in `session_days.py`: NSE trading day and not Muhurat / `SESSION_WINDOWS`. Paper
  autostart skips those days; the backend still starts on Muhurat via `listed_session` to record. POSTs send
  `start_source: "auto"`.
- Paper panel / API: `start_source` auto | hand on status and the day file; the panel shows `started: auto` or
  `started: by hand`. Default for the UI Start button is hand.

## 11 Nov 2026: forward-test day 10 (four slots)

First session after the 10 Nov holiday. Backend pid 19971 from 08:47 (launchd `session-start`, port free) — still up
at the close write; launchd `session-stop` at 16:35 is the daily stop (one SIGINT), same as Ctrl+C after 16:10.
All four slots warm 500 bars, 75 closed bars each, 0 incomplete / late / given-up. Every signal and trade `live`,
every premium leg a real quote (0 modelled). Settings unchanged. No shadow exits. End-of-day check: slots 1–4
1/2/1/2 live vs backtest trades; every slot 0 differences, 0 fill-driven, 0 exchange-only; no warnings. Nifty opened
25337.80, high 25424.35, low 25095.35, was 25125.80 / 25130 at the 15:15 square-off and closed 25255.05 (day range
329 points). Expiry 17 Nov (DTE 3–4), lot 65.

Trades (17 Nov expiry, 1 lot of 65; paper / backtest):
- Slot 1 (Log XZ): 12:20 sell → fill 12:26:00 at Nifty 25318.80, 25300 PE 212.65 / 211.70; square-off 15:15 at
  25125.80, 299.45 / 299.40; net +5,551.20 / +5,609.75.
- Slot 2 (Price Channel 20): 09:15 buy stop 25377.45, filled 09:21:00 at Nifty 25368.15 (level crossed before arm),
  25350 CE 261.55 / 261.95; reverse 12:12:04 at 25348.95, 239.60 / 240.44; net −1,511.52 / −1,483.20. 12:05 sell stop
  25348.95, filled 12:12:04 at 25348.95, 25350 PE 218.80 / 218.84; square-off 15:15 at 25125.80, 330.90 / 330.75; net
  +7,191.60 / +7,179.43.
- Slot 3 (Log XZ, 1:2 premium): same entry as slot 1. PE stop 170.12 / 169.36, target 297.71 / 296.38; target 13:51:27
  at Nifty 25178.05, 296.15 / 296.18; net +5,337.13 / +5,400.84, R +1.93 / +1.96.
- Slot 4 (Price Channel 20, 1:2 premium): same entries as slot 2. CE stop 209.24 / 209.56, target 366.17 / 366.73;
  reverse 12:12:04 at 25348.95, 239.60 / 240.44; net −1,511.52 / −1,483.20, R −0.45 / −0.44. PE stop 175.04 / 175.07,
  target 306.32 / 306.37; target 13:32:40 at Nifty 25226.05, 304.75 / 306.17; net +5,495.11 / +5,584.81, R +1.93 /
  +1.96.
- Today: slot 1 +5,551.20 (1 trade, 1 win; square-off 1) / bt +5,609.75; slot 2 +5,680.08 (2, 1; reversal 1,
  square-off 1) / bt +5,696.23; slot 3 +5,337.13 (1, 1; target 1) / bt +5,400.84; slot 4 +3,983.59 (2, 1; reversal 1,
  target 1) / bt +4,101.61.
- Running (live days 8, 9, 12 Oct, 2–6 + 9 + 11 Nov; target/stop/reversal/square-off): slot 1 +43,331.81 (25 trades,
  14 wins; 0/0/16/9), slot 2 +42,131.73 (20, 11; 0/0/10/10), slot 3 +20,678.03 (24, 12; 10/9/4/1), slot 4 +11,992.52
  (19, 10; 7/6/3/3). Shadow difference (shadow net − paper net): slot 3 −22.05 (3 shadows), slot 4 −117.43 (1), all
  −139.48 (4). Unchanged today (no shadows). The vacation backtest (13–30 Oct, 31 Oct entry) is not in these totals.
- Spreads 11 Nov, ATM, DTE 3–4: median 0.50 / p90 0.60; one-side 1-lot fill 0.25 (both), round trip ≈ ₹32.50. Since
  6 Oct (12 days: DTE 0, 3–4, 2, 1, 1, 0, 3–4, 2, 1, 1, 0, 3–4): mean one-side 0.140, round trip ₹18.15. Paper's own
  legs today: 0.30 (slot 1), 0.29 (slot 2), 0.14 (slot 3), 0.26 (slot 4) points on average. Spread depth held
  ~8.7–8.8k snapshots per 15 minutes (full after the 6 Nov cap-40 fix).
- Reconcile: 11 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 low 25310.1 vs
  25310.0 and volume 266,565 vs 310,570; 15 expected: OI and 15:30–15:39). 9 Nov already `final` from the 08:47
  start (0 differences on all three). Option capture 15:45: 17 Nov expiry, 17 strikes, 34 stored, 0 empty, 0 failed.
  Spread report written. Paper eod_check written with the day files.
- Health: one backend from 08:47 (pid 19971). Feed live 08:55–15:40, then 15:50–16:00, then off at 16:10; **no
  reconnect**. 0 warnings, 0 errors. No late / incomplete / given-up paper bars. Session gate: listed trading day
  (normal). Snapshot 08:30 saved (and again at backend start). No option-key-cap warnings.
- Automatic start: launchd `session-start` at 08:47 found port free and started `npm run session` (backend 08:47:15,
  pid 19971). Paper slots POSTed by hand at 08:56:40 / 08:56:43 / 08:56:45 / 08:56:46 (`start_source: hand`).
  `paper-autostart` waited until 09:16 and at 09:19 reported all four already running. **Stop each day:** leave the
  session up through 15:45 jobs; launchd `session-stop` at 16:35 sends one SIGINT (preferred). After 16:10, one
  Ctrl+C is equivalent if stopping by hand. Do not stop before 15:45.
- Levels today (pre-open market view + GEX walls at 09:45): PDH 25084.05, PDL 24838.75, CPR top 25016.90, CPR bottom
  24961.40, put wall 25000, call wall 25500 — **not touched** (day stayed above the supports / below the call wall).
  Gamma flip 25152.95 (09:45): touched, broke through on the 14:55 5m close 25147.20. Range high 25319.48: touched
  on the 09:15 bar (gap above, dipped through, closed back above 25373.35), later broke through on the 12:25 5m close
  25305.55. Range low 24769.82: not touched. Premarket γ flip 24914.92 (market-view plan): not touched.
- Option planner 09:10 target 25,400 vs stop 24,888: **target first**, first 1m touch 09:37 (high 25403.20); stop never
  reached (day low 25095.35).

## 11 Nov 2026 (after the close): real-trades log for manual fills of paper slot 3

- `app/paper/real.py` + `/api/paper/real` (GET join, PUT upsert, DELETE, settings, order-helper). Stored under
  `data/paper/real/` (apart from paper day files). Does not change paper session or fills.
- Paper panel: "Log real trade" under each trade-report row (entry/exit time and price, exit reason, charges from
  the contract note). Slot 3 shows an order helper when an open premium position exists (contract, quantity, SL
  trigger/limit, target limit, copy buttons).
- Trades view: real vs paper columns (entry/exit Δ, delays, net Δ), today and running real/paper totals, account
  stop progress bar (default ₹5,000 loss) with a clear warning when reached.
- Tests: `tests/test_paper_real.py`, `frontend/src/paper/real.test.ts`.

## 12 Nov 2026: forward-test day 11 (four slots)

Backend pid 20569 from 08:40 (launchd `session-start`, port free) to 16:35 (launchd `session-stop`, clean SIGINT).
All four slots warm 500 bars, 75 closed bars each, 0 incomplete / late / given-up. Every signal and trade `live`,
every premium leg a real quote (0 modelled). Settings unchanged. No shadow exits. End-of-day check: slots 1–4
6/3/6/3 live vs backtest trades; every slot 0 differences, 0 fill-driven, 0 exchange-only; no warnings. Nifty opened
25213.50, high 25384.80, low 25142.95, was 25275.40 at the 15:15 square-off and closed 25299.35 (day range 242
points). Expiry 17 Nov (DTE 3–4), lot 65. One brief feed reconnect ~15:20–15:20 (ConnectionClosedError, ~2 s).

Trades (17 Nov expiry, 1 lot of 65; paper / backtest):
- Slot 1 (Log XZ): 09:20 buy → fill 09:26 at Nifty 25313.10, 25300 CE 226.80 / 226.95; reverse 11:21 at 25303.70,
  206.90 / 207.50; net −1,373.15 / −1,343.97. 11:15 sell → 11:21 at 25303.70, 25300 PE 188.90 / 188.30; reverse 13:56
  at 25270.85, 203.10 / 201.95; net +844.94 / +809.34. 13:50 buy → 13:56 at 25270.85, 25250 CE 196.90 / 197.20;
  reverse 14:16 at 25253.75, 185.90 / 185.80; net −791.16 / −817.15. 14:10 sell → 14:16 at 25253.75, 25250 PE 183.20 /
  183.05; reverse 14:26 at 25258.60, 178.55 / 178.00; net −377.09 / −403.03. 14:20 buy → 14:26 at 25258.60, 25250 CE
  193.35 / 193.95; reverse 14:31 at 25250.25, 186.45 / 186.80; net −524.64 / −540.94. 14:25 sell → 14:31 at 25250.25,
  25250 PE 186.20 / 185.90; square-off 15:15 at 25275.40, 166.60 / 166.80; net −1,347.43 / −1,314.94.
- Slot 2 (Price Channel 20): 09:15 buy stop 25301.60, filled 09:21 at Nifty 25281.45 (level crossed before arm),
  25300 CE 210.15 / 209.75; reverse 11:12:18 at 25305.30, 204.60 / 203.83; net −439.63 / −463.41. 11:05 sell stop
  25305.30, filled 11:12:18, 25300 PE 193.45 / 193.43; reverse 13:50:16 at 25276.20, 199.80 / 200.30; net +334.96 /
  +368.33. 13:40 buy stop 25276.20, filled 13:50:16, 25300 CE 176.75 / 176.95; square-off 15:15 at 25275.40, 172.25 /
  172.65; net −366.36 / −353.23.
- Slot 3 (Log XZ, 1:2 premium): same entries as slot 1 (all exited by reverse / square-off before premium levels).
  CE stop 181.44 / 181.56, target 317.52 / 317.73; reverse 11:21, net −1,373.15 / −1,343.97, R −0.47 / −0.46. PE stop
  151.12 / 150.64, target 264.46 / 263.62; reverse 13:56, +844.94 / +809.34, R +0.34 / +0.33. CE stop 157.52 / 157.76,
  target 275.66 / 276.08; reverse 14:16, −791.16 / −817.15, R −0.31 / −0.32. PE stop 146.56 / 146.44, target 256.48 /
  256.27; reverse 14:26, −377.09 / −403.03, R −0.16 / −0.17. CE stop 154.68 / 155.16, target 270.69 / 271.53; reverse
  14:31, −524.64 / −540.94, R −0.21 / −0.22. PE stop 148.96 / 148.72, target 260.68 / 260.26; square-off 15:15,
  −1,347.43 / −1,314.94, R −0.56 / −0.54.
- Slot 4 (Price Channel 20, 1:2 premium): same entries as slot 2. CE stop 168.12 / 167.80, target 294.21 / 293.65;
  reverse 11:12, −439.63 / −463.41, R −0.16 / −0.17. PE stop 154.76 / 154.75, target 270.83 / 270.81; reverse 13:50,
  +334.96 / +368.33, R +0.13 / +0.15. CE stop 141.40 / 141.56, target 247.45 / 247.73; square-off 15:15, −366.36 /
  −353.23, R −0.16 / −0.15.
- Today: slot 1 −3,568.53 (6 trades, 1 win; reversal 5, square-off 1) / bt −3,610.69; slot 2 −471.03 (3, 1; reversal 2,
  square-off 1) / bt −448.31; slot 3 −3,568.53 (6, 1; reversal 5, square-off 1) / bt −3,610.69; slot 4 −471.03 (3, 1;
  reversal 2, square-off 1) / bt −448.31.
- Running (live days 8, 9, 12 Oct, 2–6 + 9 + 11–12 Nov; target/stop/reversal/square-off): slot 1 +39,763.28 (31
  trades, 15 wins; 0/0/21/10), slot 2 +41,660.70 (23, 12; 0/0/12/11), slot 3 +17,109.50 (30, 13; 10/9/9/2), slot 4
  +11,521.49 (22, 11; 7/6/5/4). Shadow difference (shadow net − paper net): slot 3 −22.05 (3 shadows), slot 4 −117.43
  (1), all −139.48 (4). Unchanged today. The vacation backtest (13–30 Oct, 31 Oct entry) is not in these totals.
- Spreads 12 Nov, ATM, DTE 3–4: median 0.40 / p90 0.50; one-side 1-lot fill 0.20 (both), round trip ≈ ₹26.00. Since
  6 Oct (13 days: DTE 0, 3–4, 2, 1, 1, 0, 3–4, 2, 1, 1, 0, 3–4, 3–4): mean one-side 0.144, round trip ₹18.75. Paper's
  own legs today: 0.22 (slots 1 and 3), 0.20 (slots 2 and 4) points on average. Spread depth ~8.8–9.0k snapshots per
  15 minutes.
- Reconcile: 12 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 38,285 vs
  43,745; 19 expected). 11 Nov `final` at the 08:40 start (0 differences on all three). Option capture 15:45: 17 Nov
  expiry, 16 strikes, 32 stored, 0 empty, 0 failed. Spread report and paper eod_check written.
- Health: one backend 08:40–16:35 (launchd stop). Feed live 08:55–15:40 with **one reconnect** at 15:20 (~2 s), then
  15:50–16:00; 1 warning (ConnectionClosedError), 0 errors. No late / incomplete / given-up paper bars. Session gate:
  listed trading day. Snapshot 08:30 saved. No option-key-cap warnings.
- Automatic start: launchd `session-start` at 08:40 found port free and started `npm run session` (backend 08:40:06,
  pid 20569). Paper slots POSTed by hand at 08:52:07 / 08:52:08 / 08:52:24 / 08:52:29–33 (`start_source: hand`; a few
  503s during warm-up). `paper-autostart` at 09:16 found all four already running. `session-stop` at 16:35 worked.
- Levels today (pre-open market view + GEX walls at 09:45): PDH 25424.35, call wall 25500, range high 25533.94, range
  low 24976.16, PDL 25095.35 — **not touched**. CPR top 25259.85 and CPR bottom 25256.65: touched at the open, broke
  through on the 09:15 5m close 25301.15. Put wall 25300: touched, broke through on the 09:15 5m close 25301.15.
  Gamma flip 25188.50 (09:45): touched on the 09:15 bar (low 25142.95), reversed (5m close 25301.15 back above).
  Premarket γ flip 24948.04 (market-view plan): not touched.
- Option planner (market-view: hold/calls above PDH 25,424; puts only below PDL 25,095): **neither hit** — day high
  25384.80 stayed below the target, day low 25142.95 stayed above the stop.


## 14 Nov 2026 - DD 5-confirmation strategy, paper slot 5

- New strategy `dd_five_confirm` (`backend/app/strategies/dd_five_confirm.py`), in the backtest catalog. Source: DD Nifty
  (Dharanidharan Ganesan) "5 Confirmation Intraday Options Buying Strategy" (Upsurge Club video). Long = close above the
  Supertrend (10, 2.0) + RSI(14) > 70 + close > previous-day classic R1 + close > upper Bollinger(20, 2); short the mirror
  (RSI < 30, S1, lower band). Exit when the Supertrend direction flips; normal 15:15 square-off; no entries from 14:50.
  `use_pivots` (default true) can drop the R1/S1 check for research. Tests: `tests/test_bt_dd_five_confirm.py`, and the
  look-ahead suite (`tests/test_bt_lookahead.py`) now includes it.
- Backtest 2022-01-03 to 2026-06-30 (before the holdout), options mode, 1 lot, after costs:
  `data/validation/dd_five_confirm_2026-11-14.md` (script `scripts/dd_five_confirm_backtest.py`).
  5m: 810 trades, 47.8% wins, +6,541 index points (PF 1.35); option net ATM -40,666 (PF 0.94), 1 ITM -4,565 (PF 0.99),
  max DD about 63-73k. 3m: 1,034 trades, +6,741 points; option net ATM -25,974, 1 ITM -8,530.
  Same period: log_xz 5m option net -613,147, price_channel(20) 5m -257,955.
  Positive on the index, about break-even on options after costs; ITM strikes help (the video uses premium ~1% of spot,
  2-3 strikes ITM, which the overlay cannot model beyond 1 ITM). Run in this container with a pure-Python parquet reader
  against the same store files; please rerun `uv run python -m scripts.dd_five_confirm_backtest` on the Mac to confirm.
- Paper desk extended to 5 slots (backend `SLOTS`, routes, frontend `PAPER_SLOTS`, `SLOT_DEFAULTS`, alerts, tests).
  Slot 5 = `dd_five_confirm`, no exit rule (its own Supertrend exit), ATM contract as the other slots; added to
  `scripts/launchd/paper_slots.json` so paper_autostart starts it at 09:16 from Mon 16 Nov.
- Not run here (need the Mac env): the fastapi-based paper route tests (`test_paper_desk.py`, `test_paper_live.py`) and
  Vitest. Run `npm test` on the Mac before 09:00 Monday.


## 15 Nov 2026 - Quantman variant of the DD strategy on slot 5

- The user's Quantman run 12524478 (ST copy-5, profit 5,53,329 from Apr 2019 to Nov 2026, 1,006 trades, 44.6% wins,
  max DD 21,050, loss streak 9; Quantman slippage left at 0) uses: 3m bars; calls only; entry = close > Supertrend(10, 2)
  + RSI(14) > 70 + close > daily traditional R1 + close > upper BB(20, 2) + Williams %R(14) > -30; exit when the close is
  below the Supertrend; option = current week, premium near 250; stop loss 10% of the premium; trailing stop X 15 / Y 10;
  no target; intraday 09:15-15:28; at most 10 transactions a day.
- Added: `use_wr`, `wr_len`, `wr_long`, `wr_short`, `max_trades_per_day` on `dd_five_confirm`; a trailing premium stop on
  the premium exit rule (`trail_every` / `trail_by`, named rule `premium_trail_10`; backtest overlay and paper ticks;
  `trailed_stop`); the strike by premium (`strike_premium`, `strike_by_premium`: ATM +- 15 steps, model premium at the
  entry) in the backtest config and in paper; paper slot settings `timeframe` (1/3/5/15m) and `strike_premium` that travel
  in the slot params (`slot_settings`), also read by the end-of-day check. Premium stops on minutes without stored option
  bars are walked on the model's premium from the index bar (only when a trailing stop is set, so the 1:2 premium runs
  are unchanged). A binary-search VIX lookup for that walk (`_vix_lookup`, same answer as `vix_asof`).
- Backtest 2022-01-03 to 2026-06-30, options mode, after costs (`data/validation/dd_five_confirm_2026-11-15.md`):
  Quantman exact on 3m: 565 trades, option net +1,33,802, PF 1.39, max DD 21,591, loss streak 9, every year positive
  (2022 +28,443, 2023 +16,207, 2024 +18,441, 2025 +67,072, 2026 H1 +3,640). Without the premium stop: +1,03,194, max DD
  39,577. On 5m: +1,04,171, max DD 33,094. The video's plain version on 5m ATM: -40,666.
- Slot 5 now runs exactly that (paper_slots.json; the Paper panel prefills it). Tests: `tests/test_quantman_variant.py`,
  more in `tests/test_bt_dd_five_confirm.py`, a paper trailing test in `tests/test_paper_exits.py` (which also expected
  4 slots: fixed). No new test failures against the previous commit in this container (fastapi / duckdb tests could not
  run here); run `npm test` on the Mac before 09:00 Monday.

- Puts (15 Nov): the same Quantman rules on puts lost money in the backtest (3m, PE only: 567 trades, option net
  -37,026, PF 0.91, max DD 57,571; CE + PE together: +96,776, PF 1.13, max DD 43,220; CE only +1,33,802). By the user's
  choice slot 5 stays calls only and a new slot 6 runs puts only, to test the bearish side live
  (`data/validation/dd_five_confirm_pe_2026-11-15.md`). The desk has 6 slots now.
- Order helper for slots 5 and 6 (as slot 3's): a table with BUY CE/PE, strike, paper entry, lots, the current (trailing)
  stop and "no target", plus the copy fields. `contractParts` reads the strike and kind from the contract symbol.


## 16 Nov 2026 - Daily close (Mon)

Backend pid 55496 from 08:52:48 (hand / recovered after a messy launchd morning — see Automatic start) still listening
on :8000 at 17:05; `session-stop` at 16:35 logged "no session backend" and did not SIGINT it. Slots 1–5 (and slot 6)
warm 500 bars; slots 1–4 closed 75 5m bars, slot 5 closed 125 3m bars; 0 incomplete / late / given-up. Every signal and
trade `live`. Settings unchanged. Nifty opened 25206.15, high 25337.60, low 25172.10, was 25220.05 at the 15:15
square-off and closed 25291.10 (day range 165.5 points). Expiry 17 Nov (DTE 1), lot 65. Feed live 08:55–15:40, then
15:50–16:00; 16:10 off. No reconnect warnings in the day log. Slot 6 (puts-only DD) had 0 trades — not expanded below.

Trades (17 Nov expiry, 1 lot of 65; paper / backtest where compared):
- Slot 1 (Log XZ): 10:45 sell → fill 10:51 at Nifty 25202.25, 25200 PE 96.60 / 97.10; reverse 11:16 at 25226.35, 80.00 /
  80.35; net −1,139.02 / −1,148.82. 11:10 buy → 11:16 at 25226.35, 25250 CE 90.20 / 89.90; reverse 11:26 at 25215.50,
  84.75 / 85.15; net −414.67 / −369.22. 11:20 sell → 11:26 at 25215.50, 25200 PE 84.75 / 84.35; reverse 11:41 at
  25227.25, 77.75 / 77.45; net −514.40 / −507.84. 11:35 buy → 11:41 at 25227.25, 25250 CE 85.75 / 85.50; reverse 11:56
  at 25235.10, 88.80 / 88.85; net +137.44 / +156.96. 11:50 sell → 11:56 at 25235.10, 25250 PE 95.50 / 95.50; reverse
  12:06 at 25252.45, 87.30 / 87.30; net −593.91 / −593.91. 12:00 buy → 12:06 at 25252.45, 25250 CE 95.30 / 95.55;
  reverse 13:41 at 25251.00, 91.15 / 91.15; net −331.14 / −347.40. 13:35 sell → 13:41 at 25251.00, 25250 PE 83.00 /
  83.35; square-off 15:15 at 25217.35, 93.00 / 92.95; net +588.74 / +562.75. All legs real quotes. No stop/target
  levels (reversal exits).
- Slot 2 (Price Channel 20): 09:35 buy stop 25310.75, filled 09:45:25 at Nifty 25311.15, 25300 CE 114.40 / 113.03;
  reverse 13:36:18 at 25230.65, 61.75 / 60.65; net −3,480.51 / −3,462.50. 13:30 sell stop 25230.65, filled 13:36:18,
  25250 PE 92.00 / 93.40; square-off 15:15 at 25217.35, 93.00 / 92.95; net +3.49 / −90.80.
- Slot 3 (Log XZ, 1:2 premium): same entries as slot 1. 25200 PE stop 77.28 / 77.68, target 135.24 / 135.94; stop hit
  11:01:36 at Nifty 25236.75, exit 77.15 / 77.48; net −1,323.91 / −1,335.01, R −1.05 / −1.06. CE stop 72.16 / 71.92,
  target 126.28 / 125.86; reverse 11:26, −414.67 / −369.22, R −0.35 / −0.32. PE stop 67.80 / 67.48, target 118.65 /
  118.09; reverse 11:41, −514.40 / −507.84, R −0.47 / −0.46. CE stop 68.60 / 68.40, target 120.05 / 119.70; reverse
  11:56, +137.44 / +156.96, R +0.12 / +0.14. PE stop 76.40 / 76.40, target 133.70 / 133.70; reverse 12:06, −593.91 /
  −593.91, R −0.48 / −0.48. CE stop 76.24 / 76.44, target 133.42 / 133.77; target 12:10:13 at Nifty 25295.00, exit
  136.00 / 133.57; net +2,578.52 / +2,404.63, R +2.08 / +1.94. PE stop 66.40 / 66.68, target 116.20 / 116.69; paper
  target 13:54 at Nifty 25200.65, exit 114.00 (tick), net +1,951.13, R +1.81; shadow at 13:53 would have filled 116.20
  (bar high 116.75), shadow net +2,093.86 (diff +142.73 vs paper). Backtest exit 13:53 at 116.49, net +2,089.92, R
  +1.93.
- Slot 4 (Price Channel 20, 1:2 premium): same entries as slot 2. CE stop 91.52 / 90.42, target 160.16 / 158.24; stop
  10:24:17 at Nifty 25277.30, exit 91.50 / 90.22; net −1,550.47 / −1,544.15, R −1.04 / −1.05. PE stop 73.60 / 74.72,
  target 128.80 / 130.76; target 14:03:59 at Nifty 25176.70, exit 130.30 / 130.56; net +2,423.35 / +2,349.16, R +2.03
  / +1.94.
- Slot 5 (DD 5-Confirmation Quantman, 3m, long_only, strike_premium ~250, premium_trail_10) — **first live day**:
  09:18 buy → fill 09:22 at Nifty 25266.55, 25050 CE entry 262.35 modelled / 262.05; trail stop 236.12 / 235.85 (no
  fixed target); stop 09:22:54 at Nifty 25240.95, exit 236.00 / 235.65; net −1,797.09 / −1,800.29, R −1.05 / −1.06.
  One modelled entry leg. Paper eod_check: 1/1 live vs backtest trades, 0 differences, 0 fill-driven, 0 exchange-only
  — **paper matches backtest for today** (same signal, contract, stop exit; ~₹3 net gap from modelled vs tape premium).
- Today: slot 1 −2,266.96 (7 trades, 2 wins; reversal 6, square-off 1) / bt −2,247.48; slot 2 −3,477.02 (2, 1;
  reversal 1, square-off 1) / bt −3,553.30; slot 3 +1,820.20 (7, 3; target 2, stop 1, reversal 4) / bt +1,845.53;
  slot 4 +872.88 (2, 1; target 1, stop 1) / bt +805.01; slot 5 −1,797.09 (1, 0; stop 1) / bt −1,800.29.
- Running (live days 8, 9, 12 Oct, 2–6 + 9 + 11–13 + 16 Nov; target/stop/reversal/square-off; **13 Nov** was a live
  day with day files but no prior close note — nets −5,739.06 / −4,466.56 / −4,016.60 / −2,455.43 for slots 1–4):
  slot 1 +31,757.26 (41 trades, 18 wins; 0/0/29/12), slot 2 +33,717.12 (27, 13; 0/0/14/13), slot 3 +14,913.10 (40, 17;
  12/12/13/3), slot 4 +9,938.94 (26, 12; 8/8/5/5), slot 5 −1,797.09 (1, 0; 0/1/0/0; from today only). Shadow
  difference (shadow net − paper net): slot 3 +120.68 (4 shadows; +142.73 today), slot 4 −117.43 (1, unchanged), all
  +3.25 (5). Vacation backtest (13–30 Oct) still excluded.
- Live vs backtest (end-of-day check; real / fill-driven / exchange-only): slots 2–5 wrote eod_check at 15:45 —
  2/2, 7/7, 2/2, 1/1 trades; each 0 differences, 0 fill-driven; slot 3 has **1 exchange-only** (25250 PE target: bar
  13:53 high 116.75 crossed paper target 116.20 with no feed tick; paper exited 13:54 at 114.00, shadow/backtest
  13:53). **Slot 1 day file has no `eod_check`** (file mtime 15:30; slots 2–6 updated 15:45) — offline recompute:
  7/7 same signals and exit times, premium-only gaps (real quote vs option bar) → treat as fill-driven, no
  exchange-only, no structural mismatch. Ask before patching why slot 1 skipped reconcile_check.
- Spreads 16 Nov, ATM, DTE 1: median 0.20 / p90 0.30; one-side 1-lot fill 0.10 (both), round trip ≈ ₹13.00. Since
  6 Oct (15 days: DTE 0, 3–4, 2, 1, 1, 0, 3–4, 2, 1, 1, 0, 3–4, 3–4, 2, 1): mean one-side 0.143, round trip ₹18.63.
  Paper's own legs today: ~0.11 (slot 1), ~0.12 (slots 2–3), 0.125 (slot 4), 0.20 (slot 5 modelled). Spread depth
  ~44.8k ATM snapshots in the day report.
- Reconcile: 16 Nov `intraday_reconciled` (Nifty, VIX 0 differences; 61471 1 difference, the 09:15 volume 114,465 vs
  119,080; 16 expected). Option capture 15:45: 17 Nov expiry, 15 strikes, 30 stored, 0 empty, 0 failed. Spread report
  written. Paper eod_check written for slots 2–6 only (slot 1 missing — above).
- Health: one trading backend from 08:52 (pid 55496) through the session; feed as above; 0 option-cap refusals with
  all six slots subscribed. No late / incomplete / given-up paper bars. Session gate: listed trading day. Snapshot
  08:30 saved. `session-stop` did not clear :8000 (still up at close report time).
- Automatic start: launchd `session-start` from 08:40 looped all day on "backend on :8000 started on an unknown day"
  → stop failed → "port still listening, not starting a second backend" (exit 1 → retry every minute through 15:30).
  Each attempt also spawned `paper-autostart` (hence "already running" lines until ~15:29). Actual session process
  appeared at 08:52:48 (pid 55496); feed live 08:55. Paper slots POSTed by hand ~08:46 (early, against a prior
  listener) and again 08:53:56 / 08:54:00 for slots 5–6 (`start_source: hand` on all day files). Autostart at 09:16
  found all six already running. **Broken enough to ask before fixing:** (1) session_start_guard "unknown day" when
  something listens on :8000 without a matching `app.serve` pid / parseable lstart; (2) session-stop not owning that
  process; (3) slot 1 missing eod_check after option capture.


## 16 Nov 2026 (evening) - Slot 5 subscription, ownership file, slot 1 eod_check

- **Slot 5 modelled fill:** `prepare()` only pre-subscribed ATM CE/PE. Slot 5 uses `strike_premium=250`, so it
  bought 25050 CE, which was not on the feed until after the fill (`held_keys`). Entry used the model. Fix:
  `prepare(spot, now_ms)` also wants the strike-by-premium contract for LONG and SHORT. Tests:
  `tests/test_paper_subscriptions.py` (5 slots on the feed; strike_premium wanted before fill).
- **Slot 1 missing eod_check:** live file stayed at 15:30; eod was written to `data/paper/replay/2026-11-16.json`
  (`start_source: auto`, `ended_by: replay finished`) because a post-close auto-start flipped the runner to
  replay and `reconcile_check` saved via `save_dir`. Fix: `reconcile_check` always `_load_ended` from the live
  file and forces `source=live` for that write. `paper_autostart` refuses to POST after give_up or after 15:30.
  Reran the check for 16 Nov into the live file: 7/7, 0 differences / fill-driven / exchange-only.
- **Backend ownership:** `data/live-state/backend.ownership` (pid + IST start date) written on app lifespan start,
  cleared on shutdown. `session_start_guard` and `scripts/session_stop` (launchd 16:35) prefer it over pgrep so a
  hand-started or oddly-named process is still recognised. Tests: `tests/test_backend_ownership.py`.
- Slot 5 exit rule / "DD Quantman" naming: **not changed** — waiting on the user's reply (see chat).


## 16 Nov 2026 (evening) - DD Quantman exit-rule comparison (slots 5–6 unchanged)

- Slots 5–6 left exactly as configured (`premium_trail_10`, strike_premium 250, etc.).
- Script `backend/scripts/dd_five_exit_compare.py`: dd_five_confirm 3m, real premiums, live timing, slippage 0.2;
  long_only (slot 5) and short_only (slot 6); variants **a** trail10, **b** Supertrend only, **c** premium stop 20% /
  no target. Report: `data/validation/dd_five_exit_compare_2026-11-16.md`.
- Research 2022-01-03..2026-06-30 (excl. holdout): S5 a/b/c net ₹159,724 / 134,982 / 137,961 (565 trades; DD
  25k / 43k / 42k; ≤2m exits 11 / 1.9%; top-5 share 52% / 62% / 61%). S6 a/b/c net −11,567 / −28,014 / −9,580
  (567 trades). Trail10 wins on long net and DD; stop20 close second; ST-only weakest on long net/DD.
- Option-history research 2024-10-03..2026-06-30: S5 a +86,438; S6 a +11,511 (trail10 flips short to positive in
  this window).
- Forward 2026-10-02..2026-11-13: S5 a/b/c +29,107 / +28,628 / +28,711 (19 trades); S6 a/b/c −11,003 / −6,279 /
  −936 (9 trades; trail10 0% wins). ≤2m exits: 0 on forward.


## 16 Nov 2026 (evening) - S5 long trail10 follow-up (slot unchanged)

- Slot 5 left as configured. Script `backend/scripts/dd_five_s5_followup.py`; report
  `data/validation/dd_five_s5_followup_2026-11-16.md`. No backend started.
- **Real-premium window** 2024-10-03..2026-06-30: 186 trades, win 34.4%, net ₹86,438, max DD ₹25,367;
  real fills 368 / modelled 4 (per-leg entry+exit sources).
- **Year/month** research 2022-01-03..2026-06-30: year nets 2022 ₹31,975 / 2023 ₹20,017 / 2024 ₹12,052 /
  2025 ₹87,438 / 2026 ₹8,242; **25 of 54 months losing**.
- **Leave top-N:** research full ₹159,724 → without top5 ₹76,054 / top10 ₹29,111; real-prem ₹86,438 →
  ₹7,133 / −₹36,921; forward ₹29,107 → −₹3,253 / −₹10,632.
- **Split-half** (mid 2024-04-01): first 310 trades, win 41.9%, net ₹63,418, DD ₹11,047; second 255,
  win 32.9%, net ₹96,306, DD ₹25,367.
- **Sensitivity** (report only; strike 200/250/300 × trail 8/10/12%): baseline 250/10% net ₹159,724.
  Axis ±20%: strike 200 −15.9%, strike 300 +3.1%, trail 8% +3.6%, trail 12% −23.6%. **Plateau with soft
  edge** (trail 12% softens; not a cliff). Slot stays at 250 / 10%.


## 16 Nov 2026 (night) - SpringPad EMA 20/50 + pivot R1/S1 port (backtest only)

- New strategy `ema_pivot_pullback` (`backend/app/strategies/ema_pivot_pullback.py`): EMA cross sets trend
  only; ready after close beyond both EMAs; pullback touch of fast EMA; later confirm beyond both + close
  > R1 / < S1 (classic pivots from `DailyTracker`); stop = slow EMA (re-armed each bar), target = 3× initial
  risk; EXIT on opposite cross; entries 09:20–14:30, max 4/day; engine square-off 15:15. **No paper slot.**
- Tests first: `tests/test_bt_ema_pivot_pullback.py` + registered in `tests/test_bt_lookahead.py` (passes).
  Catalog entry for backtest UI only.
- Script `backend/scripts/ema_pivot_pullback_backtest.py`; report
  `data/validation/ema_pivot_pullback_2026-11-16.md`. 5m options, live timing, slippage 0.2, ATM and ITM1.
- **Research** 2022-01-03..2026-06-30: EMP-ATM-both −₹38,449 (912, DD 109k); EMP-ATM-long −₹43,011 vs
  **S5-QM-long +₹159,724** (565, DD 25k). Shorts slightly positive (ATM +4.6k / ITM1 +20.6k).
- **Real-prem** 2024-10-03..2026-06-30: EMP-ATM-both +₹26,579; EMP-ATM-long −₹8,367 vs S5 +₹86,438.
  Shorts carry the window (ATM +35k / ITM1 +44k).
- **Forward** 2026-10-02..2026-11-16: EMP-ATM-long +₹8,925 (14) vs S5 +₹27,307 (20). Avg hold ~100–120 min
  (EMP) vs ~72–74 (S5). Exits mostly stop (dyn 50 EMA), then square-off, then target.
- **Sensitivity** ±20% EMA lengths / RR (research ATM): lengthening to 24/60 is a **cliff** (net −95k to
  −125k vs baseline −38k); RR ±20% milder. No slot added; no backend started.


## 16 Nov 2026 (night) - Paper UI: compact panel + Paper dashboard tab

- Frontend only. Compact Paper side panel (~360px): master ON/OFF, sounds/volume, today summary, live
  cards for active slots **2/4/5/6** (1 and 3 Log XZ retired — history note only), “Open Paper dashboard →”.
- New main tab **Chart | Options | Paper**: full dashboard with KPIs, slot cards, equity curve (LWC),
  daily P&L, filterable/sortable/resizable trades + CSV, collapsible Details (params, shadow, start source,
  sound tests). Tab + filters in localStorage (try/catch). Offline → “backend offline”.
- Tests: `PaperPanel.test.tsx`, `PaperDashboard.test.tsx`, `dashboard.test.ts`, `slots.test.ts`; full
  frontend suite 427 passed; typecheck clean. Screenshots under `docs/screenshots/paper-redesign/`.
- Missing from APIs (shown —): live option LTP/bid premium; separate `trail` exit reason (trails → stop).
  No backend / paper slots / strategies changed.

## 17 Nov 2026 — Fix: First Hour Box froze live chart updates

- Root cause: `liveView` sent client-only `first_hour_box` to the WS; backend rejected the whole view, so
  after reconnect `c.view` stayed unset and bar pushes stopped. Unguarded FHB `setMarkers`/`setBoxes`
  on every tick compounded the freeze; toggling FHB off could not restore the corrupted live path.
- Fix (frontend): strip `CLIENT_ONLY_INDICATORS` from `liveView`; candle `update`/`setData` runs in its
  own effect before isolated FHB try/catch updates; throttle FHB recompute ≤1/s; snap markers to series
  times; `LiveClient.reconnect` + `resyncTip`; 15s market-hours stale pill + reconnect/refetch;
  focus/visible/online resync (10s cooldown); countdown shows “waiting for data” when stale.
- Tests: liveView filter, snapMarkers, client reconnect, fhbLive boundary/toggle/forming/locked/silent;
  also aligned two stale backend assertions (6 paper slots; Upstox `option_*` read methods).
- Full suite + typecheck pass. No backend/strategy/slot changes; backend not started.

## 17 Nov 2026 (night) — GOLD TREND GT9/GT2/GT14 research port (no paper slot)

- Port from AurumBoss `research/goldtrend_book.py` + `goldtrend6.py` (EA RMA/EMA/Supertrend maths).
  Catalog-only: `gold_trend_9` (20m Ichimoku+15m ST+CPR+RSI), `gold_trend_2` (30m ST+15m ST+RSI),
  `gold_trend_14` (20m MACD+EMA200+daily trend+day open). 5m feed, 09:15-anchored HTF bars,
  live timing, stop k×ATR, no target, last_entry 14:30, square-off 15:15, warmup 300 bars / 25 days.
- Script `scripts/gold_trend_backtest.py`: ATM / QM250 / QM250+trail10; long/short on QM250; vs S5-QM-long;
  yearly; −top10; sensitivity; holdout only if gates pass.
- **Result: no candidate passed.** Closest: GT14-QM250-orig research +₹35.5k / real-prem +₹17.7k but
  PF 1.09 (<1.25) and −top10 deeply negative; GT14 short PF 1.33 but n=52 and −top10 fails.
  GT14 ±20% MACD lengths is a **cliff**. S5-QM-long research +₹159.7k / real-prem +₹86.4k.
  Holdout not run. Report under `data/validation/gold_trend_2026-11-17.md` (untracked).
- No paper slot; slots 2/4/5/6 untouched; backend not started.

## 17 Nov 2026 (night) — S5-QM-long edge diagnosis (slot 5 unchanged)

- Script `scripts/s5_edge_diagnosis.py`: factor tables (hour, weekday, expiry, VIX, ADX15m,
  15m ST agree, gap ±0.3%, minutes-to-+5% premium) on research + real-prem; ≤3 change tests;
  holdout for the best accepted. Report `data/validation/s5_edge_diagnosis_2026-11-17.md`.
- **Losing both windows:** hour **10–11**; premium **no_hit_30** (real tape). Tue / ADX_mid hurt
  real-prem only. Day-type via ADX terciles (market-view history too sparse).
- **Changes:** `skip_hour_10-11` ACCEPTED (research PF 1.47→1.51, DD 25.4k→19.3k; real-prem
  1.57→1.65, same DD cut; kept 89–94%). `timestop_5pct_20m` rejected (PF down both windows).
- **Holdout** with skip_hour_10-11: no 10–11 entries → identical to baseline (−₹1.7k, n=25).
- Slot 5 / paper slots not modified; backend not started.

## 21 Nov 2026 — Sensex ATM straddle: expiry + stale null-cache fix

Root cause (Fri 20 Nov): day file `data/market-view/sensex/2026-11-20.json` written at
**08:43 IST** with `expected_move: null`, then served all market day (polls used
`refresh=false`). Expiry was blindly `contracts[0]` with no BSE roll / instruments list.

- `nearest_sensex_expiry`: keep today during session; after 15:30 IST on expiry day → next.
- Expiries from BSE instruments ∩ Upstox contracts; chain fetch retries with backoff; HTTP
  status/body logged redacted; view field `expected_move_reason` (e.g. `no chain for expiry
  X: HTTP 400` / `ATM quotes unavailable…`).
- Route treats null-straddle cache as stale so polls rebuild once quotes appear.
- Panel shows the reason instead of generic "Unavailable (no option chain)".
- Nifty / paper untouched. Suites + typecheck green; backend not started; `data/` not committed.

## 18 Nov 2026 — Phase 2: live Pine alerts with sound (Nifty + Sensex)

Client-only PineTS live alerts. Paste v5/v6 → Accept → **Run live (NIFTY|SENSEX)** →
BUY/SELL/EXIT markers on closed candles + distinct buy/sell/exit sounds + browser
notifications + Alerts log. Max 5 scripts; Web Worker; never on the live WS view.

- **Reuse:** Pine panel Accept/Plot; `paper/sounds.ts` unlock + volume (paper still plays
  entry/exit only — buy/sell added beside them); ChartView markers; futures-volume VWAP notice.
- **Closed bars:** ChartView emits AFTER `series.update` via `queueMicrotask` (`pine/closedBars.ts`).
- **Compat:** IST `time`/`input.session`; `request.security` same-symbol HTF (rewrites empty
  `syminfo.tickerid`); `ta.vwap` injects futures volume when index volume is 0; unsupported
  calls show `line N: <call> not supported`; lookahead_on without `[1]` / `barstate.isrealtime` /
  `varip` → may-repaint warning.
- **Supported (min):** ta.ema/sma/rsi/atr/dmi/crossover/crossunder/highest/lowest/vwap,
  timeframe.change/period, barstate.isconfirmed, var/`:=`, time, input.session, request.security,
  plotshape/plotchar/plot, alert/alertcondition, strategy.entry/close/close_all/exit,
  strategy.position_size, strategy.closedtrades(.profit).
- **Not supported (surfaced):** request.security_lower_tf, request.seed, ticker.modify,
  strategy.order, runtime.error, array json helpers — plus any PineTS runtime error string.
- **Tests:** fixture `nifty_ema_9_21_pro.pine` e2e BUY CE/PE + dedupe + tip exclusion; closed-bar
  isolation; paper entry/exit sound snapshot unchanged. Backend + frontend suites + typecheck green.
  Paper slots / strategies / backtest / backend pine untouched. Backend not started.

## 18 Nov 2026 — Restore holdout peeks + isolate worker-parity sqlite

- Local `data/backtests.sqlite` holdout_peeks restored to **2** (2026-07-01..2026-10-01,
  created_at 2026-11-17T21:45:04 / 21:46:12 IST) with notes for the S5 diagnosis peeks
  cleared during 8e0405c. `data/` not committed.
- `test_worker_parity` six-runs uses `tmp_path` RunStore (monkeypatch); never reads/writes
  production peeks. Autouse conftest guard raises `RealDataWriteError` on RunStore mutations
  under real `data/`.

## 18 Nov 2026 — Sensex ATM straddle fix (market view)

- Bug: Sensex view used structure `prev_close` for ATM → 82,500 when spot was 82,031.80.
- Fix: ATM from latest index price (chain underlying spot, else last 1m close); step 100;
  CE+PE mid preferred over LTP; nearest weekly expiry shown. Nifty market view uses VIX range
  (no ATM) — unchanged. Paper slots untouched.

## 18 Nov 2026 — Phase 1 SENSEX data + SENSEX tab (Nifty slots untouched)

- Instruments: BSE master snapshot beside NSE (`BSE.json.gz`); Sensex index `BSE_INDEX|SENSEX`,
  BSE_FO futures/options; `DIR_ALIASES` → `SENSEX`; keys in `settings` + `GET /api/config/charts`.
- History: backfill `data/candles/SENSEX/1m.parquet` — **451,648** 1m bars,
  **2022-01-03 09:15 → 2026-11-18 15:29 IST** (Upstox as far as allowed); front Sensex future for volume.
- Live: Sensex (+ future) on the same feed; chart cap still 12 (Nifty/VIX first); option cap 40 unchanged;
  hub multi-view so Nifty + Sensex bar pushes run concurrently.
- UI: top tab **SENSEX** (Chart | Options | Paper | SENSEX); isolated chart/indicator/replay stores;
  market view CPR/pivots + ATM-straddle EM; AI analyse; SectionBoundary; Nifty chart CSS-hidden not unmounted.
- Tests: `tests/test_sensex.py` + controls/liveStore; typecheck clean; full suite (worker parity flake
  cleared on retry). Paper slots 2/4/5/6, GEX, options, backtests unchanged. Backend not started.
  `data/` and `.env` not committed.

## 21 Nov 2026 — SENSEX options research (no paper slot; Nifty slots untouched)

- Platform: options mode allows **SENSEX**; Friday weekly calendar (`expiry_rules_sensex.json`);
  lot **20** from 2022-01-01; execute uses Sensex calendar/lots, forces modelled premiums
  (no `SENSEX_*.parquet`), India VIX IV proxy, Nifty BS calibration, Upstox costs (BSE exchange %
  unverified). `LIVE_TRADING` false; backend not started.
- Scale: `strike_premium` **800** (Nifty ₹250 × ~3.28 spot); slippage **0.65** (0.2 × 800/250);
  live timing; strike at fill; delta-adjusted stops.
- Windows: dev 2022-01-03..2024-12-31; OOS 2025-01-01..2026-06-30 (holdout 2026-07-01..2026-10-01
  excluded); forward 2026-10-02..2026-11-20 informational. Report:
  `data/validation/sensex_research_2026-11-21.md` (data/ untracked).
- Runs: slots PC20 / PC20+premium_1to2 / S5 long / S6 short at P800; EMP, MS/ES 15m raw + 5m conf,
  GT9 at ATM×P800 × orig×trail10. **Premiums: modelled every window.**
- Gates (positive both, OOS PF≥1.25, ≥100 OOS trades, survives −top10, no ±20% cliff): **none passed**.
  Closest: **S5_long** Sensex — dev +93.6k PF 1.33; OOS +50.2k PF 1.46 / 160 trades; fwd +17.7k;
  fails −top10 (−39.1k); ±20% premium no cliff. Vs Nifty S5-QM-long research +159.7k PF 1.47 /
  real-prem +86.4k PF 1.57.
- Note: modelled Sensex PC20 `premium_1to2` never fires before channel reverse (identical to bare
  PC20); `premium_trail_10` does. Script: `backend/scripts/sensex_research_suite.py`.

## 21 Nov 2026 — Paper slot 7: SENSEX DD Quantman long (slots 2/4/5/6 unchanged)

- Desk `SLOTS` → 1–7; slot 7 autostarts at 09:16 with `dd_five_confirm` long_only / use_wr /
  premium_trail_10 / last_entry 15:10 / max 10/day, `symbol=SENSEX`, `strike_premium=800`,
  `slippage_points=0.65` (research scale). Friday weeklies + lot 20 from instruments; Upstox cost
  table (BSE exchange % still NSE-derived / unverified).
- Per-slot chart symbol: Sensex sessions get Sensex index bars/ticks + `BSE_FO|` option ticks;
  Nifty slots unchanged. `prepare()` pre-subscribes strike_premium CE/PE (same fix as slot 5).
  Option-key order: held → ATM with **NSE_FO before BSE_FO** → spread; OPTION_CAP stays 40.
- EOD check per slot symbol; Sensex check slip 0.65; Sensex option capture → `SENSEX_*.parquet`
  when Sensex index bars exist (else modelled). Quotes the slot sees still go through QuoteBook /
  tick ranges. LIVE_TRADING false; backend not started; slots 2/4/5/6 configs untouched.
- UI: ACTIVE includes 7 (“SENSEX DD CE”), panel + dashboard card + trailing OrderHelper; alerts;
  Sensex chart shows slot-7 markers. Tests + full backend suite + frontend paper tests + typecheck.

## 21 Nov 2026 — Phase C sanity (random null / direction / cost share)

- **Random bug:** Phase C v1 sign-shuffled *net* (costs flipped sign). Fixed to
  `±gross − same charges` (slip already in fills/gross). DEV dry symbols: HDFCBANK gross
  pctile 90 (broken net-flip was 30); BANKNIFTY gross 100 (broken 0). No-edge ≈ 50th on gross.
- **Direction:** NIFTY dd_five_long `index` vs `index_future` 1-unit zero-cost 2022-01..2024-12:
  277 trades, 0 mismatches, points 3342.9 both. Unit test: short cover lower → +PnL.
- **Cost share (sample 3 symbols DEV):** costs often ≈ gross R (e.g. dd_five_long @₹300
  gross R 0.59 / cost R 0.57). Report: `data/validation/phase_c_sanity_2026-11-21.md` (untracked).
- Re-ran Phase C suite with fixed random null; gate PASS/FAIL unchanged (still 0 passers).

## 21 Nov 2026 — Phase C: stock/BankNifty research suite (research only; no slots)

- **STEP 0 sizing:** over-notional no longer skips — `RiskSizing` caps at `floor(cap/price)`
  (risk below target); skip only if qty &lt; 1. Stats: capped count + avg actual risk on the run.
  Dry-run dd_five long DEV: HDFCBANK 251 trades (245 capped, avg risk ≈₹152), RELIANCE 244
  (237, ≈₹156), BANKNIFTY 293 (287, ≈₹78) after research **1-unit** futures sizing (exchange
  FUT lot 30 × spot ≫ ₹75k notional — a real lot cannot fit under the cap).
- **Universe run:** `scripts/phase_c_research_suite.py` — research_universe_v1 (29 equities +
  BANKNIFTY index_future costs), 8 strategies × risk ₹300/₹600, DEV 2022-01..2024-12 /
  OOS 2025-01..2026-06-30. Holdout 2026-07-01..2026-10-01 **not opened** (0 gate passers).
- **Gates:** all strategies FAIL (breadth 0–3.3%; WF portfolios negative both windows; random
  sign-shuffle percentile ≪ 95%). Report: `data/validation/phase_c_research_2026-11-21.md`
  (+ JSON; untracked). Nifty index_option regression lock + paper slots untouched.
- No live/backend start; `LIVE_TRADING` false; `data/` / `.env` not committed.

## 21 Nov 2026 — Phase B: stock/futures backtest mode (research only; no slots)

- **Step 0:** Upstox 1m is already split/bonus-adjusted (KOTAKBANK 1:5 ex 2026-01-14: raw
  overnight −1.45%, not −80%). Set all research `1m_adj == 1m`; ledger records why.
  ADANIENT Feb 2023 and INDUSINDBK 2025-03-11 labelled real price events (no adjust).
  Expired BankNifty FUT API works from **2024-10-01** only — not backfilled (dry-run uses index).
  Notes: `app/research/data/phase_a_price_notes.json`.
- **Modes:** `index_option` (=`options`, unchanged), `equity_intraday`, `stock_future`,
  `index_future`, `index`. Dated cost tables from Upstox brokerage page (retrieved 2026-11-21),
  all UNVERIFIED: `cost_rates_equity_intraday.json`, `cost_rates_futures.json`.
- **Sizing:** fixed ₹ risk (default 300) / stop distance; futures lot multiples; skip qty&lt;1 or
  notional &gt; ₹75k. Slippage in ticks (default 1 × tick). Square-off 15:15, live timing.
- **Strategies:** price_action gains optional `level_atr`/`max_width_atr`/`*_pct` (Nifty points
  defaults unchanged). GT already ATR; dd_five / ema_pivot / channel scale-free or tick-based.
  Regression: Nifty options dd_five 2024-Q1 → 27 trades / net ₹10,826.42.
- **Dry-run:** `scripts/phase_b_dry_run.py` on HDFCBANK, RELIANCE, BANKNIFTY for 2022-01..2024-12
  only (report under `data/validation/`, untracked). No full universe / no 2025+.
- No paper/UI/live changes. `LIVE_TRADING` false; backend not started; `data/` / `.env` not committed.

## 21 Nov 2026 — Phase A: research_universe_v1 (BankNifty + 30 stocks; research only)

Research data only: no live subs, no UI, no paper slots, no engine changes. Backend not started.
`LIVE_TRADING` false. `data/` and `.env` not committed.

- **Universe** `backend/app/research/data/research_universe_v1.json` (`as_of` 2026-11-21,
  `history_from` 2022-01-03): BANKNIFTY index + front BankNifty FUT (volume) + 30 NSE equities.
  Resolve via `resolve_universe` against Upstox snapshot →
  `research_universe_v1_resolved.json`. **Unresolved (not substituted): TATAMOTORS**
  (post-demerger; no NSE_EQ trading_symbol). 31 resolved.
- **Instruments:** `BANKNIFTY_INDEX_KEY` + `DIR_ALIASES` → `BANKNIFTY`; NSE_FO allowlist adds
  BankNifty **FUT only** (options stay out).
- **Backfill:** `scripts/research_universe_backfill.py` reuses `sync_symbol` (28d windows,
  throttle + resume). ~452k 1m bars/equity · BANKNIFTY 452,341 · front FUT from listing
  (2026-08-31).
- **CA:** Upstox `/v2/fundamentals/{ISIN}/corporate-actions` → raw `1m.parquet` +
  `1m_adj.parquet` + `adjustments.json`. Splits/bonuses applied; dividends recorded only.
  API returns recent events only (KOTAKBANK 1:5 split 2026-01-14 applied).
- **Quality:** `data/validation/research_universe_v1_quality_2026-11-21.md` (untracked).
  Most equities 0 missing days; single-day holes BANKNIFTY/RELIANCE/ITC/HINDUNILVR.
  Split-jump flags: ADANIENT (4, Feb 2023) · INDUSINDBK (1, Mar 2025) — no matching CA in feed.
- Tests: `tests/test_research_universe.py` + client CA GET; full suites green
  (1801+1 skip backend · 476 frontend).

## 23 Nov 2026 — Stock Scanner tab (slot 8 paper book)

Paper only. No order route. Slots 1–7, GEX, the option chain, and the Sensex panel are unchanged. `LIVE_TRADING` stays false. `data/` and `.env` are not committed.

- **Universe** `backend/app/scanner/universes.json` (`as_of` 2026-11-21): Nifty 50 (50) and Nifty Bank (14), with sector. Unmapped names are skipped and shown. History is the existing 1-minute store (`scripts/scanner_backfill.py`, last ~90 calendar days). Five-minute bars are resampled at read time.
- **Setups** (switchable): ORB 15, flag, RSI 25/75, VWAP reclaim/reject, gap-and-go, gap-fill. Shared reject at or after 14:30 IST or reward:risk under 2. Context columns: day %, VWAP distance, relative volume, vs Nifty.
- **Plan and risk:** quantity from ₹500 max loss and ₹50,000 capital. Time Machine is 10,000 paths, seed `20261123`, GOOD / COIN FLIP / AVOID. Missing news is a warning, not a block. Slot 8 takes PASS signals and manages stop, target, break-even, and the 15:15 flat. Replay stays under `data/scanner/replay/`.
- **Feed:** scanner equity keys are appended after the chart (12) and options (40). `MAX_KEYS` is 160 so a full socket drops stocks before held options. One websocket.
- **Rank:** `python -m scripts.scanner_rank`. `scripts/launchd/install-scanner-rank.sh` schedules Saturday 10:00 IST and does not start uvicorn. A stale `rankings/latest.json` also refreshes on the next backend start outside pytest.
- **23 Nov, before the open:** the 23 Nifty 50 names that had no candle file are backfilled (all 50 map). A signal that is still untriggered at 14:30 ends as Expired. `scripts/scanner_replay_report.py` is scheduled for 16:15 IST and writes the last-20-session outcome report under `data/scanner/reports/`. Thresholds are unchanged.
- **23 Nov, after the close:** the scanner scan was stalling the shared interpreter (health replies paused up to 210s, and the Upstox feed dropped on that cadence). Scans now run on one scanner thread and yield when the event loop is more than 100 ms behind. The scanner tab polls one snapshot only while it is visible. The stale pill follows the Nifty tick, and a stop on the wrong side or tighter than 0.5% is skipped. Identical plans for one stock collapse to one.
- **UI:** Stock Scanner tab hides the Nifty chart the same way the other desks do. Detail chart is its own small 5-minute view.
- Tests: `tests/test_scanner_*.py` (55 with the key-cap checks) and frontend tab, sort, and settings tests.
- **23 Nov follow-up:** under 8 fires, history falls back to the whole universe (`history_source` stock or pooled). `max_open_positions` defaults to 1, beside `max_trades_per_day` 3. `auto_trade` defaults off and the settings toggle stays disabled until `data/scanner/replay/` has a finished file stamped `SCANNER_CODE_VERSION`. Live switch left off.

## 23 Nov 2026 — Phase C on the scanner setups (research only)

Slot 8 and auto-take were not touched. `LIVE_TRADING` stays false. The holdout was not opened. `data/` is not committed.

- Setups `vwap_cross`, `gap_fill`, `orb15` as scanner code `2026-11-23.2`: stop on the correct side, minimum stop 0.5% of price, same-day duplicate plans merged. Phase C gate unchanged: equity_intraday costs, ₹300 and ₹600, ₹75k cap (quantity capped), live timing, square-off 15:15, entries before 14:30. DEV 2022-01-03..2024-12-31, OOS 2025-01-01..2026-06-30.
- Universe in the gate: the 29 resolved research equities (bars in both windows). TATAMOTORS stays unresolved. The 23 Nifty 50 names backfilled today have no bars inside DEV or OOS, so those files were not read.
- **None passed.** Costs are about 0.12–0.21R against a gross R near zero. Closest: gap_fill at ₹600, breadth 17% (ASIANPAINT, BAJFINANCE, ITC, SUNPHARMA, TITAN), walk-forward DEV +3.2k and OOS −2.1k PF 0.80. Report: `data/validation/phase_c_scanner_setups_2026-11-23.md`.
- The scanner's positive mark is GOOD, not BUY. No taken trade was marked GOOD. COIN FLIP lost less than AVOID on vwap_cross (both risks) and on gap_fill at ₹300. It did not on gap_fill at ₹600 or on orb15.

## 23 Nov 2026 — Expiry Straddle 0920 (paper slot 9)

Paper only. Slots 1–8 are unchanged. `LIVE_TRADING` stays false.

- Slot 9 runs `ExpiryStraddle`. Daily auto-start posts it at 09:16 with slots 1–7. `is_expiry` comes from the default calendar. Size is one lot from `lot_sizes.json`. A day that is not a Nifty weekly expiry is saved as `no_trade` and subscribes to nothing.
- On an expiry day, 09:20–09:21:59 takes the Nifty spot, picks the ATM strike, resolves that week's CE and PE from the instrument master, and subscribes both on the existing feed (held tier, one connection). Each tick of those keys updates the leg. At 15:15 the open legs are bought back at the last LTP, retried each minute until the book is `done`. A clock after 09:21:59 with no entry is `missed_entry`.
- The day file is `data/paper/slot9/<day>.json` (the book's `to_dict()`). A restart loads it with `from_dict`.
- Tests: `tests/test_expiry_straddle_slot.py` (fake feed, no socket) and `tests/test_expiry_straddle.py`.
- The Paper side panel shows slot 9 on its own card: book status, spot, strike, each leg, net / gross / charges from `summary(app_cost_fn(day))`, and that ISO week's totals. Research line: build PF 1.60, validate PF 2.20, forward PF 2.80. Slots 1–8 stay on their own cards.

## 25 Nov 2026 — Similar patterns (read-only context)

No signal, no slot, no order. `LIVE_TRADING` stays false. The holdout 2026-07-01..2026-10-01 is excluded from the walk-forward calls and from the match library. Cache lives under `data/similar/` and is not committed.

- Intraday windows that cross the overnight gap are dropped. The gap is not a feature. Only `normal` sessions are read, so muhurat, special, and weekend bars stay out.
- Walk-forward is a sampled numpy search: 10:15, 11:30, 13:15, and 14:15 IST, one process, 120s cap. It does not run on the live-feed loop.
- NIFTY 5m, window 30, 2,276 sample points, all evaluated, 11.2s, not capped. Hit rate vs the majority base rate: 5 candles 49.0% vs 51.7% (n=1,952); 10 candles 50.3% vs 51.2% (n=1,954); 20 candles 48.8% vs 50.5% (n=946). All three are no better than a coin flip.
- A 30-bar 15m window cannot sit inside one cash session (25 bars), so that window has no matches. The 15m study uses window 8. 3,414 sample points, all evaluated, 0.9s, not capped. 5 candles: 50.7% vs 51.6% (n=2,898), coin flip. 10 candles: 47.9% vs 51.2% (n=974), below the base rate. 20 candles: no forward stays inside the session (n=0).
- Similar days, NIFTY at 10:15, close above the open: hit 50.7% vs base 50.1% on 946 calls (1,136 sessions evaluated, 0.9s, not capped). No better than a coin flip. Each outcome line shows the match count and the all-day base rate. Verdict colour stays off when n is under 10.

## 25 Nov 2026 — Similar-pattern prediction log (record only)

No order, no slot, no signal. `LIVE_TRADING` stays false. The log under `data/similar/predictions/` is not committed.

- A background thread (not the live-feed loop) appends a snapshot at 09:30, 10:15, 11:15, 12:15, 13:15, and 14:15 IST for NIFTY, SENSEX, and BANKNIFTY, whether or not the panel is open. Similar candles are 15m, N=30, horizon 4 bars (1 hour). Similar days run at 09:30 and 10:15, horizon the session close. A line that is already saved is not rewritten.
- One cash session has 25 bars of 15m, so the N=30 snapshot window reaches into the previous session. The log records that. The panel's same-session rule is unchanged, and the overnight gap is still not a feature.
- Direction is up or down outside 45–55% of the matches, and none inside that band. The chart can show a green arrow, a red arrow, or a grey dot, labelled like "7/10 up", and the arrows toggle off.
- "See what happened next" steps through the next 5, then 10, then 20 candles, and only once those candles have closed.
- After 15:30, and again from the 16:35 session-stop before the backend is signalled, each prediction is marked hit or miss in a separate daily file: hypothetical index points in the called direction, and the 1-hour adverse move. Points have no costs.
- The review panel shows today's table and week, month, slot, and overall totals with none excluded and included. The plain verdict appears once there are 50 directional calls.

## 25 Nov 2026 — Similar days, magnitude instead of direction (offline)

No UI, no slot, no order. Holdout 2026-07-01..2026-10-01 stayed out of the queries and the match library. Same 20-neighbour sample as the similar-days walk, NIFTY only, 1,136 sessions. A call is useful only if it beats yesterday's range plus India VIX.

Trend day is the market view's realised rule: the close-to-open move is at least half the session range. Rest-of-day range is high−low after the clock. A first-hour break is any completed 30-minute close outside the 09:15 and 09:45 box.

- **09:30 rest-of-day range:** hit 58.4% vs majority base 51.8% on 560 calls (above the base rate). Baseline 62.0% on the same calls. Spearman 0.388 versus baseline 0.451. No better than the baseline.
- **10:15 rest-of-day range:** hit 59.6% vs base 52.7% on 520 calls (above the base rate). Baseline 62.5%. Spearman 0.377 versus 0.428. No better than the baseline.
- **Trend vs range:** 09:30 hit 46.7% vs base 50.2% on 897 calls (below the base rate). 10:15 hit 50.5% vs 51.9% on 916 calls (coin flip). Neither beats the baseline. Rank correlation is about zero.
- **First-hour break:** the outcome is yes on 86.6% of days, and the 20 neighbours say yes on every call (1,116 calls, both clocks). Hit rate equals that base rate. The baseline does the same. No better than a coin flip.

## 25 Nov 2026 — Swing Phase 1: universe and daily bars (research only)

No UI, no slot, no order. A separate worker (`python -m scripts.swing_phase1`) wrote `data/candles_daily/`. That directory is not committed. `LIVE_TRADING` stays false.

- Universe `swing_universe_v1` as of 2026-11-25: current Nifty 500, tagged large (Nifty 50 + Next 50, 100), mid (Midcap 150, 150), small (Smallcap 250, 250). Plus Nifty 50, Nifty 500, Midcap 150, Smallcap 250, and 18 sector indices. All 22 index keys were on the Upstox snapshot.
- Survivorship: NSE publishes today's constituent CSV, not a 2015-present membership tape, so stocks that left or were delisted since 2015 could not be named and none were added. Of the 500 names on today's list, 0 were missing from Upstox (5 are BE or REIT series, not the EQ type the live index keeps). That 0 is not the count of departed names. The departed count is unknown.
- Daily bars 2015-01-01 through the last print Upstox returned (2026-11-23). 2026-11-24 is an NSE holiday. 2026-11-25 was not in the historical response yet; the open tail is left uncovered so the next run asks again. Two decade windows, resumable. Kotak 1:5 ex 2026-01-14 closes 426.50 then 421.00, the same already-adjusted result as Phase A, so `daily_adj` is a copy of `daily`.
- Filters are point-in-time: 20-day average turnover at least ₹5 crore, close at least ₹50, first stored bar at least a year earlier. No ASM/GSM history (today's list is not copied backwards). A current circuit-band file exists (3,616 rows) and is not stored as history.
- Missing weekdays use a holiday list that starts 2022-01-26, so earlier holidays count as missing. Median missing weekdays is 100 and the median largest gap is 5 days.

Stocks passing all three filters on the last session of the year:

| Year | As of | Large | Mid | Small |
|---:|---|---:|---:|---:|
| 2015 | 2015-12-31 | 0 | 0 | 0 |
| 2016 | 2016-12-30 | 71 | 62 | 45 |
| 2017 | 2017-12-29 | 78 | 80 | 85 |
| 2018 | 2018-12-31 | 77 | 73 | 57 |
| 2019 | 2019-12-31 | 79 | 74 | 62 |
| 2020 | 2020-12-31 | 82 | 98 | 105 |
| 2021 | 2021-12-31 | 87 | 104 | 123 |
| 2022 | 2022-12-30 | 91 | 118 | 152 |
| 2023 | 2023-12-29 | 93 | 123 | 190 |
| 2024 | 2024-12-31 | 94 | 131 | 203 |
| 2025 | 2025-12-31 | 95 | 138 | 217 |
| 2026 | 2026-11-23 | 98 | 145 | 231 |

## 26 Nov 2026 — Swing Phase 1b: bhavcopy universe (research only)

No UI, no slot, no order. A separate worker (`python -m scripts.swing_phase1b`) stored NSE cash bhavcopy under `data/bhavcopy/`. That directory is not committed. `LIVE_TRADING` stays false. The official archive answered; no mirror was used.

- 2,948 daily files, 2,947 sessions from 2015-01-01 through 2026-11-25. EQ and BE only. 170 weekdays in that span have no file. The trading calendar for this research is those session dates.
- 3,731 lineages. A rename keeps its ISIN (380 lineages changed symbol). An ISIN change is stitched only when the same symbol continues and the new previous close is the old close. A name stays through its last session.
- 795 split and bonus adjustments were applied. Same-day split plus bonus uses the product of the factors. A bonus debenture or preference issue is not treated as a share split. 31,156 other candidates were recorded and not applied. On the current Nifty 500, 497 names overlap Upstox daily bars on at least 20 days. Adjusted closes: 52 names still differ by a median of more than 1% (or on more than 5% of days). Raw closes: 190 names. Three names have no shared series. The largest remaining gaps (NMDC, SCI) are not a single split ratio.
- Filters are point-in-time on the raw print: 20-session average turnover at least ₹5 crore, close at least ₹50, at least 250 sessions since the lineage's first bhavcopy, and no economic move above 20% in the last 5 sessions. Size is the trailing turnover rank that day: top 100, 101–250, 251–500, and the rest. That is not index membership. Nothing passes in 2015, because the files start on 2015-01-01.

Names passing on the last session of the year. "Outside today's 500" is the survivorship gap. "Later delisted" means the lineage's last session is more than 10 calendar days before 2026-11-25. The two counts can overlap.

| Year | As of | Large | Mid | Small | Rest | Outside today's 500 | Later delisted |
|---:|---|---:|---:|---:|---:|---:|---:|
| 2015 | 2015-12-31 | 0 | 0 | 0 | 0 | 0 | 0 |
| 2016 | 2016-12-30 | 98 | 132 | 59 | 0 | 102 | 38 |
| 2017 | 2017-12-29 | 96 | 134 | 217 | 65 | 260 | 60 |
| 2018 | 2018-12-31 | 97 | 131 | 79 | 0 | 93 | 19 |
| 2019 | 2019-12-31 | 95 | 138 | 73 | 0 | 82 | 21 |
| 2020 | 2020-12-31 | 97 | 125 | 214 | 93 | 238 | 24 |
| 2021 | 2021-12-31 | 92 | 133 | 200 | 155 | 263 | 24 |
| 2022 | 2022-12-30 | 89 | 140 | 215 | 202 | 285 | 22 |
| 2023 | 2023-12-29 | 93 | 137 | 221 | 463 | 509 | 20 |
| 2024 | 2024-12-31 | 93 | 141 | 225 | 501 | 532 | 11 |
| 2025 | 2025-12-31 | 90 | 140 | 215 | 432 | 429 | 3 |
| 2026 | 2026-11-25 | 92 | 139 | 214 | 627 | 601 | 0 |

## 26 Nov 2026 — Swing Phase 2: daily book, 2016–2018 dry run (research only)

No UI, no slot, no order. A separate worker (`python -m scripts.swing_phase2`) runs outside the backend. `LIVE_TRADING` stays false. Outputs under `data/swing_phase2/` and `data/validation/` are not committed. The book stops at 2018-12-31. 2019+ was not run.

- Of the 52 Nifty 500 names whose adjusted bhavcopy still differs from Upstox, 10 were replaced with the Upstox daily bar. Each replacement is one price step lined up with a demerger, scheme, or rights subject: NMDC (demerger 2022-10-27, 59% step), SCI (demerger 2023-03-31), PNBHOUSING and SAMMAANCAP (rights), MOTHERSON (demerger 2022-01-14), plus ABB, ANANTRAJ, BSOFT, IDEA, and M&MFIN, whose gap sits in the years before a later event. The other 42 stay on the bhavcopy. VEDL, IOC, and SUZLON are a drift of several percent, not one step. CGCL has an 80% step on 2016-11-23 with no demerger, scheme, or rights subject.
- An overnight move above 15% on the research series is flagged. The dry run found 507 such sessions. The book sells at the previous close, and it does not enter on the flagged session or the next two. A lower-circuit lock (open = high = low = close, below the previous close) is not sold that day. No trade in this run was open across a flagged session.
- Bhavcopy turnover is in rupees on both sides of the 2024-07-08 file change. For EQ and BE from June through August 2024, median (turnover / volume) / close is 1.001 before the change and 1.002 after. The ratio of the two is 1.0004. Nothing was rescaled.
- Delivery costs are a dated table in `backend/app/swing/data/cost_rates_equity_delivery.json`, separate from the options and intraday tables. STT is 0.1% on both sides. Brokerage is ₹20 or 2.5%, whichever is lower. The 2016–2018 rows use exchange 0.00325% (the NSE cash first slab NSE/FA/46730 calls the existing rate; that circular is dated 18 Dec 2020), stamp 0.01% on the buy, DP ₹18.5 on the sell, and service tax 14.5% then 15% then GST 18% from 1 Jul 2017. Every rate is unverified: no contract note was checked. The card is https://upstox.com/brokerage-charges/ retrieved 2026-11-26. Slippage is 0.10% per side for large and mid, 0.25% for small and the rest.
- One strategy, to check the mechanics: buy a close above the prior 20-session high when Nifty 500 is above its 200-day average. Stop is the entry open minus 2×ATR(14). Exit at the close of the fifth session. Signal at the close of day D, fill at the open of D+1. Capital ₹50,000, at most 5 positions, ₹10,000 each, one position per stock, no leverage.
- 536 trades. Realised P&L ₹−48,498. Equity finished at ₹1,502. Mean exposure 60.9%. By size: large 86 trades ₹−8,384, mid 178 ₹−19,492, small 264 ₹−19,532, rest 8 ₹−1,091. By year: 2016 ₹−25,925 (equity ₹24,075), 2017 ₹−13,970 (₹10,219), 2018 ₹−8,603 (₹1,502). Exits: time 401, stop 116, gap-through-stop 17, event guard 2. This is a mechanics check. It is not evidence of an edge.

## 26 Nov 2026 — Swing Phase 3: five strategies on DEV and OOS (research only)

No UI, no slot, no order. A separate worker (`python -m scripts.swing_phase3`) runs outside the backend. `LIVE_TRADING` stays false. The backend was not started. Outputs under `data/swing_phase3/` and `data/validation/swing_phase3_2026-11-26.md` are not committed. Defaults were not changed after the results.

The gate is one book, chosen before the run: ₹50,000, 5 positions, Upstox delivery brokerage. The other seven books (₹50,000 and ₹2,00,000, 3 and 5 positions, Upstox and ₹0 brokerage) are reported and were not extra attempts. Sizing is mark-to-market equity divided by the slot count. Signal at the close of day D, buy the next open, exit by the close of the fifth session. Nifty 500 must close above its 200-day average. The universe is the Phase 1b point-in-time filter plus the Phase 2 event guard. The same 10 Upstox substitutions were applied. The guard flagged 2,455 sessions on this tape.

Each window is a fresh book. DEV is 2016-01-01 through 2021-12-31. OOS is 2022-01-01 through 2026-06-30. Forward is 2026-10-02 through 2026-11-23, the last day in both the Nifty file and the bhavcopy, and it is not part of the gate. Holdout 2026-07-01 through 2026-10-01 was not opened. No strategy passed, so the holdout marker was not written.

Nifty 500 total return is not in the stored daily bars. The benchmark is the price index, bought at the first open and held to the last close, with no costs. That hurdle is easier than a total-return index. DEV: CAGR 14.3%, max drawdown 38.3%, ₹50,000 ends at ₹111,527. OOS: CAGR 9.9%, max drawdown 18.8%, ends at ₹76,497. The drawdown limit is 28.3%. Forward is 35 sessions and ends at ₹54,080.

Primary book after costs. A finish at or below zero is reported as −100% CAGR. All five fail.

| Strategy | DEV CAGR | DEV DD | OOS CAGR | OOS DD | PF | Trades | Win | Avg trade | Cost | Random | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| S1 Breakout | −100% | 100% | −84.2% | 100% | 0.53 | 538 | 23.8% | −8.0% | 8.0% | 0/20 | FAIL |
| S2 Momentum rank | −67.0% | 99.9% | −77.9% | 99.9% | 0.37 | 389 | 21.3% | −9.6% | 8.9% | 0/20 | FAIL |
| S3 Pullback | −82.6% | 100% | −82.3% | 100% | 0.28 | 599 | 24.0% | −7.0% | 7.5% | 0/20 | FAIL |
| S4 Near 52-week high | −30.5% | 89.4% | −83.1% | 100% | 0.36 | 517 | 21.5% | −8.3% | 8.3% | 0/20 | FAIL |
| S5 Gap-and-go | −44.1% | 97.0% | −46.3% | 94.0% | 0.47 | 429 | 28.9% | −3.5% | 3.3% | 0/20 | FAIL |

Each failure is the same list: DEV and OOS are not positive after costs, OOS CAGR is below the price index, OOS drawdown is worse than 1.5× the index, the book beats none of the 20 random seeds, the average trade is under +0.5%, and removing the ten largest winners leaves a loss. OOS trade counts are all above 100. The ±20% rule did not label a cliff, because that label only applies when the base book is profitable. Every varied parameter on the primary OOS book still lost money. The smallest of those losses are S3 with the 50-day average moved to 60 (CAGR −30.4%, P&L ₹−40,037) and S5 with the gap moved to 4.8% (CAGR −31.0%, P&L ₹−40,541), against a base S5 of −46.3% and ₹−46,948. Defaults stayed as written.

₹0 brokerage does not change the sign. Every DEV and OOS book in the eight-book grid lost money. The smallest DEV loss is S4, ₹2,00,000, 3 positions, ₹0 brokerage: CAGR −3.6%, P&L ₹−41,807. The smallest OOS loss is S5, ₹2,00,000, 3 positions, ₹0 brokerage: CAGR −16.0%, max drawdown 56.4%, P&L ₹−108,841.

Size is the signal-day tag inside that one book. OOS primary P&L: S1 large ₹−3,022 (44), mid ₹−8,361 (82), small ₹−17,460 (173), rest ₹−21,144 (239). S2 large ₹−866 (40), mid ₹−11,237 (69), small ₹−23,787 (120), rest ₹−14,053 (160). S3 large ₹−4,864 (69), mid ₹−11,650 (93), small ₹−13,828 (186), rest ₹−19,637 (251). S4 large ₹−11,575 (115), mid ₹−11,147 (82), small ₹−16,441 (144), rest ₹−10,820 (176). S5 large ₹−9,159 (37), mid ₹−5,803 (57), small ₹−12,843 (107), rest ₹−19,144 (228). Large and small are both losses on OOS for every strategy. The one positive size cell in the whole primary grid is S4 DEV small: 173 trades, ₹+3,785, with an equal-weighted average trade of −4.9%. Large on that same book is 305 trades and ₹−25,361.

OOS by year, primary book: S1 through S4 are down to a few rupees by the end of 2024 and take no trades in 2025 or the first half of 2026. S5 loses in every OOS year and ends June 2026 at ₹3,052 (2022 ₹−13,088, 2023 ₹−9,984, 2024 ₹−16,350, 2025 ₹−6,634, 2026 ₹−891).

Forward, primary book, not part of the gate: S1 16 trades ₹−6,204, S2 15 ₹−4,100, S3 18 ₹−4,307, S4 15 ₹−2,072, S5 7 ₹−967.

A held name with no bar stays at its last close and is not sold, including on the last day. S4 DEV shows it in 2021: no trades, equity stuck at ₹5,661, exposure 100%. Closed trades on that book already lost ₹44,207. Sanity found no fill on the signal day and no entry inside the holdout. The worker exited 0.

## 26 Nov 2026 — Swing Phase 3 sanity: the prices were fine, the book was not

The −8% average trade was a fixed delivery charge on positions of a few rupees, not a mixed price series. Every entry matched the research open. A ₹1 crore book with no costs and no slippage has an average trade near the universe's 5-day open-to-close return (about 0%), and win rates of 39–64%, not 21–29%. The book now skips a fill under ₹5,000, sells a name with no bar for 5 sessions (or a series that has ended) at the last close, and does not let cash go below zero. Same gate, same windows. Holdout stayed sealed.

| Strategy | DEV CAGR | DEV DD | OOS CAGR | OOS DD | PF | Trades | Win | Avg trade | Cost | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| S1 Breakout | −11.3% | 52.5% | −15.2% | 57.0% | 0.63 | 214 | 30.8% | −1.7% | 1.6% | FAIL |
| S2 Momentum rank | −11.4% | 58.0% | −14.3% | 51.9% | 0.38 | 69 | 34.8% | −4.8% | 1.6% | FAIL |
| S3 Pullback | −11.0% | 52.0% | −14.8% | 52.7% | 0.37 | 205 | 41.5% | −1.8% | 1.7% | FAIL |
| S4 Near 52-week high | −11.4% | 54.7% | −16.2% | 55.0% | 0.45 | 179 | 25.7% | −2.2% | 1.7% | FAIL |
| S5 Gap-and-go | −11.0% | 50.5% | −14.5% | 51.9% | 0.53 | 174 | 32.8% | −1.9% | 1.7% | FAIL |

All five still fail. S2 also has fewer than 100 OOS trades. Gross, zero-cost, ₹1 crore, 5 positions: S1 DEV −0.53% / OOS −0.32% (universe about 0%, random about −0.1%). S2 DEV −0.03% / OOS −0.54%. S3 DEV +0.34% / OOS +0.28% (random about −0.2%). S4 DEV +0.38% / OOS −0.03%. S5 DEV −1.10% / OOS −0.27%. S2's gross book lags the Nifty 500 price index by more than 30 points in 2021 (−3.9% vs +30%), 2022 (−33.6% vs +2.8%), 2023 (−21.3% vs +25.5%), and 2024 (−23.8% vs +15.0%). Those years are strings of 10–30% stop-gaps, listed in `data/validation/swing_phase3_sanity_2026-11-26.md`. OOS large and small both lose except S2 large, which is one trade, ₹+264.

## 26 Nov 2026 — Swing Phase 4: monthly momentum, four books, none pass

Research only. No UI, no slot, no order. The gate is four books chosen before the run: M1 (return from t−252 to t−21), M1 with the Nifty 500 below its 200-day average held in cash, M2 (average of the 6-month and 12-month return/volatility z-scores, skipping 21 sessions), and M2 with the same regime filter. Each gate book is ₹50,000, 10 names, Upstox delivery. The ₹2,00,000 book and the ₹0 brokerage book are reported and were not extra attempts. Nifty 500 total return is not in the stored bars, so the index hurdle is the price index. The equal-weight hurdle holds every ₹10 crore name, fractional, no ₹5,000 floor, resized every month, on ₹1 crore. The strategy does not resize a name it keeps. Tax rates are unverified and omit surcharge; the schedule and sources are in `backend/app/swing/data/tax_rates_equity.json`. A ₹5,000 slot rarely divides a share price, so a remainder within 20% of the slot is kept and the next ranked name fills a wider gap. After a loss the book holds fewer names rather than stopping. Forward runs through 2026-11-23. Holdout 2026-07-01 through 2026-09-30 was not opened.

| Book | DEV CAGR | DEV DD | OOS CAGR | OOS DD | OOS vol | Sharpe | Turnover | Cost drag | OOS after tax | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| M1 12-1 | 33.9% | 45.8% | 5.1% | 62.5% | 29.6% | 0.33 | 27.3% | 6.6% | 4.2% | FAIL |
| M1R 12-1, regime | 29.0% | 36.9% | −4.6% | 59.7% | 24.7% | −0.05 | 25.8% | 6.3% | −4.6% | FAIL |
| M2 NSE-style | 39.0% | 45.8% | 22.3% | 41.1% | 24.9% | 0.96 | 25.2% | 4.9% | 19.7% | FAIL |
| M2R NSE-style, regime | 22.7% | 39.5% | 10.2% | 45.0% | 21.4% | 0.59 | 25.3% | 5.2% | 8.5% | FAIL |

OOS hurdles, Upstox: Nifty 500 CAGR 9.8% after tax 9.8%, max DD 18.8% (the 1.5× limit is 28.2%). Equal-weight CAGR 11.6% after tax 10.4%. M1 does not beat either hurdle (after tax 4.2%) and beats 47/50 random seeds. M1R is negative out of sample. M2 beats both hurdles before tax (22.3%) and after tax (19.7%) and beats 50/50 random seeds, then fails because the drawdown is 41.1% and a 20% shorter 6-month window (CAGR 8.9%) and a 20% longer skip (CAGR 6.6%) fall below half the base. M2R's 10.2% does not beat the equal-weight book, and 8.5% after tax does not beat either hurdle. Removing M2's 10 largest OOS winners leaves ₹−8,343; that check is reported and is not a gate. No book passed, so the holdout stayed sealed.

## 26 Nov 2026 — SpringPad 50/200 SMA crossover, no book passes

Research only. No UI, no slot, no order. The signal is an SMA50 cross of SMA200 on the daily close, filled at the next open. The stop is 2% and the target is 4%, both from the slipped fill. A gap fills at the open, and a day that touches both fills the stop. Variant A has no time limit. Variant B sells at the close of session 5. The gate is the uncapped stock book: every golden cross, ₹10,000, Upstox delivery, on the point-in-time universe (turnover at least ₹5 crore, price at least ₹50, 250 sessions). The ₹50,000 and ₹2,00,000 books, five names at a time, are reported and were not extra attempts. A portfolio slot may keep a holding within 20% under ₹5,000; a wider gap is skipped, and a loss funds fewer names. Index futures are one unit with no extra slippage. The futures table starts 2022-01-01, so index DEV is not costed and that row was not copied backward. Sensex daily bars are not stored. Nifty 500 in the portfolio comparison is the price index. Delivery and futures rates are unverified. Forward runs through 2026-11-23. Holdout 2026-07-01 through 2026-10-01 was not opened.

| Book | DEV avg | OOS trades | OOS win | OOS avg | Cost | PF | Hold | Seeds | Verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Stock A | −1.31% | 2881 | 27.8% | −1.48% | 1.37% | 0.35 | 2.9 | 18/50 | FAIL |
| Stock B | −1.33% | 2881 | 26.8% | −1.47% | 1.37% | 0.33 | 2.1 | 30/50 | FAIL |
| Nifty long A | not costed | 3 | 66.7% | 1.86% | 0.14% | 4.37 | 40.0 | 39/50 | FAIL |
| Nifty long B | not costed | 3 | 66.7% | −0.05% | 0.14% | 1.24 | 5.0 | 26/50 | FAIL |
| Nifty short A | not costed | 4 | 50.0% | 1.08% | 0.14% | 1.97 | 11.0 | 43/50 | FAIL |
| Nifty short B | not costed | 4 | 100% | 1.58% | 0.14% | inf | 5.0 | 50/50 | FAIL |
| BankNifty long A | not costed | 2 | 50.0% | 0.98% | 0.12% | 1.31 | 4.5 | 38/50 | FAIL |
| BankNifty long B | not costed | 2 | 50.0% | −0.39% | 0.12% | 0.47 | 3.5 | 24/50 | FAIL |
| BankNifty short A | not costed | 3 | 33.3% | −0.13% | 0.13% | 1.20 | 5.7 | 25/50 | FAIL |
| BankNifty short B | not costed | 3 | 0.0% | −1.74% | 0.13% | 0.00 | 3.0 | 4/50 | FAIL |
| Sensex, all four | — | 0 | — | — | — | — | — | — | FAIL |

The stock books fail because both windows are negative after costs, the average trade is far under +0.5%, and neither beats 95% of the random dates. Out of sample, about 70% of trades hit the stop and the average hold is about three sessions, so the cross rarely stays open until the opposite cross. The break-even win rate on the 2%/4% bracket, delivery row effective 2024-04-01, is 51.9% for a liquid Upstox round trip (cost 1.11% of a ₹10,000 notional) and 56.9% for the wider slippage. The OOS win rate is 27.8%. Shifting the stop, the target, or the SMA pair to 40/160 and 60/240 leaves the stock average near −1.5%. The ₹50,000 Upstox portfolio loses about 40% a year in both windows, against a Nifty 500 price-index CAGR of 14.3% in DEV and 9.9% in OOS. Sensex has no stored daily file. No book passed, so the holdout stayed sealed.

## 27 Nov 2026 — Slot 4 deployment check, next to slot 2

Research only. No UI change, no paper-slot edit, no order. `LIVE_TRADING` stays false. The backend was not started. Both books are the price channel, length 20, Nifty 5-minute, one lot, ATM weekly (strike offset 0), live timing, delta-adjusted fills, slippage 0.2 a side, and the dated cost and lot tables. Slot 4 also exits the option at −20% or +40% of the fill. Slot 2 does not. Premiums are the stored option tape from 2024-10-03 and the shipped model before that. The holdout 2026-07-01 through 2026-10-01 was opened through the holdout action, so each slot recorded one peek. That is a deployment look. Slots were left as they run live.

| Book | Trades | Win | Net | PF | Max DD | Longest streak | Deepest streak | Worst month | DD days |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| Slot 4, 2022–2024 | 1944 | 31.9% | ₹−125,047 | 0.90 | ₹181,263 | 16 / ₹−8,772 | 12 / ₹−13,971 | 2022-10 ₹−22,277 | 929 |
| Slot 4, 2025–2026-06 | 937 | 37.5% | ₹−3,033 | 1.00 | ₹50,923 | 12 / ₹−17,512 | 11 / ₹−17,653 | 2026-05 ₹−18,260 | 403 |
| Slot 4, holdout | 173 | 31.8% | ₹−38,044 | 0.70 | ₹48,367 | 13 / ₹−13,638 | 8 / ₹−14,181 | 2026-09 ₹−22,425 | 70 |
| Slot 2, 2022–2024 | 1944 | 31.7% | ₹−112,681 | 0.91 | ₹178,985 | 16 / ₹−9,919 | 12 / ₹−13,971 | 2022-10 ₹−22,277 | 929 |
| Slot 2, 2025–2026-06 | 937 | 36.7% | ₹79,297 | 1.07 | ₹71,756 | 11 / ₹−27,161 | 11 / ₹−27,161 | 2025-12 ₹−27,032 | 354 |
| Slot 2, holdout | 173 | 30.1% | ₹−36,856 | 0.75 | ₹50,610 | 13 / ₹−18,057 | 13 / ₹−18,057 | 2026-08 ₹−20,016 | 84 |

Real premiums against the model: slot 4, 2022–2024, 148 real trades ₹9,237 and 1,796 modelled trades ₹−134,285. Slot 2, same window, 148 real trades ₹21,604 and the same 1,796 modelled trades ₹−134,285. 2022 and 2023 match trade for trade, so the premium exit did not change the model years. From 2025-01-01, slot 4 has 936 real trades ₹−7,042 and one modelled carry-in ₹4,009. Slot 2 has 936 real trades ₹75,288 and the same carry-in ₹4,009. The holdout is entirely real tape.

| Book | Year | Trades | Win | Net | PF | Max DD | Longest streak | Deepest streak | Worst month | DD days |
|---|---:|---:|---:|---:|---:|---:|---|---|---|---:|
| Slot 4 | 2022 | 642 | 34.0% | ₹−47,802 | 0.90 | ₹103,679 | 12 / ₹−13,971 | 12 / ₹−13,971 | 2022-10 ₹−22,277 | 197 |
| Slot 4 | 2023 | 654 | 32.3% | ₹−67,309 | 0.83 | ₹88,580 | 11 / ₹−7,252 | 7 / ₹−11,703 | 2023-01 ₹−22,199 | 353 |
| Slot 4 | 2024 | 648 | 29.6% | ₹−9,936 | 0.97 | ₹50,076 | 16 / ₹−8,772 | 11 / ₹−12,755 | 2024-08 ₹−17,494 | 207 |
| Slot 4 | 2025 | 625 | 37.3% | ₹−3,719 | 0.99 | ₹45,857 | 11 / ₹−17,653 | 11 / ₹−17,653 | 2025-12 ₹−17,522 | 222 |
| Slot 4 | 2026 H1 | 312 | 37.8% | ₹686 | 1.00 | ₹26,113 | 12 / ₹−17,512 | 12 / ₹−17,512 | 2026-05 ₹−18,260 | 95 |
| Slot 4 | holdout | 173 | 31.8% | ₹−38,044 | 0.70 | ₹48,367 | 13 / ₹−13,638 | 8 / ₹−14,181 | 2026-09 ₹−22,425 | 70 |
| Slot 2 | 2022 | 642 | 34.0% | ₹−47,802 | 0.90 | ₹103,679 | 12 / ₹−13,971 | 12 / ₹−13,971 | 2022-10 ₹−22,277 | 197 |
| Slot 2 | 2023 | 654 | 32.3% | ₹−67,309 | 0.83 | ₹88,580 | 11 / ₹−7,252 | 7 / ₹−11,703 | 2023-01 ₹−22,199 | 353 |
| Slot 2 | 2024 | 648 | 29.0% | ₹2,430 | 1.01 | ₹47,799 | 16 / ₹−9,919 | 11 / ₹−12,755 | 2024-08 ₹−17,494 | 207 |
| Slot 2 | 2025 | 625 | 36.3% | ₹25,276 | 1.04 | ₹71,756 | 11 / ₹−27,161 | 11 / ₹−27,161 | 2025-12 ₹−27,032 | 222 |
| Slot 2 | 2026 H1 | 312 | 37.5% | ₹54,021 | 1.14 | ₹29,975 | 11 / ₹−18,451 | 11 / ₹−18,451 | 2026-06 ₹−9,824 | 29 |
| Slot 2 | holdout | 173 | 30.1% | ₹−36,856 | 0.75 | ₹50,610 | 13 / ₹−18,057 | 13 / ₹−18,057 | 2026-08 ₹−20,016 | 84 |

A drawdown day-count runs from the exit that set the peak to the exit that makes a new peak, and a year's drawdown starts again at zero. A trade at exactly ₹0 ends a losing streak and is not a win. Slot 4 does not beat slot 2. On real premiums through 2026-06-30, slot 4 is about flat and slot 2 is ahead, with a deeper drawdown. The holdout loses for both, and slot 4 loses a little more. The large 2022–2024 loss is the model. Slots were not changed.

## 27 Nov 2026 — Manual assist for slot 4

A ticket for trading slot 4 by hand. No order path. `LIVE_TRADING` stays false. Paper slots are unchanged. The backend was not started for this change.

When slot 4 fills, a modal, a separate beep, and a browser notification show the time, BUY CE or PE, the contract, bid/ask/LTP, a limit at the ask snapped to the tick, one lot, the −20% / +40% premium stop and target from that limit, and the max loss including charges. The reason is the price-channel rule at the signal bar: the 20-bar high or low, the time that level was set, the other side of the channel, and whether Nifty is above or below session VWAP, plus the last 30 candles with those lines and the signal candle. "I took it" logs the fill and recomputes the stop and target from it, linked to the paper trade. "Skipped" logs late, missed, afraid, or other. An exit popup names the paper reason and records the real close and the P&L after charges. At 15:10 an open real trade gets a reminder. The banner shows today's real trades against a max of 3, today's P&L, STOP at −₹3,000, and a pause at −₹10,000 versus a start balance the user enters. The banner does not stop a paper slot. After 15:30 the trade story shows each real trade against paper, the rule check (inside a minute, SL and TP set, no early exit), and the running table. Assist can be turned off, pointed at another slot, and given a different lot count and loss limits. The journal is under `data/paper/assist/` and is not committed.

## 27 Nov 2026 — Manual assist for slots 5 and 7

Slot 4 is not the real-money book. The assist now watches slot 5 (Nifty, dd_five_confirm long, strike premium 250) and slot 7 (Sensex, the same strategy, strike premium 800, lot from the paper contract). No order path. `LIVE_TRADING` stays false. Paper slots are unchanged. The backend was not started.

A saved setting that still pointed at slot 4 is read as slots 5 and 7. Each ticket is labelled NIFTY or SENSEX. The limit is the ask on a 0.05 tick, one lot, and the opening stop is the fill × 0.90. There is no target: the ticket says "exit by trailing stop". Slot 4's −20% / +40% bracket is not shown. The reason is the five confirmations on the signal bar (Supertrend, RSI, upper Bollinger, R1, Williams %R) with the values, plus a price-action block: the last 50 candles' swings (pivots 3/3), HH/HL or LH/LL, distance to PDH/PDL, CPR, the first-hour box, the nearest 100-point level, and the signal candle's body, wicks, and relation to the previous candle.

When the paper premium trail moves, a popup says "Move SL to ₹X" from the user's own fill, not the paper fill, and "Updated" logs the time. The rule check is: in within a minute, the initial stop set, each trail confirmed within two minutes, no early exit. A target is not required. The exit popup still records "Closed at". The guard is one banner for both slots: max 3 real trades a day, STOP at −₹4,000, pause at −₹12,000. Those combined limits replace a slot-5-only cap of 2 trades and −₹3,500. The evening story splits the real-versus-paper table by slot and adds the price-action facts and, after the trade, the max favourable move, any retest, and where the index finished against the last swing. The premium trail is reported as a premium, not as an index price.

Practice: before "See what happened next" the user writes a direction, a reason, an optional level, and a tag (trend pullback, level break, range fade, or other). The next 6 candles are scored after the read is saved. Running accuracy is kept per tag. The journal stays under `data/paper/assist/` and is not committed.

## 27 Nov 2026 — Learn tab, phase L1

Education only. A new Learn tab with its own chart, its own symbol and timeframe, and its own replay cursor. It does not write the Chart or Sensex stores, and it does not change a paper slot or the assist. No signals and no orders. `LIVE_TRADING` stays false. The backend was not started.

The pane is light by default (white background, light grid, dark text, green up and red down) with a dark toggle. The Lightweight Charts logo is off (`attributionLogo: false`). About credits "Charts: TradingView Lightweight Charts" and links the Apache 2.0 licence. The licence text is `frontend/src/learn/LIGHTWEIGHT_CHARTS_LICENSE`, with `NOTICE` beside it.

Symbols are Nifty, Sensex, and Bank Nifty. Timeframes run from 1m to 1D. Replay shows no bar after the cursor, and structure uses closed bars only: the bar under the cursor, and the live forming bar, are left out. Swings are pivots with left and right defaulting to 3, labelled HH/HL/LH/LL against the previous swing of that type. A BOS is a close beyond the last swing in the trend direction. A CHoCH is the first close beyond the last opposite swing. The badge is Uptrend, Downtrend, or Range (no BOS in the last N swings). Levels are PDH, PDL, previous close, previous week high and low, CPR with the market-view formula, round numbers every 100 points, and the 09:15–09:45 opening range. Each layer toggles. Hovering a label shows a fixed one-line explanation. The annotations are extended in a web worker after the candle series is updated, from the candles already loaded, not from the market-view endpoint.

## 27 Nov 2026 — Learn tab, phase L2

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No signals and no orders. `LIVE_TRADING` stays false. The backend was not started.

The Learn clock is Asia/Kolkata, same as the main chart, so 09:15 and 15:30 read as 09:15 and 15:30. The label list sits behind a Legend button and is hidden until it is opened. The default timeframe stays 5m. Swing labels are the last 12 (a setting), drawn in a 9px font and stepped apart when they would overlap. BOS and CHoCH are short tags.

Liquidity is equal highs and equal lows within 0.1 × ATR(14), plus PDH, PDL, the previous week, and the opening-range edges, tagged EQH, EQL, BSL, or SSL. A sweep is a trade beyond a level that closes back on the same candle or the next. AMD is the opening balance (09:15 until the range exceeds the recent opening-hour average, or 10:15), then the first sweep that closes back inside, then a close through the other side, shaded until a CHoCH against it or 15:15. A session that reaches 15:15 without both is "No AMD today". The textbook box is a learning sketch after that sweep and an opposite CHoCH: the first three-candle gap, or the midpoint, with a stop at the sweep and a target at the opposite liquidity. Target, stop, or neither is written only after the candle that decides it has closed. The new layers are Liquidity, Sweeps, AMD, and Textbook entry. They are computed in the Learn worker from the closed candles.

## 27 Nov 2026 — Learn tab, phase N1

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No signals and no orders. `LIVE_TRADING` stays false. The backend was not started. AurumBoss was read and not modified.

The Learn tab now uses the study-chart layout: symbol, 1m 3m 5m 15m 1h 1D, Live and Replay, feed status with the last tick in IST, last price and the day's range in points, and a Dark toggle. The footer is the read-only credit line. A banner states the session in one sentence, including "Opening hour — accumulation forming" and "Sweep of PDL failed — no AMD read; stay patient". The Nifty AMD math is unchanged. A failed sweep is only a banner; it does not rewrite the session.

The chart shades Opening hour 09:15–10:15, Midday 10:15–13:30, and Closing 13:30–15:30 IST. The side panel is Layers, Events, Explain, and Notes. Layers group AMD, price action, and context. Fair value gaps, order blocks, and candle patterns follow the AurumBoss definitions, measured in index points. Events are newest first. A click opens the four-part explain card. Notes and "My read of today" are written to `data/learn/notes/notes.json`, which stays untracked, and stay in the browser if that file is unreachable. The forming candle is updated from the tick before the study runs. The study sees closed candles only, and Replay stops at the cursor. Labels are the last N, stacked so they do not sit on each other.

## 27 Nov 2026 — Learn tab, phase N1

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No signals and no orders. `LIVE_TRADING` stays false. The backend was not started. AurumBoss was read and not modified.

The Learn tab now uses the study-chart layout: symbol, 1m 3m 5m 15m 1h 1D, Live and Replay, feed status with the last tick in IST, last price and the day's range in points, and a Dark toggle. The footer is the read-only credit line. A banner states the session in one sentence, including "Opening hour — accumulation forming" and "Sweep of PDL failed — no AMD read; stay patient". The Nifty AMD math is unchanged. A failed sweep is only a banner; it does not rewrite the session.

The chart shades Opening hour 09:15–10:15, Midday 10:15–13:30, and Closing 13:30–15:30 IST. The side panel is Layers, Events, Explain, and Notes. Layers group AMD, price action, and context. Fair value gaps, order blocks, and candle patterns follow the AurumBoss definitions, measured in index points. Events are newest first. A click opens the four-part explain card. Notes and "My read of today" are written to `data/learn/notes/notes.json`, which stays untracked, and stay in the browser if that file is unreachable. The forming candle is updated from the tick before the study runs. The study sees closed candles only, and Replay stops at the cursor. Labels are the last N, stacked so they do not sit on each other.

## 27 Nov 2026 — Learn tab, phase N2

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No order is sent. `LIVE_TRADING` stays false. The backend was not started. AurumBoss was read and not modified.

The Signals tab is watch-only. Its banner says these are not trades and that each one is scored automatically. Plans are read from closed 5-minute candles: a sweep of PDL, PDH, the previous week, the opening range, or equal highs and lows, then a CHoCH the other way within an hour (SWP); a return into a fresh fair-value gap that prints a rejection candle (FVG); and the first CHoCH toward distribution after manipulation (AMD). The stop sits beyond the sweep or the gap. The target is 2R, or for AMD the nearer of 2R and the opposite liquidity, and the card says which. A plan moves from waiting to in the zone. One signal per setup per day. No new entry after 15:00. An open signal expires at 15:15. If one later candle trades both the stop and the target, the stop is counted. A signal is absent until its confirming candle has closed, and a bar-by-bar replay matches one pass over the same candles.

Signal boxes (entry, stop, target, and the reason) are drawn on the Learn chart. Results since the review started are signals, TP, SL, expired, win % of TP against SL, and total R, with a table per setup and a split across NIFTY, SENSEX, and BANKNIFTY. The 2022–2026 scores sit beside them, labelled history (no costs). A review at 16:00 IST, and the "Run the review now" button, write `data/learn/signals/signals.csv`, `daily/<date>.md`, and `summary.json`. Those files stay untracked. The chart and the review use the same engine.

## 27 Nov 2026 — Learn tab, phase N3

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No order is sent. `LIVE_TRADING` stays false. The backend was not started.

A calendar in `frontend/src/learn/events.json` marks holidays, expiry days, and a few dated releases on the chart, and the Now banner names today's events. Nifty weekly expiry follows Thursday through 28 Aug 2025 and Tuesday from 2 Sep 2025, shifted to the previous trading day when that weekday is a holiday. Sensex weekly expiry is generated from 4 Sep 2025. Bank Nifty weekly expiry stops after 13 Nov 2024 and is marked unverified. 2026 NSE holidays and the 2026 FOMC decision days are cited in the file. India CPI, GDP, IIP, and RBI dates are left for the user to add, because those dates move. An unverified row stays visible and says so.

The Signals history splits by setup, time slot, the 15-minute trend, the level, and whether the day is an expiry. Each row shows n, win %, and average R, then the same R after ₹110 per trade. The rupee cost is turned into R with the current lot (Nifty 65, Sensex 20, Bank Nifty 30) and the panel says older lot changes are not applied. A row with fewer than 50 signals is grey, and the verdict is plain: no edge, a slight edge, or an edge, with "small sample" when n is under 50.

Export for review writes `data/learn/exports/<date>/session.md` and a PNG of the chart. The note carries the Now banner, the AMD read, the day's events, the signals, the notes, "My read of today", and the practice scores. The folder stays untracked. Practice asks for a written read before the next six candles are shown, then scores the direction and an optional level, and keeps a per-tag tally. Those scores stay in `data/learn/practice/scores.json`, also untracked.

## 27 Nov 2026 — Learn tab, phase N4

Education only, on the Learn tab. The Chart tab, the Sensex tab, paper slots, the assist, the scanner, and the live path were not changed. No order is sent. `LIVE_TRADING` stays false. The backend was not started. AurumBoss was read and not modified.

The ICT tab lists the same terms as the AurumBoss glossary, written for the Nifty session. Each term says what it is and how it is drawn. Inversion FVG, balanced price range, the mitigation block, and the 2022 mentorship model stay concepts and are not drawn. Opening a drawn term highlights its marks.

ICT MODELS draws, on closed candles and in index points: the OB+FVG overlap, breaker blocks, Unicorn boxes, the OTE 62–79% band with equilibrium and premium/discount shading, NDOG and NWOG with a filled state, and an MSS tag when a CHoCH body is at least 1.2 × ATR. Killzone times live in `frontend/src/learn/killzones.json` and are labelled adapted for NSE: opening 09:15–10:30, Silver Bullet 10:00–11:00 and 13:30–14:30, closing 14:30–15:15. The filled-gap toggle also shows finished ICT zones. Each drawn mark has an explain card, and the event list records an overlap, a Unicorn, a first touch of OTE, and a filled opening gap.

An FVG signal inside an OB+FVG zone is FVG★. The others are FVG·. Unicorn and OTE rejections are scored the same way as the other watch-only signals, one per setup per day, and they appear in the what-works split. The header counts down the candle close, the 15:30 close, and the next calendar event. Replay pauses that line.

## 27 Nov 2026 — Learn replay candles

Learn Replay was sending `limit` together with `to`, and the candles API rejected that, so the chart stayed on “Waiting for candles.” Replay now asks for `limit` and `cursor`, the same shape as the main chart, and the pane keeps only candles at or before the cursor. Step and Back move one candle and fetch another page when that candle is not loaded. Opening Replay puts the cursor at 09:15 IST of the last trading day. The Chart tab, paper slots, and the live path were not changed. The backend was not started.

## 27 Nov 2026 — Learn chart readability

Learn tab only. A fair value gap, order block, OB+FVG overlap, or unicorn must sit inside one session and be no taller than 1.5 × ATR(14). Overnight gaps stay on NDOG and NWOG. Nearby levels cluster into key zones: two red bands above price and two green bands below, with the full list in Levels and Explain. Right-axis tags merge within 0.15 × ATR and stop at six. Finished marks and old signals stay off unless “show finished” is on. Header views are Levels (the default), AMD, ICT, and Full, and the last choice is remembered. The Chart tab, paper slots, and the live path were not changed.

## 27 Nov 2026 — Learn chart look

Learn tab only. The chart follows the AurumBoss drawing style, in index points and IST. A zone above the last close is red, a zone below is green, and a zone that contains the close is grey and says price is inside. The drawn zones are the nearest strength-2 zone on each side and the strongest zone within 1.5 × the daily range. Levels closer than 0.25 × that range share one band. Strength-1 zones stay faint and appear on Full. Plan pills sit on the chart edge with the distance, even when the band is off screen. Pattern and swing pills stay small and off the candle body. BOS and CHoCH are a thin line and a short arrow label. Session and killzone marks sit on the bottom edge. The countdown names the 5-minute close, 15:30, and the next event, and a small clock sits on the last price. A hover reads entry, stop, target, and R, and says it is a study, not a trade. The Chart tab, paper slots, and the live path were not changed. AurumBoss was read and not modified.

## 28 Nov 2026 — Learn tab, phase N5: CRT (Candle Range Theory)

Education only, on the Learn tab. No order is sent and `LIVE_TRADING` stays false. The Chart tab, paper slots, and the live path were not changed. AurumBoss was read and not modified. Its CRT BUY card puts the stop above the entry, and that was not copied: a BUY stop sits below the sweep low and a SELL stop above the sweep high.

`frontend/src/learn/crt.ts` builds 75-minute candles anchored at 09:15 (09:15, 10:30, 11:45, 13:00, 14:15) and daily candles from closed 5-minute candles. Candle 1 sets the range. Candle 2 trades beyond one side and closes back inside: CRT ✓, target the other side. A close outside is a breakout and taking both sides is an outside bar; both cancel. A 75m pair stays inside one session. A daily CRT is known at 15:30 and its target is for the next session.

The chart draws cyan "75m CRT" and "D1 CRT" high, low, and 50% lines, a "CRT sweep" pill, a "CRT ✓ ↑/↓" pill, and a dashed target line that gets ✓ when reached. 75m CRT is drawn on 15m and faster charts and the daily CRT on every chart. Events record forming, ✓, target reached, and cancelled. The hover gives a buy or sell study with entry, SL, TP, and R. The ICT glossary has "CRT — Candle Range Theory", the layer toggle is "CRT (75m / Daily)", and the ICT preset turns it on.

Signals adds CRT 75m (CRT75) and CRT D1 (CRTD), both watch-only. The entry is the first 5m BOS or CHoCH toward the target after candle 2 closes, during candle 3 for 75m and during the next session for daily. SL is beyond the sweep extreme by 0.1 ATR. TP is the other side of the range, taken only at 2R or more, as in AurumBoss. A close back beyond the sweep, or the target trading before an entry, cancels it. One signal per timeframe per day, no new entry after 15:00, expiry at 15:15. Plan cards count down to the 75m or daily close, for example "⏰ 75m closes 11:45 IST — must close above X for a CRT BUY — in mm:ss". Replay pauses the countdown.

The 2022-01-01 to 2026-11-27 history was rewritten with CRT in it. CRT history (no costs / after ₹110, avg R): NIFTY CRT 75m n=34, 2 TP 22 SL 10 expired, −0.41 / −0.46; CRT D1 n=31, 0 TP 12 SL 19 expired, −0.09 / −0.12. SENSEX CRT 75m n=37, −0.45 / −0.49; CRT D1 n=27, −0.11 / −0.13. BANKNIFTY CRT 75m n=27, −0.44 / −0.47; CRT D1 n=21, −0.04 / −0.06. Every row is under 50 signals, so it reads as no edge, small sample. Other setups match the current engine; FVG and UNI counts are lower than the older saved history because of the one-session and 1.5 × ATR rule from the readability change.

## 25 Nov 2026 — Similar snapshots use the studied 15m window

Record only. No signal, no slot, no order. `LIVE_TRADING` stays false.

- Candle snapshots are 15m, N=8, horizon 4 bars, library `2026-11-25.n8`. The window stays inside the session. A 30-bar window is no longer used, because it always crossed the overnight gap and the walk-forward study had no matches for it.
- 09:30 has one closed 15m bar and 10:15 has four, so both candle lines are recorded as "insufficient window" and are not calls. Similar days still run at those two clocks.
- Each line stores timeframe, N, horizon, and library version. The review totals are split by that settings key, so an older N=30 line is not averaged with these. An insufficient window is counted beside its version and left out of the hit rate.

## 28 Nov 2026 — Learn zones, labels, and hover

Learn tab only. Paper slots, the assist, orders, and AurumBoss were not touched. The backend was not started.

Key zones now merge levels only within 0.25 × ATR(14) of the chart timeframe, and a zone is never wider than max(0.5 × ATR(14), 0.1% of price). A wider cluster is split, and each part keeps its own sources and strength dots. On 27 Nov NIFTY 5m (ATR 22.6, last 25,593.85) the drawn resistance was 25,702–25,795 (93 pts) and the support 25,467–25,550 (83 pts), with a widest zone of 101 pts. Now the widest zone is 7.2 pts against a 25.6-pt cap. The drawn zones are S 25,345, R 25,644, and R 25,721. The plan pills read the same zones. The test uses the 400-bar 27 Nov window saved in `frontend/src/learn/fixtures/`.

Level-line labels (75m and D1 CRT high, 50%, low, target, EQ 50%) now sit at the right edge with their price, in one column with the PDH/PDL axis tags, the zone prices, and the clock. Labels within 14 px are nudged apart. Swing, pattern, and other candle pills stay on their candle and move off a right-edge label, or are dropped if they cannot. BOS and CHoCH keep their short tag at the break. Only the newest CRT set per timeframe is drawn, plus a confirmed CRT whose target is still open. "Show older CRT ranges" in Layers shows the rest, faded.

AurumBoss Learn (Lightweight Charts v4.2.3) uses the built-in crosshair in Normal mode. Its price label is on the right scale, with no left scale and no OHLC legend. The Learn chart here now shows the hovered price in a tag on the left edge and a top-left legend with the IST time and O/H/L/C of the hovered candle. The legend shows the latest candle when the mouse is off the chart. The right price scale is unchanged.

## 28 Nov 2026 — Learn nearest zones

Learn tab only. On 27 Nov NIFTY 5m the old support cluster 25,467–25,550 was not split. With the merge step at 0.25 × ATR(14), 5.6 points, EQH 25,467, EQH 25,543, and Round 50 25,550 never chained. Each became its own zone with one source and no touches, so strength 1. The draw filter keeps strength-1 zones faint except on Full, so the nearest drawn support was 25,345. Now the nearest support and the nearest resistance are always drawn, even with one dot. A part split off a wider cluster keeps the parent's strength for the draw filter, and its dots still count its own sources. Drawn zones were S 25,345, R 25,644, R 25,721. They are now S 25,345, S 25,550, R 25,600, R 25,644, R 25,721.

## 28 Nov 2026 — Learn zone merge step 0.35 ATR

Learn tab only. Levels now merge within 0.35 × ATR(14) of the chart timeframe. The width cap stays max(0.5 × ATR, 0.1% of price), and wider clusters are still split. On 27 Nov NIFTY 5m (ATR 22.6, step 7.9 points) EQH 25,543 and Round 50 25,550 join into one band, S 25,543–25,550 · EQH+50 ●●, 6.7 points wide. That band is now the nearest strength-2 support, so S 25,345 is no longer drawn and stays in the Levels list. Drawn zones are S 25,543–25,550, R 25,600, R 25,644, and R 25,721.

## 28 Nov 2026 — App theme switch and chart attribution

UI only. No paper slot, assist rule, order, strategy, or backend logic changed.

The header has a Light / Dark switch next to the market status. Light is the default and matches the Learn look: white chart background, light grey grid, dark text, green and red candles. The choice is kept in localStorage under `tradeboss-theme`, and storage errors fall back to light. `frontend/src/ui/theme.ts` holds the chart palette and `chartThemeOptions()`, and every chart is created from it and recoloured in place with `applyOptions()` when the theme changes. The charts are the Chart tab and SENSEX (`ChartView`), the Paper equity curve (`PaperEquityChart`), and the Stock Scanner signal chart (`ScannerChart`). The Learn tab keeps its own look and toggle. The Options tab has no Lightweight Charts instance; its OI bar chart gridlines now use the text colour so they show on white.

Panels follow the theme through `frontend/src/theme.css`. In light, Tailwind's white and black swap, each colour scale is mirrored (300 ↔ 700 and so on) so light text becomes dark text, the fixed dark backgrounds map to light ones, muted text uses fixed slate colours for contrast, and popup backdrops stay a dim veil. The Real assist bar, its settings, and the Move SL and trade popups were checked in both themes in the built preview; buy stays green and sell red.

Every chart sets `attributionLogo: false`. The credit "Charts: TradingView Lightweight Charts™ (Apache 2.0)" with a link to tradingview.com is in one footer line under the app.

## 28 Nov 2026 — Learn signals drawn as a long / short position tool

Learn tab only, drawing only. No signal rule, scoring, paper slot, assist rule or backend logic changed.

Watch-only signals now look like TradingView's Long / Short position tool (`frontend/src/learn/positionTool.ts`, drawn in `overlay.ts`). While a signal is open it shows a green box from entry to target and a red box from entry to stop, a "Target: price (%) pts" label outside the green box, a "Stop: price (%) pts" label outside the red box, round and square handles (look only, not draggable), and a two-line middle box: "Open P&L: ±pts (±R)" (green in profit, red in loss) and "Long/Short <setup> · Risk/reward ratio". A finished signal folds to an entry dot, a dotted path to the exit and a ✓ (TP), ✗ (SL) or ⏱ (expired) icon; clicking it selects it and opens the full box again. Exit times between bars snap to the bar at or before them, and the open box extends six bars past the last candle. `positionTool.test.ts` covers the labels, P&L sign, folding and label placement.

## 28 Nov 2026 — Learn footprint (estimated order flow) and the Δ tag

Learn tab and Learn review only. Read-only: no order, paper slot, assist rule, live engine or strategy changed.

The Nifty index has no volume, so the footprint is built from the near-month NIFTY future (Bank Nifty: its future), which the feed recorder already saves in full mode with 5-level depth (`data/feed-recordings/YYYY-MM-DD.bin`). `backend/app/learn_footprint.py` reads only that instrument's frames (a byte search skips the rest; a full day of 580 MB takes about 1 s), books each rise in `vtt` at the update's `ltp`, and picks the side from the quote that stood before the update: at or above the ask = buy, at or below the bid = sell, otherwise the tick rule. On 27 Nov about 80% of the volume was sided by the quote. Updates before 09:15, after 15:30, or after a silence of more than 2 minutes are not booked, and closing snapshots with bid above ask are ignored. Data is kept per IST minute at the 0.05 tick and grouped on request into the chart timeframe (anchored to 09:15) and a row size, with buy/sell per row, Δ, running CVD, POC, diagonal imbalances (3×) and stacked imbalances (3 rows). Past days are cached as gzip JSON under `data/learn/footprint/`; today's file is followed from its last offset. This is an estimate: Upstox sends snapshots, not every trade.

`GET /api/learn/footprint?symbol=&day=&tf=&row=` and `GET /api/learn/footprint/days`. In the Learn header a Footprint button opens `FootprintPanel.tsx` under the chart: sell × buy in lots per row, POC box, bold imbalances, a candle strip, Δ / Vol / CVD rows, signal marks with their Δ tag, a row-size picker and a "How to read" note. Live days refresh every 5 s; replay shows only bars closed by the cursor.

Δ tag: a signal is Δ✓ when its 5-minute candle's futures Δ points the trade's way with at least 10% of the candle's volume, Δ✗ otherwise, empty when there is no footprint. The 16:00 review saves it in a new `delta` column of `signals.csv`, and the summary gains `Δ✓` / `Δ✗` books, shown in a new Order flow table on the Signals tab. The signal rules themselves are unchanged; the tag is there to measure whether order flow filters bad entries before anyone relies on it. `tests/test_learn_footprint.py` (14) and `footprint.test.ts` (9).

## 28 Nov 2026 — Order-flow filter research (candle proxy) and the futures tick recorder

Research only. No paper slot, real assist or live strategy changed. `LIVE_TRADING` stays false. The backend was not started.
Holdout 2026-07-01..2026-10-01 not run (peek count unchanged).

**Part A** (`scripts/orderflow_filter_research.py`, features in `app/research/orderflow.py`). Slots 2, 4, 5, 6, 7 as configured (real premiums, dated costs and lots, live timing). Each trade gets features from its index's front future, built on strategy-timeframe bars that ended by the signal bar's close: est Δ = vol·(close−open)/max(high−low, 0.05), cd15/cd30 sign agreement, oi15 build-up in the trade's direction, vol1.5 (signal bar > 1.5 × 20-bar mean), and all three together. The futures 1m tape starts 2024-10-01 (Upstox expired history), so DEV is 2024-10-01..2024-12-31. OOS is 2025-01-01..2026-06-30 plus 2026-10-02..2026-11-27. SENSEX futures exist only from 2026-08-31, so slot 7 has 24 scored OOS trades and no DEV. Gate: OOS net and PF above the 90th percentile of 1,000 random same-size filters, net still positive and above random after dropping the top 10, and both ±20% threshold variants also beat random. **No filter passes on any slot.** The best were slot 2 vol1.5 (OOS kept 28%, net ₹109,295, PF 1.30, net pctile 91, PF pctile 84) and slot 2 cd30 (46%, ₹131,570, PF 1.23, pctiles 88/85). Both fail top-10 removal and sensitivity. On slot 4, every filter lowers net. On slot 5, oi15 and all raise PF from 1.80 to 2.17 and 2.20 but halve net and sit at the 75–81st percentile. Slot 6 stays negative under every filter. Full tables are in `data/research/orderflow/report.md` (untracked).

**Part B** (`app/live/ticks.py`). This records the front Nifty future, and the front Sensex future when Sensex is live. The feed thread only does a non-blocking queue put. Parsing and batched JSONL appends run on a worker thread. A full queue drops frames and counts them. Errors are counted and logged once and never reach the feed. After 16:35 IST, or on the next pass for earlier days, each day's file becomes `data/ticks/<SYMBOL>/<day>.parquet` (zstd). Each row is one trade update: ltt, feed and receive time, LTP, LTQ, qty (vtt increase), vtt, best bid/ask and qty, OI, aggressor side, and rule (standing quote, else tick rule). The day is taken from the frame's exchange timestamp because pre-open frames carry the previous close's ltt. The setting is `TICK_RECORDER_ENABLED` (default on); `LiveConfig` keeps it off in tests. Replaying 26 and 27 Nov: about 12–13k Nifty rows a day (the feed is snapshots, so 38% of rows cover more than one trade; 81% are classified by the quote), ≈0.19 MB Parquet for Nifty and ≈0.02 MB for Sensex, with ≈3 MB of JSONL during the day. Offer cost is ≈0.5 µs a frame and nothing was dropped. Tests: `test_live_ticks.py` (7, including "a broken recorder never stops the feed") and `test_research_orderflow.py` (9, including no lookahead).

## 29 Nov 2026 — Learn CMP setup: Nifty heavyweights give the direction

Learn tab and Learn review only. Watch-only: no order, paper slot, assist rule, live engine or strategy changed.

`frontend/src/learn/components.ts` reads HDFC Bank, ICICI Bank, Reliance and Bharti Airtel (≈ 9.85 / 9.45 / 7.83 / 5.00% of Nifty 50, NSE 31 Aug 2026) on closed 5-minute candles. Each stock scores +1 / −1 for close vs today's open, vs today's VWAP (its own volume), the direction of its last 5m BOS/CHoCH, and a close beyond yesterday's high/low (0 inside); +2 or more is Bullish, −2 or less Bearish, else Mixed. Direction is UP / DOWN when at least 3 of the 4 agree. A stock's read at a Nifty candle uses only its candles that started by then.

CMP signal (`cmpSignals` in `signals.ts`): with a direction, Nifty's own 5m price action gives the entry that way — a BOS/CHoCH, or a rejection candle after a pullback (it takes out the last three candles' low for a BUY, high for a SELL). SL beyond the trigger swing (trigger candle and the two before) plus 0.1 ATR; skipped and listed under Finished plans when that is more than 20 points. TP 2R. One open CMP signal at a time, at most two a day, entries 09:30–15:00. `star` marks all four agreeing; stats show CMP, CMP★ and CMP·. The review loads the four stocks' 5m candles for NIFTY50 (`load_components`) and passes them to the same engine.

UI: a Heavyweights button in the Learn header (NIFTY) opens the Signals tab, whose Heavyweights card shows each stock's four points, its read, the verdict and divergence warnings (Nifty prints a new day high/low after 09:30 that at most one heavyweight confirmed within three candles). The stocks' candles are fetched again at each new 5m candle; live they come from the overlay the Stock Scanner's live subscribe feeds.

History rewritten 2022-01-01 – 2026-11-27 with the same engine; every other setup's numbers are unchanged. NIFTY CMP: 758 signals, 34.2% win, avg +0.03R (−0.10R after ₹110); CMP★ 147, 38.0%, +0.13R (+0.01R); CMP· 611, 33.2%, +0.01R. Nov 2025 – Nov 2026 alone: 136 signals, 42.5%, +0.28R (+0.16R); CMP★ 29, 51.7%, +0.55R. Tests: `components.test.ts` (8), two in `test_learn_signals.py`.

## 29 Nov 2026 — Learn signal alert with sound

Learn tab only, watch-only. When a new open signal appears on a live chart (closed less than 15 minutes ago, not seen before; never in replay), the Learn tab plays the Paper buy or sell chime, shows a yellow banner with side, setup, entry, SL (points), TP and time, and flashes the tab title until OK is pressed. Browsers allow sound only after a click: the first click anywhere in the Learn tab (or the "🔔 Enable sound" button) turns it on; the same button mutes. `learn/alerts.ts` with `alerts.test.ts` (3).

## 29 Nov 2026 — Learn Big trades bubbles

Learn tab only, watch-only. A Big trades button (NIFTY, BANKNIFTY) draws Quantower-style bubbles on the chart: each is one feed update of the near-month future in which at least the chosen size traded (50 / 100 / 200 / 500 lots, default 100), green when the buyer lifted the ask and red when the seller hit the bid (same side rule as the footprint), area growing with quantity and labelled like 19.8K. The footprint minute book now keeps every update of at least 1,300 quantity (`big`, cache version 2), and `GET /api/learn/bigtrades?symbol=&day=&min_lots=` moves each price onto the index chart with that minute's future − index gap (index 1m closes from the candle store, live rows included). On 27 Nov there were 32 prints of 100 lots or more. Live days refresh every 10 s; replay shows prints up to the cursor. A bubble can hold several orders from the same snapshot (about one a second). Clicking one opens a "Big trade" explain card. Tests: two in `test_learn_footprint.py`, `bigtrades.test.ts` (4).

## 30 Nov 2026 — Learn gets its own live socket

Frontend only; no backend change or restart (done during market hours at the user's request). The live hub keeps one view per symbol on a connection (`parse_views` dedupes by symbol), so with the Chart tab on NIFTY 15m the Learn tab's NIFTY 5m view was dropped from the shared socket and its forming candle, 5m closes, signals and alerts stopped. `startLearnLive` (liveStore.ts) opens a separate LiveClient for the Learn view and hands its bars only to the Learn listeners; Learn no longer adds a view to the shared socket. Test: `store/learnLive.test.ts`. Backend follow-up (after hours): dedupe views by symbol and timeframe.
Same day: each bar message carries the last two candles, and `pushLiveBar` redrew both with `series.update`; lightweight-charts throws on a candle older than its newest one, which aborted every update before the forming candle was applied. Only candles at or after the newest are redrawn now (the list still takes both). Test in `study.test.ts`.

## 30 Nov 2026 — Real assist: live-trade visibility (after hours)

UI and read-only plumbing. No order path, `LIVE_TRADING` stays false; paper slots, slot logic and strategy rules are unchanged. The source of truth is the saved assist journal ("I took it", "Updated", "Closed at").

- **LIVE TRADE banner** (`LiveTradeBanner` in `AssistHost.tsx`, every tab including Learn): one row per open REAL trade of slots 5 and 7, e.g. `● LIVE TRADE · NIFTY 25700 CE 01 DEC 26 · Entry 269.10 · SL 242.20 · LTP 281.40 · +₹800 (+0.46R) · 00:23 open`. The tab title reads `● LIVE +0.46R · TradeBoss`. It is rebuilt from `GET /api/paper/assist` after a reload and clears only when "Closed at" is logged. Clicking it opens the Chart tab's Live trade panel. Sound and notification fire on: position opened, every Move SL popup, LTP within 20% of R above the SL, LTP at or under the SL (an "SL hit? Confirm exit" ticket with a Not yet button, which logs no paper exit fields), and the 15:10 "square off before 15:15" reminder. Paper slot 4 never triggers the banner, sounds or SL alerts.
- **Live trade panel** (`LiveTradePanel.tsx`, Chart tab): 1m premium candles of the contract (`GET /api/paper/premium?symbol=`, polled every 2 s; today's engine bars, LTP = last close) with a TradingView-style long box (`positionBoxPrimitive.ts`). **REAL · Slot 5** (solid, bold): Entry, the current trailing SL, 1R / 2R / 3R (1R = 10% of the entry premium), and "Lock +1R at 2R", each labelled with the premium and ₹ for the size. The readout shows R now, ₹ P&L, the peak R and where the trail moves next. **PAPER · Slot 4** (dashed, muted, read only from the paper engine): SL = entry × 0.80, TP = entry × 1.40, % to TP. Both show when both are open. Theme aware, attribution logo off (`chartThemeOptions`). The NIFTY and SENSEX spot charts mark the real entry and, once closed, the exit.
- **Lock +1R when +2R reached** (assist setting, default on): when the peak premium reaches entry + 2R and the real stop is under entry + 1R, a "Move SL to ₹X (lock +1R)" popup appears like the trail popups; "Updated" logs a trail row with `kind: "lock_1r"`, which the trail-timing rule ignores. A later paper trail below a locked stop shows "Keep SL at ₹X". Paper slot 5 is unchanged.
- Backend: `LiveService.set_assist_keys` keeps an open real contract on the feed after paper exits. The key comes from the instrument master and is synced on each `/assist` poll. `lock_1r_at_2r` was added to the assist settings.

Tests: `test_live_trade_assist.py` (4), `liveTrade.test.ts` (12), `liveTradeHost.test.tsx` (8: banner restore after reload, clear on Closed at, slot 4 silent, SL near and crossed, lock popup on and off, box levels).

## 2 Dec 2026 — Candle-close "reconnecting", expiry countdown, Learn title

Done before the open at the user's request. The session backend runs without reload, so the backend part takes effect at the next restart.

- **"reconnecting" for ~3 s after each 5m close** (1 Dec 10:15:26–29). The backend log shows event-loop lag climbing to 6.0 s at 10:15:25 while the 5m stock scan ran (one scan takes 4–7 minutes). The browser closes a socket after 6 s with no message, so every tab reconnected at 10:15:29. Profiling the scan offline (read-only, stored data) ruled out GC (worst pause 28 ms) and any single long call holding the GIL (≤ 111 ms). The scan is a pure-Python CPU job on a thread, so the loop waits for the GIL after every socket read; with the feed's frame rate that adds up to seconds. Fixes:
  - The 5m scan's CPU work (load, apply, signals, heat) runs in a spawned worker process (`_scan_compute`, `scan_process_pool` in `scanner/service.py`). History comes from Parquet; today's live 1m rows of the universe and NIFTY50 are handed over from the overlay. If the worker fails, the old thread path runs and the failure is logged. Tests and fed services stay in the thread.
  - `loop_lag_probe` re-arms a faulthandler watchdog: a loop stalled 2 s or more appends every thread's stack to `data/logs/loop-stalls.log`. `timed(...)` logs engine frame, drain, paper bars and paper clock work that holds the loop 150 ms or more ("loop task … took … ms").
  - `LiveClient` tolerates one missed watchdog window (reconnects after two quiet 6 s windows, i.e. 12 s), and the link stays "open" meanwhile, so the badge does not flip.
- **Learn expiry countdown**: events were all timed at 09:15, so at 08:41 on expiry day it said "in 0h 33m". Expiries now count to 15:30 IST (`eventMoment`), and `nextEvent` picks the earliest future moment.
- **Learn signals no longer touch the tab title** (no title flash, no reset to "TradeBoss"); only the real-assist LIVE TRADE state changes it. Sound and the yellow banner stay.

Tests: `test_scanner_process.py` (4: worker path with live rows, a 3 s busy scan leaves loop lag and an assist-style poll under 1 s, `timed`, stall dump), `client.test.ts` (3 s busy and a 7 s gap ride out; reconnect after 12 s), `countdown.test.ts` (08:41 on 1 Dec reads 6h 49m), `titleGuard.test.ts`.

## 2026-12-02 Phone alerts for desktop popups
- New `POST /api/notify/phone` (backend/app/routes/notify.py) forwards popups to the ntfy phone app; topic in `.env` as `PHONE_ALERT_TOPIC` (blank = off). Same key sent once per hour, so several tabs do not duplicate.
- Frontend `src/notify/phone.ts` `pushPhone()` is called by all four popup sources: Stock Scanner, paper desk entries/exits, real-trade assist (slots 5/7), Pine live alerts. Sent even when browser notifications are blocked. Read-only: nothing places orders.
- Tests: backend/tests/test_notify_phone.py. Typecheck clean.

## 3 Dec 2026 — Learn signals as watch-only cards

UI only; no paper, real-assist or order changes. Done at 00:00 IST, outside market hours.

- **Cards on the Chart and Learn tabs** (`learn/LearnWatcher.tsx`). An always-mounted `LearnWatcher` reads NIFTY50 and SENSEX 5m candles (plus the Nifty heavyweights for CMP) every 30 s in market hours, 10 min otherwise. It computes the same Learn signal book in a Web Worker (`watch.worker.ts`, `watchJob.ts`) and stores it in `learnWatchStore`. The open Learn tab also publishes its own book there, and the two are combined by signal id, with a resolved copy taking precedence over an open one.
  - **Card:** grey/blue with a dashed border, fixed at the bottom left, away from the LIVE TRADE banner. It shows the header "LEARN · watch only · not a trade", the setups and side, entry, SL, TP, R in points, a one-line "why", and each setup's live win rate from `summary.json` (e.g. "UNI live: 0/3"). There is no "I took it", no real-assist entry, no SL alerts and no phone push. The only button is × (hide).
  - **Merging:** signals with the same symbol, time, entry and side make one card, e.g. "FVG + OTE + UNI buy".
  - **Result:** once every merged setup has resolved, the card reads "TP ✓ +xR", "SL ✗ −1R", "expired", or per setup when the results differ. It hides 10 minutes after the last exit. The Signals tab keeps the history.
- **Sound:** off by default. A "Learn chime" toggle, on the cards and in the Learn header, plays a soft two-note sine chime (`learnChimePlan`). It differs from the real-assist square beeps and is persisted per browser. The Learn tab's old buy/sell sound and yellow alert banner were removed.
- Learn still never changes the tab title (`titleGuard.test.ts`).

Tests: `watchCards.test.ts` (8: merge, keep apart, outcomes and 10-minute hide, mixed results, union, win rate, header, chime differs from the assist sound) and `LearnWatcher.test.tsx` (6: card has no trade controls or title change, resolve then hide, win rates, silent by default and chime once when on, hide on ×, watcher fills the store).

## 3 Dec 2026 — Lighter session backend: scanner off, stock-candle cap, background resume, worker sweeps, frozen watchdog

Done at 16:42–17:30 IST, after the 16:10 cutoff. The session backend was not restarted (it takes effect at the next `npm run session`). Paper slots 2/4/5/6/7, real assist and the Nifty/SENSEX feed logic are unchanged.

**Why:** the 3 Dec session backend froze at 11:53. It used 75–95% CPU and 415 MB from then on, and `/api/health` did not answer within 5 s. The last stall dump in `data/logs/loop-stalls.log` shows the scan worker, the similar-days catch-up, the live futures-VWAP update and two `/api/symbols` requests all busy in `CandleStore.symbols()`. Every `meta()` or base-file lookup globbed all 96 candle folders, so one futures-VWAP refresh did about 9,000 globs while holding the GIL. A mid-day restart also took about 4 minutes before the port answered (11:42 → 11:46:44), because the paper catch-up ran before serving.

- **`SCANNER_ENABLED=false` (new default).** There is no scanner service, scan worker process, 5-minute scan loop or weekly ranking kick-off, and no stock keys go on the feed. `/api/scanner/snapshot` returns `{"enabled": false, "message": "Scanner disabled (config)"}`, which the Stock Scanner tab shows before it stops polling. Every other scanner route answers 503. Slot 8 stays off.
- **Stock candles:** `/api/candles` is async. Its read and JSON encoding run in a worker thread, and `NSE_EQ_*` reads go through their own 2-thread pool, so a burst waits there and never fills the shared pool. `/api/health` is `async` and answered on the loop. `CandleStore` checks the one symbol folder (with the same path-traversal guard), and the futures-VWAP volume scan skips stock folders. Measured CPU: `/api/symbols` went from 991 to 554 ms, one futures-VWAP volume load from 419 to 156 ms, and a stock base-file lookup from 2.48 to 0.02 ms.
- **Learn Heavyweights and Big trades load only on click.** Heavyweights used to load on page load, at every 5m candle, and on every replay step, both in the Learn tab and in the always-mounted watcher. Now `learnWatchStore.heavyOn` is set only by the Heavyweights or "Check now" button, and it is never persisted. `learn/stockCandles.ts` caches the candles: a live day is keyed by the latest Nifty 5m candle, and a replayed past day is fetched once and cut at the cursor. It allows at most 2 stock requests in flight. Big trades was already off until clicked.
- **Tick recorder is kept; it is light.** On today's 74,199 real frames it cost 3.5 µs per frame on the feed thread, about 0.5 s CPU over 2 h 53 min (under 0.1% of one core), with no drops. Frames without a wanted future (57,563 of them) are now dropped before the queue. `TICK_RECORDER_ENABLED=false` turns it off.
- **Workers:** on shutdown, the scanner Time Machine pool, the similar-days pool and the scan pool shut down, then every child process gets TERM, and KILL after 3 s (`app/runtime/children.py`; also registered with `atexit`). On startup, a background thread stops orphaned TradeBoss workers (parent gone, our venv's multiprocessing/Pine worker, or the Learn review's Node bundle). A live backend's workers are never touched.
- **The port answers immediately:** the paper resume runs in the background (`PaperRunner.resume_if_running_async`). The catch-up runs in a worker thread while the runner is `starting`, then the frames recorded meanwhile are replayed on the loop. The result is the same as the blocking resume (checked against the 5 Oct recording).
- **Watchdog:** health checks time out after 10 s. If a check has gone unanswered for 30 s during 09:15–15:30 IST on a weekday, every tab shows a red "BACKEND FROZEN — restart" banner and plays a two-tone siren, repeated every 30 s (`components/BackendWatchdog.tsx`). The tab that polls shares the result with other tabs over a BroadcastChannel. The siren needs audio already unlocked by a click (any sound toggle).
- **Test hygiene:** a `TestClient` lifespan used to write, and then delete, the real `data/live-state/backend.ownership`. Under test it now goes to a temp file.

**Before/after measurements** (in-process bench on cloned data, no port, no token; idle 40 s, then a 60 s simulated session: today's recorded frames at their real pace, three tabs loading the Learn heavyweights every 10 s, a futures-VWAP refresh every 5 s, and in the before run the 11:50 scan as the scheduler runs it):

| | before | after |
|---|---|---|
| idle RSS avg / peak (process + children) | 363 / 598 MB | 304 / 466 MB |
| idle CPU avg | 34.5% | 25.5% |
| idle health p95 / max | 136 / 262 ms | 32 / 78 ms |
| session RSS avg / peak | 470 / 805 MB | 443 / 613 MB |
| session CPU avg | 87.8% | 62.6% |
| session child processes (max) | 2 | 0 |
| session health p95 / max | 147 / 199 ms | 30 / 37 ms |
| children left after shutdown | 1 (resource tracker) | 0 |

Idle CPU in both runs is mostly the startup catch-up of the background jobs (similar-days predictions, Learn review), which run the same in both versions. In the bench, the backend has no token, so the feed's subscription and tick-recorder paths are measured separately.

Tests: `test_scanner_book.py` (disabled: no service, snapshot message, 503s, no stock keys), `test_candles_api.py` (six stock requests: peak 2 in flight while health and index candles still answer; symbol path guard), `test_live_ticks.py` (frames without a wanted future are never queued), `test_paper_restart.py` (background resume matches the blocking one and the loop never stalls ≥ 1 s), `test_runtime_children.py` (5), `stockCandles.test.ts` (5), `LearnWatcher.test.tsx` (no stock fetch on load; four after the ask), `ScannerPanel.test.tsx` (disabled message, one request only), `backendStore.test.ts` (timeout, unanswered clock), `BackendWatchdog.test.tsx` (3).

## 3 Dec 2026 — Trade notifications: full plan, SL moves, R and hold time, PAPER / REAL label

Text only: no change to slot logic, exits or real-assist rules. Done at 18:12 IST, after the 16:10 cutoff; the backend was not restarted.

- **Label:** every trade popup (desktop and phone) starts with PAPER or REAL. REAL comes only from the real assist on slots 5 and 7 (`modeOf` in `notify/tradeText.ts`). Everything from the paper engine, slots 5 and 7 included, and the scanner's slot 8, is PAPER. REAL uses 🟢 (entry, gain, SL up) or 🔴 (loss, SL near/hit, 15:10 reminder), ntfy priority 5, and a desktop notification that stays until dismissed. PAPER uses 🔔 and priority 3. PAPER popups go out 1 s after the poll so a REAL one from the same poll arrives first. `POST /api/notify/phone` takes an optional `priority` (1–5, default 4).
- **Entry:** title "🔔 PAPER · Slot 4 · BUY NIFTY 25550 PE 08 DEC 26", then "Entry · SL (−%) · TP (+%)" and "Risk · Reward (lots × size)". The plan follows the slot's own rule:
  - a fixed target shows TP and reward;
  - slots 5/6/7 (`premium_trail_10`) show "TP: none — trail SL +10% per +15%" (the actual rule, not "trail from peak");
  - REAL adds "Lock +1R at 2R: <price>" when that setting is on;
  - slot 2 (no rule) shows "SL/TP: none — exits on the opposite signal";
  - an ATR rule shows the index SL and TP;
  - a stop-order entry adds "trigger <index level>".
  - REAL entries use the assist ticket (limit, real lots, max loss); without a ticket they show the slot rule on the paper fill, without lots.
- **SL move:** "SL moved 128.93 → 141.82 (+0.0R → locked +1R)". These are new for the paper engine's trailing stop (no sound). REAL trail steps and the +1R lock show the same line plus "Move your real SL to …".
- **Exit:** "Exit 166.05 · stop · −1.0R · net −₹2,794 · 42 min". R uses the slot rule's stop fraction (premium) or the index stop (ATR). REAL exits use the real fill and units, net before charges, and add "Check your real position".
- Every message is at most three lines (title and up to two body lines).

Tests: `alerts.test.ts` (fixed-target entry with trigger, trailing slot 5 stays PAPER, no-rule slot, SL moves, exit with R and hold), `assistNotify.test.ts` (REAL trailing entry with the lock, REAL fixed target, REAL SL move, REAL exit, PAPER/REAL labels and order, three-line limit), `test_notify_phone.py` (priority).

## 3 Dec 2026 — Notifications: only REAL slots 5/7 and PAPER slot 4

Routing only. No change to slots, exits, real assist, sounds or the app UI; the Paper tab and trade lists still show every slot. Done at 20:55 IST.

- **Kept:** REAL alerts for slots 5 and 7 (entry, SL moves, SL near/hit, exit, 15:10 reminder), and PAPER slot 4 entry (with SL/TP) and exit.
- **Muted (no phone push, no desktop popup):** PAPER slots 2, 3, 5, 6, 7, 8 (scanner), 9 and any new slot. Paper SL moves never notify, slot 4 included.
- **Setting:** `NOTIFY_PAPER_SLOTS` (default `4`, comma-separated), served at `GET /api/notify/config` and read once by the page (`notify/routing.ts`). REAL alerts ignore it. `POST /api/notify/phone` also drops a PAPER push from an unlisted slot, so a page that has not reloaded cannot get past the setting.

Tests: `routing.test.ts` (slot 4 entry and exit sent; slots 2/6 entries and slot 4 SL move muted; REAL slot 5 sent while paper slot 5 is muted; the list comes from the backend) and `test_notify_phone.py` (route gate and config).

## 4 Dec 2026 — The feed no longer lists instrument folders on every frame

The backend froze at 12:10 and again at 14:07 (last log line: event-loop lag 8242 ms, stack inside `list_snapshots`). Every live frame called `current_index`, which walked every dated snapshot folder. A mid-day restart did it again for each replayed frame while similar-days catch-up and the Learn review thread were also awake.

- The snapshot path and the parsed index stay in memory. The folder is listed once at startup and again after the 08:30 download (`refresh_snapshot_index`), not per frame.
- The spread recorder retargets at most once an exchange minute, and not at all while a catch-up replay is running.
- Similar-days snapshots stay off unless `SIMILAR_ENABLED=true`. Learn's signal review runs after 15:30, not during the session.
- Candle symbols, option-history parquet names, footprint days and paper day files keep a cached index instead of listing on each request.
- Catch-up yields once per replayed frame so the worker does not hold the GIL across the whole morning.

Replay of `data/feed-recordings/2026-12-04.bin` from 09:15 to 14:10 through catch-up: loop lag 575 ms while a wake still listed the folders (one listing took 550 ms), 108 ms once the index was cached. With catch-up yielding each frame, later runs of that replay stayed at 56–76 ms and `/api/health` answered throughout. The backend was not started.
