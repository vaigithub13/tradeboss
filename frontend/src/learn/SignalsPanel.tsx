import { useState } from "react";

import { mmss } from "./countdown";
import { setupLabel, type BreakdownRow, type PlanCard, type SignalBook, type WatchSignal } from "./signals";
import { emptySymbolBook, type SavedStats, type SignalsSummary, type SymbolBook } from "./signalLog";
import { deltaLabel, hasFootprint, type DeltaTag } from "./footprint";
import { CMP_MAX_RISK } from "./signals";
import type { ComponentState, StockRow } from "./components";
import { learnAxisTime } from "./time";

const SETUPS = ["SWP", "FVG", "AMD"] as const;
const COMPARE = ["FVG★", "FVG·", "UNI", "OTE", "CMP", "CMP★", "CMP·"] as const;
const NAMES = ["NIFTY50", "SENSEX", "BANKNIFTY"] as const;

function pct(rate: number | null): string {
  return rate == null ? "—" : `${Math.round(rate * 10) / 10}%`;
}

function num(value: number | null): string {
  return value == null ? "—" : `${Math.round(value * 100) / 100}`;
}

function StatLine({ stats }: { stats: SavedStats }) {
  return (
    <div className="sig-stats">
      <span><b>{stats.signals}</b> signals</span>
      <span><b>{stats.tp}</b> TP</span>
      <span><b>{stats.sl}</b> SL</span>
      <span><b>{stats.expired}</b> expired</span>
      <span>win <b>{pct(stats.winRate)}</b></span>
      <span>R <b>{num(stats.totalR)}</b></span>
    </div>
  );
}

function SetupTable({ book }: { book: SymbolBook }) {
  return (
    <table className="mini">
      <thead>
        <tr><th>Setup</th><th>Signals</th><th>TP</th><th>SL</th><th>Expired</th><th>Win</th><th>Avg R</th></tr>
      </thead>
      <tbody>
        {SETUPS.map((name) => (
          <tr key={name}>
            <td>{name}</td>
            <td>{book[name].signals}</td>
            <td>{book[name].tp}</td>
            <td>{book[name].sl}</td>
            <td>{book[name].expired}</td>
            <td>{pct(book[name].winRate)}</td>
            <td>{num(book[name].avgR)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function SignalsPanel({
  symbol,
  book,
  summary,
  reviewNote,
  onReview,
  clock,
  paused = false,
  deltaTags = {},
  components,
  componentsLoaded = false,
  componentsRequested = true,
  onCheckComponents,
}: {
  symbol: string;
  book: SignalBook;
  summary: SignalsSummary | null;
  reviewNote: string | null;
  onReview: () => void;
  /** Seconds since epoch for the plan countdowns. Replay passes the cursor. */
  clock?: number;
  paused?: boolean;
  /** Δ tag per signal id from today's futures footprint */
  deltaTags?: Readonly<Record<string, DeltaTag>>;
  /** Nifty heavyweights now; undefined for other symbols */
  components?: ComponentState | null;
  componentsLoaded?: boolean;
  /** false until the user asks for the heavyweights: their stock candles never load on page load */
  componentsRequested?: boolean;
  onCheckComponents?: () => void;
}) {
  const live = summary?.live.bySymbol[symbol] ?? emptySymbolBook();
  const history = summary?.history?.bySymbol[symbol] ?? null;
  return (
    <div data-testid="learn-signals">
      <p className="watch" data-testid="learn-signals-banner">
        👀 Watch only — these are not trades. Each one is scored automatically.
      </p>
      <p className="muted">⏳ Waiting → 📍 In zone, watching each 5-minute close → signal or cancel. One signal per setup per day. No new entry after 15:00. An open signal expires at 15:15.</p>
      {book.notes.map((note) => <p key={note} className="muted">{note}</p>)}
      {components !== undefined && <Heavyweights state={components} loaded={componentsLoaded} requested={componentsRequested} onCheck={onCheckComponents} />}
      <h3>Plans</h3>
      {book.plans.length === 0 && <p>No plan on the closed 5-minute candles yet.</p>}
      {book.plans.map((plan) => (
        <article key={`${plan.setup}-${plan.side}-${plan.n}`} className="plan">
          <b>{plan.state === "in_zone" ? "📍 In zone" : "⏳ Waiting"} · {setupLabel(plan.setup)} {plan.side.toUpperCase()}</b>
          <p>{plan.title}</p>
          {plan.waitText && <p data-testid="learn-plan-wait"><b>{waitLine(plan, clock, paused)}</b></p>}
          <p>{plan.trigger}</p>
          <p className="muted">{plan.invalid}</p>
          <p>
            {plan.distance === 0 ? "At the zone" : `${Math.abs(Math.round(plan.distance))} pts ${plan.distance > 0 ? "above" : "below"} price`}
            {" · "}SL {plan.sl}{plan.approx ? " (approx)" : ""} · TP {plan.tpNote}
            {plan.r != null ? ` · ${plan.r}R from here` : ""}
          </p>
        </article>
      ))}
      {book.done.length > 0 && (
        <>
          <h3>Finished plans</h3>
          {book.done.slice(-8).map((item) => (
            <p key={`${item.time}-${item.title}`} className="muted">{item.title}: {item.text}</p>
          ))}
        </>
      )}
      <h3>Results since start</h3>
      {summary ? <StatLine stats={live.all} /> : <p>Saved results are unavailable until the review runs.</p>}
      {summary && <SetupTable book={live} />}
      <h3>history (no costs)</h3>
      {history ? (
        <>
          <p className="muted">{summary?.history?.from} – {summary?.history?.to}. Win % and average R, with no costs.</p>
          <SetupTable book={history} />
        </>
      ) : <p className="muted">Historical scores appear here after the backfill is written.</p>}
      <h3>FVG★ and FVG·</h3>
      <p className="muted">FVG★ is an FVG signal inside an OB+FVG zone. FVG· is a plain FVG. After enough signals this shows whether the overlap really helps. UNI is a Unicorn rejection. OTE is a rejection inside the 62–79% band. The last column subtracts ₹110.</p>
      <table className="mini">
        <thead>
          <tr><th>Setup</th><th>n</th><th>Win</th><th>Avg R</th><th>Avg R after ₹110</th><th>History n</th><th>History win</th><th>History avg R</th><th>History after ₹110</th></tr>
        </thead>
        <tbody>
          {COMPARE.map((name) => {
            const here = book.stats[name];
            const past = history?.[name];
            return (
              <tr key={name}>
                <td>{name}</td>
                <td>{here.signals}</td>
                <td>{pct(here.winRate)}</td>
                <td>{num(here.avgR)}</td>
                <td>{num(here.avgRNet)}</td>
                <td>{past?.signals ?? "—"}</td>
                <td>{pct(past?.winRate ?? null)}</td>
                <td>{past ? num(past.avgR) : "—"}</td>
                <td>{past ? num(past.avgRNet ?? null) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {hasFootprint(symbol) && <DeltaTable live={live} />}
      <CrtTable book={book} summary={summary} />
      <WhatWorks rows={history?.breakdown ?? []} windowRows={book.breakdown} />
      <h3>By symbol</h3>
      <table className="mini">
        <thead>
          <tr><th></th><th>Signals</th><th>Win</th><th>Total R</th><th>History win</th><th>History avg R</th></tr>
        </thead>
        <tbody>
          {NAMES.map((name) => {
            const row = summary?.live.bySymbol[name];
            const past = summary?.history?.bySymbol[name];
            return (
              <tr key={name}>
                <td>{name === "NIFTY50" ? "NIFTY" : name}</td>
                <td>{row?.all.signals ?? "—"}</td>
                <td>{pct(row?.all.winRate ?? null)}</td>
                <td>{row ? num(row.all.totalR) : "—"}</td>
                <td>{pct(past?.all.winRate ?? null)}</td>
                <td>{past ? num(past.all.avgR) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <h3>Signals on this chart</h3>
      <SignalList signals={book.signals} tags={deltaTags} footprint={hasFootprint(symbol)} />
      <p>
        <button type="button" className="ghost" onClick={onReview}>Run the review now</button>
      </p>
      {reviewNote && <p className="muted">{reviewNote}</p>}
    </div>
  );
}

export function waitLine(plan: Pick<PlanCard, "waitText" | "waitUntil">, clock: number | undefined, paused: boolean): string {
  if (!plan.waitText) return "";
  if (plan.waitUntil == null || clock == null) return plan.waitText;
  if (paused) return `${plan.waitText} — replay, clock paused`;
  const left = plan.waitUntil - clock;
  return left > 0 ? `${plan.waitText} — in ${mmss(left)}` : `${plan.waitText} — closing now`;
}

const CRT_ROWS = ["CRT75", "CRTD"] as const;

function CrtTable({ book, summary }: { book: SignalBook; summary: SignalsSummary | null }) {
  return (
    <>
      <h3>CRT — Candle Range Theory</h3>
      <p className="muted">
        75m candles from 09:15 and the daily candle. Candle 2 sweeps one side and closes back inside, then the first 5m BOS/CHoCH toward the other side is the entry. SL beyond the sweep. TP the other side of the range, taken only at 2R or more. One per timeframe per day. History {summary?.history ? `${summary.history.from} – ${summary.history.to}` : "fills in after the backfill"}; avg R with no costs and after ₹110.
      </p>
      <table className="mini" data-testid="learn-crt-table">
        <thead>
          <tr><th>Setup</th><th>Index</th><th>n</th><th>Win</th><th>Avg R</th><th>After ₹110</th></tr>
        </thead>
        <tbody>
          {CRT_ROWS.map((name) => (
            <tr key={`${name}-window`}>
              <td>{setupLabel(name)}</td>
              <td>this window</td>
              <td>{book.stats[name].signals}</td>
              <td>{pct(book.stats[name].winRate)}</td>
              <td>{num(book.stats[name].avgR)}</td>
              <td>{num(book.stats[name].avgRNet)}</td>
            </tr>
          ))}
          {CRT_ROWS.flatMap((name) => NAMES.map((index) => {
            const past = summary?.history?.bySymbol[index]?.[name];
            return (
              <tr key={`${name}-${index}`} className={past && past.signals < 50 ? "dim" : ""}>
                <td>{setupLabel(name)}</td>
                <td>{index === "NIFTY50" ? "NIFTY" : index}</td>
                <td>{past?.signals ?? "—"}</td>
                <td>{pct(past?.winRate ?? null)}</td>
                <td>{past ? num(past.avgR) : "—"}</td>
                <td>{past ? num(past.avgRNet ?? null) : "—"}</td>
              </tr>
            );
          }))}
        </tbody>
      </table>
    </>
  );
}

function WhatWorks({ rows, windowRows }: { rows: BreakdownRow[]; windowRows: BreakdownRow[] }) {
  const [net, setNet] = useState(false);
  const shown = rows.length ? rows : windowRows;
  return (
    <>
      <h3>What works</h3>
      <p className="muted">
        {rows.length ? "History, no costs." : "This loaded window. History fills in after the backfill."}
        {" "}₹110 per trade is divided by the stop in points times the current lot (Nifty 65, Sensex 20, Bank Nifty 30). Older lot sizes are not applied. A cell with fewer than 50 signals is grey.
      </p>
      <p>
        <button type="button" className="ghost" aria-pressed={net} onClick={() => setNet((on) => !on)}>
          {net ? "Showing R after ₹110" : "Show R after ₹110"}
        </button>
      </p>
      {shown.length === 0 && <p>No closed signal to split yet.</p>}
      {shown.length > 0 && (
        <table className="mini">
          <thead>
            <tr><th>Split</th><th>n</th><th>Win</th><th>{net ? "Avg R net" : "Avg R"}</th><th></th></tr>
          </thead>
          <tbody>
            {shown.slice(0, 24).map((row) => (
              <tr key={`${row.setup}-${row.slot}-${row.trend15}-${row.level}-${row.expiry}`} className={row.n < 50 ? "dim" : ""}>
                <td>{setupLabel(row.setup)} · {row.slot} · {row.trend15 === "flat" ? "no 15m trend" : `${row.trend15} 15m`} · {row.level} · {row.expiry ? "expiry" : "not expiry"}</td>
                <td>{row.n}</td>
                <td>{pct(row.winRate)}</td>
                <td>{num(net ? row.avgRNet : row.avgR)}</td>
                <td>{row.verdict}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function mark(point: number): string {
  return point > 0 ? "▲" : point < 0 ? "▼" : "·";
}

function biasWord(row: StockRow): string {
  return row.bias === "bull" ? "Bullish" : row.bias === "bear" ? "Bearish" : "Mixed";
}

function Heavyweights({ state, loaded, requested = true, onCheck }: {
  state: ComponentState | null;
  loaded: boolean;
  requested?: boolean;
  onCheck?: () => void;
}) {
  const tone = state?.verdict.direction === "up" ? "up" : state?.verdict.direction === "down" ? "down" : "flat";
  return (
    <section className="heavy" data-testid="learn-heavyweights-card">
      <h3>
        Heavyweights{" "}
        {onCheck && <button type="button" className="ghost" onClick={onCheck}>Check now</button>}
      </h3>
      {!state ? (
        <p className="muted" data-testid="learn-heavyweights-idle">
          {!requested
            ? "Not loaded. Click Check now (or Heavyweights) to load HDFC Bank, ICICI Bank, Reliance and Airtel."
            : loaded
            ? "Waiting for closed 5-minute candles of all four stocks today."
            : "Loading HDFC Bank, ICICI Bank, Reliance and Airtel… If this stays, their candles are missing (the Stock Scanner's live subscribe feeds them)."}
        </p>
      ) : (
        <>
          <p className={`verdict ${tone}`} data-testid="learn-heavyweights-verdict">
            <b>{state.verdict.text}</b>
            <span className="muted"> · as of {learnAxisTime(state.asOf)} IST</span>
          </p>
          <table className="mini">
            <thead>
              <tr><th>Stock</th><th title="≈ Nifty 50 weight, NSE 31 Aug 2026">Wt%</th><th title="close vs today's open">Open</th><th title="close vs today's VWAP">VWAP</th><th title="last 5m BOS / CHoCH">Struct</th><th title="close beyond yesterday's high / low">PDH/L</th><th>Read</th></tr>
            </thead>
            <tbody>
              {state.rows.map((row) => (
                <tr key={row.id} className={row.bias}>
                  <td title={`close ${row.close} · open ${row.open} · VWAP ${row.vwap}`}>{row.label}</td>
                  <td>{row.weight}</td>
                  <td>{mark(row.points.open)}</td>
                  <td>{mark(row.points.vwap)}</td>
                  <td>{mark(row.points.trend)}</td>
                  <td>{mark(row.points.prevDay)}</td>
                  <td><b>{biasWord(row)}</b> {row.score > 0 ? `+${row.score}` : row.score}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {state.warnings.map((warning) => <p key={warning} className="warnline">⚠ {warning}</p>)}
        </>
      )}
      <p className="muted">
        CMP setup: each stock scores +1/−1 for close vs today&apos;s open, vs VWAP, its last 5m BOS/CHoCH, and a close beyond yesterday&apos;s high/low; +2 or more is Bullish, −2 or less Bearish. When 3 of 4 agree, Nifty&apos;s own 5m price action gives the entry that way: a BOS/CHoCH, or a rejection candle after a pullback. SL beyond the trigger swing (the trigger candle and the two before); skipped if that is more than {CMP_MAX_RISK} points. TP 2R. One open at a time, two a day at most, 09:30–15:00. CMP★ = all four agree.
      </p>
    </section>
  );
}

function DeltaTable({ live }: { live: SymbolBook }) {
  const rows = [
    ["Δ✓ order flow agrees", live["Δ✓"]],
    ["Δ✗ order flow disagrees", live["Δ✗"]],
  ] as const;
  return (
    <>
      <h3>Order flow (footprint Δ)</h3>
      <p className="muted">
        Each Nifty / Bank Nifty signal is tagged at the review: Δ✓ when the signal candle&apos;s futures delta points the trade&apos;s way with at least 10% of its volume. After a few weeks this shows whether order flow really removes bad entries. Saved signals only, from the day the footprint was added.
      </p>
      <table className="mini">
        <thead>
          <tr><th>Tag</th><th>n</th><th>TP</th><th>SL</th><th>Win</th><th>Avg R</th></tr>
        </thead>
        <tbody>
          {rows.map(([name, stats]) => (
            <tr key={name}>
              <td>{name}</td>
              <td>{stats?.signals ?? 0}</td>
              <td>{stats?.tp ?? 0}</td>
              <td>{stats?.sl ?? 0}</td>
              <td>{pct(stats?.winRate ?? null)}</td>
              <td>{num(stats?.avgR ?? null)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function SignalList({ signals, tags, footprint }: { signals: WatchSignal[]; tags: Readonly<Record<string, DeltaTag>>; footprint: boolean }) {
  if (signals.length === 0) return <p>No scored signal in the loaded 5-minute window.</p>;
  return (
    <ul className="sig-list">
      {[...signals].reverse().map((signal) => (
        <li key={signal.id}>
          <b>{learnAxisTime(signal.time)} IST · {setupLabel(signal.setup)} {signal.side.toUpperCase()} · {signal.status}</b>
          <br />
          {signal.why}
          <br />
          <span className="muted">entry {signal.entry} · SL {signal.sl} · TP {signal.tp} ({signal.tpNote}){signal.r != null ? ` · ${signal.r}R` : ""}</span>
          {footprint && tags[signal.id] && (
            <>
              <br />
              <span className={`delta-tag ${tags[signal.id]}`}>{deltaLabel(tags[signal.id]!)}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
