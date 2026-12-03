/**
 * Learn signals as watch-only cards on the Chart (and Learn) tab. UI only: nothing here reaches the paper
 * slots, the real assist or any order. A card has no "I took it", no SL alerts and never touches the tab title.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import { fetchCandles } from "../api/client";
import { audioReady, playLearnChime, unlockAudio } from "../paper/sounds";
import { useLearnWatchStore } from "../store/learnWatchStore";
import { FRESH } from "./alerts";
import { COMPONENTS, type ComponentBars } from "./components";
import { loadStockCandles } from "./stockCandles";
import { loadSignalSummary } from "./signalLog";
import type { WatchSignal } from "./signals";
import type { LearnBar } from "./structure";
import { istClock } from "./time";
import {
  CARD_HEADER,
  HIDE_AFTER_S,
  cardOutcome,
  cardTime,
  legOutcome,
  liveWinRate,
  symbolName,
  unionSignals,
  watchCards,
  WATCH_SYMBOLS,
  type WatchCard,
} from "./watchCards";
import { computeWatch, type WatchJob } from "./watchJob";

const LIVE_POLL_MS = 30_000;
const IDLE_POLL_MS = 10 * 60_000;
const SUMMARY_POLL_MS = 5 * 60_000;

/** Weekdays 09:10–15:45 IST poll every 30 s; otherwise every 10 minutes. */
export function marketish(nowS: number): boolean {
  const { minutes, weekday } = istClock(nowS);
  return weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 + 10 && minutes <= 15 * 60 + 45;
}

function toBars(rows: { time: number; open: number; high: number; low: number; close: number; volume?: number }[]): LearnBar[] {
  return rows.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
}

async function fetch5m(symbol: string, signal: AbortSignal): Promise<LearnBar[]> {
  const page = await fetchCandles({ symbol, timeframe: "5m", sessions: ["normal"], limit: 800 }, signal);
  return toBars(page.candles);
}

/** The heavyweights for CMP, only once the user has asked for them (never on page load); shared cache with the
 * Learn tab, so the two never fetch the same candles twice. */
async function fetchComponents(niftyLast: number): Promise<ComponentBars | undefined> {
  const { heavyOn, heavyTick } = useLearnWatchStore.getState();
  if (!heavyOn) return undefined;
  try {
    return await loadStockCandles(COMPONENTS, { cursor: null, liveMark: niftyLast, refresh: heavyTick, now: Math.floor(Date.now() / 1000) });
  } catch {
    return undefined;
  }
}

/** Runs the job off the main thread when a Worker is available. */
function useWatchRunner(): (job: WatchJob) => Promise<WatchSignal[]> {
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<number, (s: WatchSignal[]) => void>());
  const seq = useRef(0);
  useEffect(() => {
    if (import.meta.env.MODE === "test" || typeof Worker === "undefined") return;
    let w: Worker | null = null;
    try {
      w = new Worker(new URL("./watch.worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (ev: MessageEvent<{ id: number; signals: WatchSignal[] }>) => {
        pending.current.get(ev.data.id)?.(ev.data.signals);
        pending.current.delete(ev.data.id);
      };
    } catch {
      w = null;
    }
    worker.current = w;
    return () => {
      w?.terminate();
      worker.current = null;
    };
  }, []);
  return (job) => {
    const w = worker.current;
    if (!w) return Promise.resolve(computeWatch(job));
    const id = ++seq.current;
    return new Promise((resolve) => {
      pending.current.set(id, resolve);
      w.postMessage({ id, job });
    });
  };
}

/** Always mounted: reads NIFTY and SENSEX 5m candles and keeps the "watch" source of the Learn store fresh. */
export function LearnWatcher({ pollMs }: { pollMs?: number } = {}) {
  const run = useWatchRunner();
  const runRef = useRef(run);
  runRef.current = run;
  const setSource = useLearnWatchStore((s) => s.setSource);
  const setSummary = useLearnWatchStore((s) => s.setSummary);

  useEffect(() => {
    const ac = new AbortController();
    let timer: number | undefined;
    let comps: ComponentBars | undefined;
    let compsFor = "";
    const tick = async () => {
      try {
        const now = Math.floor(Date.now() / 1000);
        const series = await Promise.all(WATCH_SYMBOLS.map((symbol) => fetch5m(symbol, ac.signal).catch(() => [] as LearnBar[])));
        const niftyLast = series[0]?.at(-1)?.time ?? 0;
        const { heavyOn, heavyTick } = useLearnWatchStore.getState();
        const compsKey = heavyOn ? `${niftyLast}|${heavyTick}` : "off";
        if (compsKey !== compsFor) {
          comps = await fetchComponents(niftyLast);
          compsFor = compsKey;
        }
        if (ac.signal.aborted) return;
        const job: WatchJob = {
          now,
          symbols: WATCH_SYMBOLS.map((symbol, i) => ({ symbol, bars: series[i] ?? [], components: symbol === "NIFTY50" ? comps : undefined })),
        };
        const signals = await runRef.current(job);
        if (!ac.signal.aborted) setSource("watch", signals, now);
      } catch {
        /* the next poll tries again */
      } finally {
        if (!ac.signal.aborted) {
          const wait = pollMs ?? (marketish(Math.floor(Date.now() / 1000)) ? LIVE_POLL_MS : IDLE_POLL_MS);
          timer = window.setTimeout(() => void tick(), wait);
        }
      }
    };
    void tick();
    return () => {
      ac.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [pollMs, setSource]);

  useEffect(() => {
    let gone = false;
    const load = () => void loadSignalSummary().then((file) => !gone && file && setSummary(file));
    load();
    const id = window.setInterval(load, SUMMARY_POLL_MS);
    return () => {
      gone = true;
      window.clearInterval(id);
    };
  }, [setSummary]);

  return null;
}

function useCards(nowS: number): WatchCard[] {
  const sources = useLearnWatchStore((s) => s.sources);
  const seenResolved = useLearnWatchStore((s) => s.seenResolved);
  const dismissed = useLearnWatchStore((s) => s.dismissed);
  return useMemo(
    () => watchCards(unionSignals(Object.values(sources)), nowS, seenResolved, new Set(dismissed)),
    [sources, seenResolved, dismissed, nowS],
  );
}

/** The soft chime, once per new fresh card, only when the Learn chime setting is on. */
function useChime(cards: WatchCard[], nowS: number): void {
  const chime = useLearnWatchStore((s) => s.chime);
  const rung = useRef<Set<string>>(new Set());
  useEffect(() => {
    let ring = false;
    for (const card of cards) {
      if (rung.current.has(card.key)) continue;
      rung.current.add(card.key);
      if (card.resolvedAt == null && nowS - card.time >= 0 && nowS - card.time < FRESH) ring = true;
    }
    if (ring && chime && audioReady()) playLearnChime();
  }, [cards, chime, nowS]);
}

export function LearnChimeToggle({ className = "" }: { className?: string }) {
  const chime = useLearnWatchStore((s) => s.chime);
  const setChime = useLearnWatchStore((s) => s.setChime);
  return (
    <button
      type="button"
      className={className}
      data-testid="learn-chime"
      aria-pressed={chime}
      title="Learn setting: a soft chime when a watch-only Learn signal opens. Not the real-assist sound."
      onClick={() => {
        if (!chime) void unlockAudio();
        setChime(!chime);
      }}
    >
      {chime ? "🔔 Learn chime on" : "🔕 Learn chime off"}
    </button>
  );
}

function Card({ card, nowS }: { card: WatchCard; nowS: number }) {
  const summary = useLearnWatchStore((s) => s.summary);
  const dismiss = useLearnWatchStore((s) => s.dismiss);
  const same = card.legs.every((leg) => leg.sl === card.legs[0]!.sl && leg.tp === card.legs[0]!.tp);
  const head = card.legs[0]!;
  const resolved = card.resolvedAt != null;
  const left = resolved ? Math.max(0, Math.ceil((card.resolvedAt! + HIDE_AFTER_S - nowS) / 60)) : null;
  return (
    <div
      className="pointer-events-auto w-80 rounded border border-dashed border-sky-400/40 bg-slate-800/95 px-2.5 py-2 text-[11px] text-slate-200 shadow-lg"
      data-testid="learn-card"
      role="status"
      aria-label={`Learn signal, watch only: ${card.title}`}
    >
      <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-sky-300/80">
        <span data-testid="learn-card-header">{CARD_HEADER}</span>
        <button type="button" className="ml-auto text-slate-400 hover:text-slate-200" aria-label="Hide card" onClick={() => dismiss(card.key)}>
          ×
        </button>
      </div>
      <div className="mt-0.5 font-medium text-slate-100" data-testid="learn-card-title">
        {symbolName(card.symbol)} · {card.title} · {cardTime(card)}
      </div>
      {same ? (
        <div data-testid="learn-card-levels">
          Entry {card.entry} · SL {head.sl} · TP {head.tp} · R {head.risk} pts
        </div>
      ) : (
        <>
          <div data-testid="learn-card-levels">Entry {card.entry}</div>
          {card.legs.map((leg) => (
            <div key={leg.id} className="text-slate-300">
              {leg.setup}: SL {leg.sl} · TP {leg.tp} · R {leg.risk} pts
            </div>
          ))}
        </>
      )}
      <div className="truncate text-slate-400" title={head.why} data-testid="learn-card-why">
        {head.why}
      </div>
      <div className="mt-1 flex items-center gap-2">
        <span
          className={resolved ? "rounded bg-slate-700 px-1.5 text-slate-100" : "rounded bg-sky-900/60 px-1.5 text-sky-200"}
          data-testid="learn-card-status"
        >
          {resolved ? cardOutcome(card) : card.legs.every((leg) => leg.status === "open") ? "watching" : `watching · ${card.legs.map((leg) => `${leg.setup} ${legOutcome(leg)}`).join(" · ")}`}
        </span>
        {left != null && <span className="text-slate-500">hides in {left} min</span>}
      </div>
      <div className="mt-0.5 text-slate-400" data-testid="learn-card-winrate">
        {card.legs.map((leg) => liveWinRate(summary, card.symbol, leg.setup)).join(" · ")}
      </div>
    </div>
  );
}

const MAX_SHOWN = 3;

/** The card stack. Bottom-left, away from the LIVE TRADE banner, grey/blue and dashed so it never reads as a trade. */
export function LearnCards({ nowS }: { nowS?: number } = {}) {
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (nowS != null) return;
    const id = window.setInterval(() => setClock(Math.floor(Date.now() / 1000)), 15_000);
    return () => window.clearInterval(id);
  }, [nowS]);
  const now = nowS ?? clock;
  const cards = useCards(now);
  useChime(cards, now);
  if (cards.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-3 left-3 z-40 flex flex-col gap-1.5" data-testid="learn-cards">
      {cards.slice(0, MAX_SHOWN).map((card) => (
        <Card key={card.key} card={card} nowS={now} />
      ))}
      {cards.length > MAX_SHOWN && (
        <div className="pointer-events-auto text-[10px] text-slate-400">+{cards.length - MAX_SHOWN} more in Learn → Signals</div>
      )}
      <LearnChimeToggle className="pointer-events-auto self-start rounded border border-slate-600 bg-slate-800/90 px-1.5 text-[10px] text-slate-300" />
    </div>
  );
}
