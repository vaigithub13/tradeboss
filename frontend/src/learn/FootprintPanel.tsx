import { useEffect, useMemo, useRef, useState } from "react";

import {
  ROW_SIZES,
  cellTone,
  closedBars,
  defaultRow,
  deltaLabel,
  deltaShort,
  fetchFootprint,
  fpMinutes,
  hasFootprint,
  lotOf,
  lots,
  priceSpan,
  signalColumn,
  type DeltaTag,
  type FpResponse,
} from "./footprint";
import type { WatchSignal } from "./signals";
import { learnAxisTime } from "./time";

const COL = 112;
const ROW_H = 16;
const AXIS = 64;
const HEAD = 22;
const POLL_MS = 5000;

interface Props {
  symbol: string;
  timeframe: string;
  day: string;
  /** today's live session: refresh every few seconds */
  live: boolean;
  /** replay cursor (epoch s); only bars closed by then are shown */
  cursor: number | null;
  signals: readonly WatchSignal[];
  /** Δ tag per signal id, from the 5-minute footprint (same rule as the review) */
  tags: Readonly<Record<string, DeltaTag>>;
}

export function FootprintPanel({ symbol, timeframe, day, live, cursor, signals, tags }: Props) {
  const minutes = fpMinutes(timeframe);
  const [row, setRow] = useState(() => defaultRow(minutes, symbol));
  const [data, setData] = useState<FpResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const placed = useRef<string>("");

  useEffect(() => setRow(defaultRow(minutes, symbol)), [minutes, symbol]);

  useEffect(() => {
    if (!hasFootprint(symbol)) return;
    let stop = false;
    const load = () =>
      fetchFootprint(symbol, day, minutes, row)
        .then((body) => {
          if (!stop) {
            setData(body);
            setError(null);
          }
        })
        .catch(() => !stop && setError("The footprint could not load. Is the backend running?"));
    void load();
    const timer = live ? window.setInterval(load, POLL_MS) : undefined;
    return () => {
      stop = true;
      if (timer) window.clearInterval(timer);
    };
  }, [symbol, day, minutes, row, live]);

  const bars = useMemo(() => closedBars(data?.bars ?? [], minutes, live ? null : cursor), [data, minutes, cursor, live]);
  const span = useMemo(() => priceSpan(bars, row), [bars, row]);
  const lot = lotOf(symbol, data?.lot);
  const maxCell = useMemo(() => Math.max(1, ...bars.flatMap((bar) => bar.rows.map((cell) => cell.s + cell.b))), [bars]);
  const marks = useMemo(() => {
    const out = new Map<number, { side: "buy" | "sell"; tag: DeltaTag; setup: string }[]>();
    for (const signal of signals) {
      if (signal.symbol !== symbol) continue;
      const col = signalColumn(bars, signal, minutes);
      if (col < 0) continue;
      const list = out.get(col) ?? [];
      list.push({ side: signal.side, tag: tags[signal.id] ?? "", setup: signal.setup });
      out.set(col, list);
    }
    return out;
  }, [signals, symbol, bars, minutes, tags]);

  // Open at the newest bar, centred on its close; keep the place on refreshes.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !span || bars.length === 0) return;
    const key = `${symbol}|${day}|${minutes}|${row}`;
    if (placed.current === key && live) {
      const nearEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - COL * 1.5;
      if (nearEnd) el.scrollLeft = el.scrollWidth;
      return;
    }
    placed.current = key;
    const last = bars[bars.length - 1]!;
    el.scrollLeft = el.scrollWidth;
    el.scrollTop = Math.max(0, ((span.top - last.c) / row) * ROW_H - el.clientHeight / 2);
  }, [bars, span, symbol, day, minutes, row, live]);

  if (!hasFootprint(symbol)) {
    return (
      <section className="fp" data-testid="learn-footprint">
        <p className="fp-note">No footprint for {symbol}: it has no futures recording. Switch to NIFTY or BANKNIFTY.</p>
      </section>
    );
  }

  const width = AXIS + bars.length * COL;
  const height = (span?.rows ?? 0) * ROW_H;
  const yOf = (price: number) => (span ? Math.round(((span.top - price) / row) * ROW_H) : 0);
  const axis: number[] = [];
  if (span) for (let i = 0; i < span.rows; i += 1) axis.push(span.top - i * row);

  return (
    <section className="fp" data-testid="learn-footprint">
      <div className="fp-bar">
        <b>Footprint</b>
        <span>{data?.future ?? "near-month future"} · {minutes}m · estimated · sell × buy in lots</span>
        <label>
          Row
          <select aria-label="Footprint row size" value={row} onChange={(e) => setRow(Number(e.target.value))}>
            {ROW_SIZES.map((size) => (
              <option key={size} value={size}>{symbol === "BANKNIFTY" ? size * 2 : size} pts</option>
            ))}
          </select>
        </label>
        <button type="button" className="ghost" onClick={() => setHelp((on) => !on)}>{help ? "Hide help" : "How to read"}</button>
        {live && <span className="fp-live">● live</span>}
      </div>
      {help && (
        <div className="fp-help">
          <p><b>Each cell</b> is one price row of the future: left = lots sold at the bid (sellers hitting), right = lots bought at the ask (buyers lifting). Green rows were won by buyers, red by sellers.</p>
          <p><b>Bold coloured numbers</b> are imbalances: buyers at a price 3× the sellers one row lower (or the mirror). Three stacked imbalances are a strong push. <b>Yellow box</b> = POC, the row with the most volume.</p>
          <p><b>Δ</b> = buy − sell for the candle, <b>CVD</b> = running Δ for the day. A sweep with heavy selling that fails to go lower (absorption), then Δ turning positive, supports a BUY.</p>
          <p><b>Δ✓ / Δ✗</b> on a signal: the signal candle&apos;s Δ points the trade&apos;s way with at least 10% of its volume. The review saves this tag, so the Signals tab can compare Δ✓ and Δ✗ win rates after a few weeks.</p>
          <p className="muted">Estimate: Upstox sends snapshots (about one a second), not every trade. Volume between two snapshots is booked at the last price, and its side comes from the bid/ask just before. The index has no volume, so this is the future; its price sits a little above the index.</p>
        </div>
      )}
      {error && <p className="fp-note">{error}</p>}
      {!error && data && bars.length === 0 && <p className="fp-note">{data.note ?? "No footprint bars yet for this day."}</p>}
      {bars.length > 0 && span && (
        <>
          <div
            className="fp-scroll"
            ref={scroller}
            onScroll={(e) => {
              if (strip.current) strip.current.scrollLeft = e.currentTarget.scrollLeft;
            }}
          >
            <div className="fp-grid" style={{ width, height: height + HEAD }}>
              <div className="fp-axis" style={{ height: height + HEAD }}>
                {axis.map((price) => (
                  <div key={price} className="fp-tick" style={{ top: HEAD + yOf(price) }}>{price.toFixed(row < 1 ? 2 : 0)}</div>
                ))}
              </div>
              {bars.map((bar, index) => {
                const left = AXIS + index * COL;
                const mark = marks.get(index);
                const up = bar.c >= bar.o;
                return (
                  <div key={bar.t} className="fp-col" style={{ left, width: COL, height: height + HEAD }} title={`${learnAxisTime(bar.t)} IST · O ${bar.o} H ${bar.h} L ${bar.l} C ${bar.c}`}>
                    <div className="fp-time">
                      {learnAxisTime(bar.t).slice(-5)}
                      {mark?.map((m, i) => (
                        <span key={i} className={`fp-sig ${m.side}`} title={`${m.setup} ${m.side.toUpperCase()} · ${deltaLabel(m.tag)}`}>
                          {m.side === "buy" ? "▲" : "▼"}{deltaShort(m.tag)}
                        </span>
                      ))}
                    </div>
                    <div
                      className={`fp-candle ${up ? "up" : "down"}`}
                      style={{ top: HEAD + yOf(Math.floor(bar.h / row) * row), height: Math.max(2, yOf(Math.floor(bar.l / row) * row) - yOf(Math.floor(bar.h / row) * row) + ROW_H) }}
                    />
                    {bar.rows.map((cell) => (
                      <div
                        key={cell.p}
                        className={`fp-cell${cell.p === bar.poc ? " poc" : ""}`}
                        style={{ top: HEAD + yOf(cell.p), background: cellTone(cell, maxCell) }}
                      >
                        <span className={cell.imb === "sell" ? "imb-s" : ""}>{lots(cell.s, lot)}</span>
                        <span className="x">×</span>
                        <span className={cell.imb === "buy" ? "imb-b" : ""}>{lots(cell.b, lot)}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="fp-strip" ref={strip}>
            <div style={{ width, position: "relative" }}>
              {(["Δ", "Vol", "CVD"] as const).map((name, line) => (
                <div key={name} className="fp-stat" style={{ top: line * 18 }}>
                  <span className="fp-stat-name" style={{ width: AXIS }}>{name}</span>
                  {bars.map((bar, index) => {
                    const value = name === "Δ" ? bar.delta : name === "Vol" ? bar.vol : bar.cvd;
                    const tone = name === "Vol" ? "" : value > 0 ? "pos" : value < 0 ? "neg" : "";
                    return (
                      <span key={bar.t} className={`fp-num ${tone}`} style={{ left: AXIS + index * COL, width: COL }}>
                        {name !== "Vol" && value > 0 ? "+" : ""}{lots(value, lot)}
                        {name === "Δ" && bar.stacked ? (bar.stacked === "buy" ? " ⇈" : " ⇊") : ""}
                      </span>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
