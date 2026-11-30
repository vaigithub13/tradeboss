import { useEffect, useRef } from "react";
import {
  CandlestickSeries,
  createChart,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";

import { formatCrosshairTime, formatTick } from "../chart/format";
import { useLiveTradeStore, type PremiumFeed } from "../store/liveTradeStore";
import { usePaperStore } from "../store/paperStore";
import { useThemeStore } from "../store/themeStore";
import { candleColors, chartThemeOptions } from "../ui/theme";
import type { AssistRecord } from "./assist";
import {
  lockStop,
  nextTrail,
  PAPER_BOX_SLOT,
  paperBoxLevels,
  pnlRupees,
  progressToTarget,
  REAL_BOX_SLOT,
  realBoxLevels,
  rMultiple,
  signed,
  signedRupees,
  unitsOf,
  type BoxLevel,
  type PremiumBar,
} from "./liveTrade";
import { PositionBoxPrimitive } from "./positionBoxPrimitive";

const LINE_COLORS: Record<BoxLevel["role"], string> = {
  entry: "#38bdf8",
  stop: "#ef4444",
  r1: "#22c55e",
  r2: "#22c55e",
  r3: "#16a34a",
  lock: "#f59e0b",
  target: "#16a34a",
};

export function levelText(level: BoxLevel): string {
  return level.role === "entry" ? `${level.label} ${level.price.toFixed(2)}` : `${level.label} ${level.price.toFixed(2)} · ${signedRupees(level.rupees)}`;
}

/** 1m premium candles of the traded contract with the position box and its level lines. */
export function PositionBoxChart({ bars, ltp, entryTime, entry, stop, top, levels, style }: {
  bars: readonly PremiumBar[];
  ltp: number | null;
  entryTime: number;
  entry: number;
  stop: number;
  top: number;
  levels: readonly BoxLevel[];
  style: "real" | "paper";
}) {
  const el = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const boxRef = useRef<PositionBoxPrimitive | null>(null);
  const linesRef = useRef<IPriceLine[]>([]);
  const rangeRef = useRef({ lo: stop, hi: top });
  const theme = useThemeStore((s) => s.theme);
  rangeRef.current = { lo: Math.min(stop, entry), hi: Math.max(top, entry) };

  useEffect(() => {
    const node = el.current;
    if (!node) return;
    let chart: IChartApi;
    try {
      chart = createChart(node, {
        ...chartThemeOptions(useThemeStore.getState().theme),
        autoSize: true,
        timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 4, tickMarkFormatter: (time: Time) => formatTick(Number(time), "time") },
        localization: { timeFormatter: (time: Time) => formatCrosshairTime(Number(time), "1m") },
      });
    } catch {
      return; // no canvas (tests): the level table below still shows every number
    }
    const series = chart.addSeries(CandlestickSeries, {
      ...candleColors(useThemeStore.getState().theme),
      borderVisible: false,
      priceLineVisible: false,
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const out = base();
        const { lo, hi } = rangeRef.current;
        const minValue = Math.min(out?.priceRange.minValue ?? lo, lo);
        const maxValue = Math.max(out?.priceRange.maxValue ?? hi, hi);
        return { priceRange: { minValue, maxValue }, margins: { above: 8, below: 8 } };
      },
    });
    const box = new PositionBoxPrimitive();
    series.attachPrimitive(box);
    chartRef.current = chart;
    seriesRef.current = series;
    boxRef.current = box;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      boxRef.current = null;
      linesRef.current = [];
    };
  }, []);

  useEffect(() => {
    chartRef.current?.applyOptions(chartThemeOptions(theme));
    seriesRef.current?.applyOptions(candleColors(theme));
  }, [theme]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const data = bars.length > 0
      ? bars.map((b) => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close }))
      : ltp != null
        ? [{ time: (Math.floor(Date.now() / 60_000) * 60) as UTCTimestamp, open: ltp, high: ltp, low: ltp, close: ltp }]
        : [];
    series.setData(data);
  }, [bars, ltp]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    for (const line of linesRef.current) series.removePriceLine(line);
    linesRef.current = levels.map((level) => series.createPriceLine({
      price: level.price,
      color: LINE_COLORS[level.role],
      lineWidth: style === "real" && (level.role === "entry" || level.role === "stop") ? 2 : 1,
      lineStyle: style === "paper" || level.role === "lock" ? LineStyle.Dashed : LineStyle.Solid,
      axisLabelVisible: true,
      title: levelText(level),
    }));
    boxRef.current?.setShape({ entryTime, entry, stop, top, style });
  }, [levels, entryTime, entry, stop, top, style]);

  return <div ref={el} className="h-56 w-full" data-testid={`live-box-chart-${style}`} />;
}

function LevelTable({ levels, testId }: { levels: readonly BoxLevel[]; testId: string }) {
  return (
    <table className="mt-1 w-full text-left text-[11px] tabular-nums" data-testid={testId}>
      <tbody>
        {levels.map((level) => (
          <tr key={`${level.role}-${level.label}`} data-testid={`${testId}-${level.role}`}>
            <td className="pr-2 text-white/50">{level.label}</td>
            <td className="pr-2">{level.price.toFixed(2)}</td>
            <td>{level.role === "entry" ? "—" : signedRupees(level.rupees)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RealTradeBox({ rec, feed, peak, lockOn }: {
  rec: AssistRecord;
  feed: PremiumFeed | undefined;
  peak: number | null;
  lockOn: boolean;
}) {
  const entry = rec.fill_price ?? 0;
  const units = unitsOf(rec);
  const stop = rec.stop ?? entry * 0.9;
  const box = realBoxLevels(entry, stop, units);
  const ltp = feed?.ltp ?? null;
  const r = ltp == null ? null : rMultiple(ltp, entry);
  const peakR = peak == null ? null : rMultiple(peak, entry);
  const next = nextTrail(entry, peak ?? entry);
  const locked = stop >= lockStop(entry) - 1e-9;
  return (
    <section className="rounded border-2 border-sky-400 p-2" data-testid="live-box-real">
      <h3 className="flex items-center gap-2 text-xs font-bold">
        <span className="rounded bg-sky-500 px-1.5 py-0.5 text-white">REAL · Slot {rec.slot}</span>
        <span className="truncate">{rec.contract}</span>
      </h3>
      <PositionBoxChart
        bars={feed?.bars ?? []}
        ltp={ltp}
        entryTime={rec.entry_time ?? rec.fill_time}
        entry={entry}
        stop={stop}
        top={box.top}
        levels={box.levels}
        style="real"
      />
      <div className="mt-1 grid grid-cols-2 gap-x-3 text-[11px] tabular-nums" data-testid="live-box-real-progress">
        <span>Now {r == null ? "—" : `${signed(r)}R`}</span>
        <span>P&L {ltp == null ? "—" : signedRupees(pnlRupees(ltp, entry, units))}</span>
        <span>Peak {peakR == null ? "—" : `${signed(peakR)}R`}{peak != null ? ` (${peak.toFixed(2)})` : ""}</span>
        <span>1R = ₹{box.r.toFixed(2)} premium</span>
        <span className="col-span-2" data-testid="live-box-next-trail">
          Next trail: at {next.at.toFixed(2)} → SL {Math.max(next.stop, stop).toFixed(2)}
          {lockOn && !locked && ` · lock +1R (SL ${lockStop(entry).toFixed(2)}) at ${box.levels.find((l) => l.role === "lock")?.price.toFixed(2)}`}
          {locked && " · +1R locked"}
        </span>
      </div>
      {r != null && (
        <div className="mt-1 h-1.5 w-full rounded bg-red-500/30" aria-hidden>
          <div className="h-1.5 rounded bg-emerald-500" style={{ width: `${Math.max(0, Math.min(100, (r / 3) * 100))}%` }} />
        </div>
      )}
      <LevelTable levels={box.levels} testId="live-box-real-levels" />
    </section>
  );
}

export interface PaperPosition {
  slot: string;
  symbol: string;
  entry: number;
  units: number;
  entryTime: number;
}

export function PaperTradeBox({ pos, feed }: { pos: PaperPosition; feed: PremiumFeed | undefined }) {
  const box = paperBoxLevels(pos.entry, pos.units);
  const ltp = feed?.ltp ?? null;
  const pct = ltp == null ? null : progressToTarget(ltp, pos.entry, box.target);
  return (
    <section className="rounded border border-dashed border-slate-400/70 p-2 opacity-80" data-testid="live-box-paper">
      <h3 className="flex items-center gap-2 text-xs font-medium text-slate-400">
        <span className="rounded border border-dashed border-slate-400 px-1.5 py-0.5">PAPER · Slot {pos.slot}</span>
        <span className="truncate">{pos.symbol}</span>
      </h3>
      <PositionBoxChart
        bars={feed?.bars ?? []}
        ltp={ltp}
        entryTime={pos.entryTime}
        entry={pos.entry}
        stop={box.stop}
        top={box.target}
        levels={box.levels}
        style="paper"
      />
      <div className="mt-1 flex gap-3 text-[11px] tabular-nums text-slate-400" data-testid="live-box-paper-progress">
        <span>{pct == null ? "Progress —" : `${pct.toFixed(0)}% to TP`}</span>
        <span>P&L {ltp == null ? "—" : signedRupees(pnlRupees(ltp, pos.entry, pos.units))}</span>
        <span>read only</span>
      </div>
      <LevelTable levels={box.levels} testId="live-box-paper-levels" />
    </section>
  );
}

/** Slot 4's open paper position, read only from the paper engine's status. */
export function paperPosition(slots: readonly { slot: string; position: unknown }[] | undefined): PaperPosition | null {
  const row = slots?.find((s) => s.slot === PAPER_BOX_SLOT);
  const p = row?.position as { symbol?: string; units?: number; entry?: { price?: number; at_ms?: number } } | null | undefined;
  if (!p?.symbol || !p.entry?.price) return null;
  return {
    slot: PAPER_BOX_SLOT,
    symbol: p.symbol,
    entry: p.entry.price,
    units: p.units ?? 0,
    entryTime: Math.trunc((p.entry.at_ms ?? Date.now()) / 1000),
  };
}

/** The Live trade panel: REAL · Slot 5 and PAPER · Slot 4 boxes, never any other slot. */
export function LiveTradePanel() {
  const lockOn = useLiveTradeStore((s) => s.lockOn);
  const real = useLiveTradeStore((s) => s.real);
  const feeds = useLiveTradeStore((s) => s.feeds);
  const peaks = useLiveTradeStore((s) => s.peaks);
  const open = useLiveTradeStore((s) => s.panelOpen);
  const setOpen = useLiveTradeStore((s) => s.setPanelOpen);
  const status = usePaperStore((s) => s.status);
  const realBox = real.filter((rec) => rec.slot === REAL_BOX_SLOT);
  const paper = paperPosition(status?.slots);
  if (realBox.length === 0 && !paper) return null;
  if (!open) {
    return (
      <button
        type="button"
        className="absolute right-2 top-2 z-20 rounded border border-sky-400/60 bg-[#0c1218] px-2 py-1 text-xs"
        data-testid="live-trade-show"
        onClick={() => setOpen(true)}
      >
        Live trade
      </button>
    );
  }
  return (
    <aside
      className="flex h-full w-[420px] shrink-0 flex-col gap-2 overflow-y-auto border-l border-white/10 bg-[#0c1218] p-2 text-white"
      data-testid="live-trade-panel"
    >
      <div className="flex items-center gap-2 text-sm">
        <span className="font-semibold">Live trade</span>
        <span className="text-[11px] text-white/40">TradeBoss sends no orders.</span>
        <button type="button" className="ml-auto rounded border border-white/15 px-2 py-0.5 text-xs" onClick={() => setOpen(false)}>
          Hide
        </button>
      </div>
      {realBox.map((rec) => (
        <RealTradeBox key={rec.key} rec={rec} feed={rec.contract ? feeds[rec.contract] : undefined} peak={peaks[rec.key] ?? null} lockOn={lockOn} />
      ))}
      {paper && <PaperTradeBox pos={paper} feed={feeds[paper.symbol]} />}
    </aside>
  );
}
