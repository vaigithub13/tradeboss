import { useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type UTCTimestamp,
} from "lightweight-charts";

import { fetchCandles, type Candle, type Timeframe } from "../api/client";
import type { LiveView } from "../live/protocol";
import { startLearnLive, subscribeLearnBars, useLiveStore } from "../store/liveStore";
import { axisCountdown, countdownLine } from "./countdown";
import { sessionMarkdown } from "./exportSession";
import { IctPanel } from "./IctPanel";
import { explainCard, explainTip } from "./explainCards";
import { eventsOn, todayLine } from "./events";
import { hoverPrice, legendBar, legendText, type HoverPoint } from "./hover";
import { runJob, type JobState, type LearnRead } from "./job";
import { DEFAULT_LABEL_SWINGS } from "./labels";
import { pushLiveBar } from "./liveBars";
import { loadNotes, saveNotes } from "./notes";
import { loadPreset, savePreset, viewFor, type LearnPreset } from "./presets";
import { PracticePanel } from "./PracticePanel";
import { PRACTICE_BARS, type PracticeRow } from "./practice";
import { backReplay, lastSessionOpen, learnReplayQuery, stepReplay } from "./replay";
import { LearnOverlay, type ChartMark } from "./overlay";
import { loadSignalSummary, runSignalReview, type SignalsSummary } from "./signalLog";
import { SignalsPanel } from "./SignalsPanel";
import { FootprintPanel } from "./FootprintPanel";
import { closedBars as closedFp, deltaTags, fetchFootprint, hasFootprint, type DeltaTag } from "./footprint";
import { COMPONENTS, type CompBar } from "./components";
import { alertText, freshSignals, titleText } from "./alerts";
import { BIG_LOTS, fetchBigTrades, visibleTrades, type BigTradesResponse } from "./bigtrades";
import { audioReady, buyPlan, playPlan, sellPlan, unlockAudio } from "../paper/sounds";
import { emptyBook } from "./signals";
import { closedBars, shownBars, type LearnBar } from "./structure";
import type { StudyLayers, StudyNote } from "./study";
import { mergeTags, tagInputs, type TagToggles } from "./tags";
import { learnChartOptions, learnColors, type LearnTheme } from "./theme";
import { fromIstInput, istClock, learnAxisTime, toIstInput } from "./time";
import "./learn.css";

const SYMBOLS = [
  { id: "NIFTY50", label: "NIFTY" },
  { id: "SENSEX", label: "SENSEX" },
  { id: "BANKNIFTY", label: "BANKNIFTY" },
] as const;

const TIMEFRAMES: Timeframe[] = ["1m", "3m", "5m", "15m", "1h", "1D"];
const TF_SECONDS: Record<string, number> = { "1m": 60, "3m": 180, "5m": 300, "15m": 900, "1h": 3600, "1D": 86400 };

const LAYER_GROUPS: { title: string; rows: { key: keyof StudyLayers; label: string }[] }[] = [
  { title: "AMD", rows: [{ key: "session", label: "Sessions" }, { key: "amd", label: "Accumulation, manipulation, distribution" }] },
  {
    title: "Price action",
    rows: [
      { key: "swing", label: "Swings" },
      { key: "structure", label: "BOS / CHoCH" },
      { key: "liquidity", label: "Liquidity and sweeps" },
      { key: "fvg", label: "Fair value gaps" },
      { key: "fvgFilled", label: "show filled / older FVGs & finished ICT zones" },
      { key: "ob", label: "Order blocks" },
      { key: "pattern", label: "Candle patterns at key levels" },
      { key: "patternAll", label: "Show all patterns" },
    ],
  },
  {
    title: "ICT MODELS",
    rows: [
      { key: "ict", label: "★ OB + FVG overlap" },
      { key: "breaker", label: "Breaker blocks" },
      { key: "unicorn", label: "🦄 Unicorn (breaker + FVG)" },
      { key: "ote", label: "OTE 62–79% + EQ (premium / discount)" },
      { key: "killzones", label: "Killzones + Silver Bullet (adapted for NSE)" },
      { key: "gaps", label: "NDOG and NWOG" },
      { key: "crt", label: "CRT (75m / Daily)" },
      { key: "crtOlder", label: "Show older CRT ranges" },
    ],
  },
  { title: "Context", rows: [{ key: "zones", label: "Key zones" }, { key: "round", label: "Round numbers, 50 and 100" }, { key: "notes", label: "My notes" }, { key: "events", label: "Calendar events" }] },
  { title: "Signals", rows: [{ key: "signals", label: "Signal boxes" }] },
];

function toBar(candle: Candle): LearnBar {
  return { time: candle.time, open: candle.open, high: candle.high, low: candle.low, close: candle.close };
}

function quoteOf(bars: readonly LearnBar[]): { price: string; range: string } | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  const day = istClock(last.time).day;
  const today = bars.filter((bar) => istClock(bar.time).day === day);
  const high = Math.max(...today.map((bar) => bar.high));
  const low = Math.min(...today.map((bar) => bar.low));
  const range = Math.round((high - low) * 100) / 100;
  return { price: last.close.toLocaleString("en-IN"), range: `${range} pts` };
}

export function LearnTab({
  bars,
  onLiveView,
}: {
  bars?: LearnBar[];
  onLiveView?: (view: LiveView | null) => void;
}) {
  const [symbol, setSymbol] = useState<(typeof SYMBOLS)[number]["id"]>("NIFTY50");
  const [timeframe, setTimeframe] = useState<Timeframe>("5m");
  const [theme, setTheme] = useState<LearnTheme>("light");
  const [preset, setPreset] = useState<LearnPreset>(() => loadPreset());
  const [layers, setLayers] = useState<StudyLayers>(() => viewFor(loadPreset()).layers);
  const [tagToggles, setTagToggles] = useState<TagToggles>(() => viewFor(loadPreset()).tags);
  const [left, setLeft] = useState(3);
  const [right, setRight] = useState(3);
  const [rangeSwings, setRangeSwings] = useState(4);
  const [labelSwings, setLabelSwings] = useState(DEFAULT_LABEL_SWINGS);
  const [replay, setReplay] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const [seek, setSeek] = useState(0);
  const cursorRef = useRef<number | null>(null);
  cursorRef.current = cursor;
  const [candles, setCandles] = useState<LearnBar[]>(bars ?? []);
  const [read, setRead] = useState<LearnRead | null>(null);
  const [tab, setTab] = useState<"layers" | "events" | "explain" | "notes" | "ict" | "signals" | "practice">("layers");
  const [showFp, setShowFp] = useState(false);
  const [showBig, setShowBig] = useState(false);
  const [bigLots, setBigLots] = useState<number>(100);
  const [bigData, setBigData] = useState<BigTradesResponse | null>(null);
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  const [soundReady, setSoundReady] = useState(false);
  const [muted, setMuted] = useState(false);
  const seenAlerts = useRef<Set<string>>(new Set());
  const titleTimer = useRef<number | null>(null);
  const [fpTags, setFpTags] = useState<Record<string, DeltaTag>>({});
  const [compBars, setCompBars] = useState<Record<string, CompBar[]> | null>(null);
  const [compTick, setCompTick] = useState(0);
  const [ictFocus, setIctFocus] = useState("");
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = window.setInterval(() => setClock(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);
  const [practiceHold, setPracticeHold] = useState(false);
  const [practiceRows, setPracticeRows] = useState<PracticeRow[]>([]);
  const [bannerLog, setBannerLog] = useState<string[]>([]);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const practiceCut = useRef<number | null>(null);
  const [m5Extra, setM5Extra] = useState<LearnBar[]>([]);
  const [summary, setSummary] = useState<SignalsSummary | null>(null);
  const [reviewNote, setReviewNote] = useState<string | null>(null);
  const [picked, setPicked] = useState<ChartMark | null>(null);
  const [tip, setTip] = useState<string | null>(null);
  const [hover, setHover] = useState<HoverPoint | null>(null);
  const [notes, setNotes] = useState<StudyNote[]>([]);
  const [reads, setReads] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState("");
  const [readDraft, setReadDraft] = useState("");
  const [noteMode, setNoteMode] = useState(false);
  const [saved, setSaved] = useState<"file" | "browser" | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const overlayRef = useRef<LearnOverlay | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const jobState = useRef<JobState | null>(null);
  const req = useRef(0);
  const candlesRef = useRef<LearnBar[]>(bars ?? []);
  const noteModeRef = useRef(false);
  const draftRef = useRef("");
  const link = useLiveStore((state) => state.link);
  const lastBarAt = useLiveStore((state) => state.lastBarAt);

  useEffect(() => { candlesRef.current = candles; }, [candles]);
  useEffect(() => { noteModeRef.current = noteMode; }, [noteMode]);
  useEffect(() => { draftRef.current = draft; }, [draft]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const chart = createChart(el, learnChartOptions(theme, timeframe));
    const colors = learnColors(theme);
    const series = chart.addSeries(CandlestickSeries, {
      upColor: colors.up,
      downColor: colors.down,
      wickUpColor: colors.up,
      wickDownColor: colors.down,
      borderVisible: false,
    });
    const overlay = new LearnOverlay();
    series.attachPrimitive(overlay);
    chartRef.current = chart;
    seriesRef.current = series;
    overlayRef.current = overlay;
    const onClick = (param: MouseEventParams) => {
      if (!param.point) return;
      if (noteModeRef.current) {
        const price = series.coordinateToPrice(param.point.y);
        const time = typeof param.time === "number" ? param.time : candlesRef.current.at(-1)?.time;
        const text = draftRef.current.trim();
        if (price != null && time != null && text) {
          addRef.current(time, price, text);
          setNoteMode(false);
        }
        return;
      }
      const hit = overlay.pick(param.point.x, param.point.y);
      if (!hit) return;
      setPicked(hit);
      setTab("explain");
      if (hit.low != null && hit.high != null && (hit.kind === "plan" || hit.kind === "zone")) {
        const pad = Math.max(hit.high - hit.low, 20);
        series.priceScale().setAutoScale(false);
        series.priceScale().setVisibleRange({ from: hit.low - pad, to: hit.high + pad });
      }
    };
    const onMove = (param: MouseEventParams) => {
      if (!param.point) {
        setTip(null);
        setHover(null);
        return;
      }
      const price = series.coordinateToPrice(param.point.y);
      setHover(price == null ? null : {
        time: typeof param.time === "number" ? param.time : null,
        price,
        y: param.point.y,
      });
      const hit = overlay.pick(param.point.x, param.point.y);
      setTip(hit ? (hit.tip ?? explainTip(hit.kind)) : null);
    };
    chart.subscribeClick(onClick);
    chart.subscribeCrosshairMove(onMove);
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      overlayRef.current = null;
    };
    // The chart is created once. Theme and timeframe updates go through applyOptions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chartRef.current?.applyOptions(learnChartOptions(theme, timeframe));
    const colors = learnColors(theme);
    seriesRef.current?.applyOptions({
      upColor: colors.up, downColor: colors.down, wickUpColor: colors.up, wickDownColor: colors.down,
    });
  }, [theme, timeframe]);

  useEffect(() => {
    let worker: Worker | null = null;
    if (import.meta.env.MODE !== "test") {
      try {
        worker = new Worker(new URL("./learn.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (ev: MessageEvent<{ id: number; read: LearnRead }>) => {
          if (ev.data.id === req.current) setRead(ev.data.read);
        };
      } catch {
        worker = null;
      }
    }
    workerRef.current = worker;
    return () => {
      worker?.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    let gone = false;
    void loadNotes().then((file) => {
      if (gone) return;
      setNotes(file.notes);
      setReads(file.reads);
    });
    return () => { gone = true; };
  }, []);

  useEffect(() => {
    if (bars) {
      setCandles(bars);
      return;
    }
    const ac = new AbortController();
    const at = cursorRef.current;
    const query = replay && at != null
      ? learnReplayQuery({ symbol, timeframe, sessions: ["normal"], limit: 400 }, at)
      : { symbol, timeframe, sessions: ["normal" as const], limit: 400 };
    void fetchCandles(query, ac.signal)
      .then((page) => {
        if (ac.signal.aborted || (replay && cursorRef.current !== at)) return;
        const next = shownBars(page.candles.map(toBar), replay ? at : null);
        seriesRef.current?.setData(next.map((bar) => ({
          time: bar.time as UTCTimestamp,
          open: bar.open ?? bar.close,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        })));
        setCandles(next);
      })
      .catch(() => {
        if (!ac.signal.aborted) setCandles([]);
      });
    return () => ac.abort();
  }, [bars, symbol, timeframe, replay, seek]);

  useEffect(() => {
    if (bars || replay) return;
    return subscribeLearnBars((msg) => {
      if (msg.symbol !== symbol || msg.timeframe !== timeframe) return;
      const incoming = msg.candles.map(toBar);
      const series = seriesRef.current;
      const next = pushLiveBar(candlesRef.current, incoming, (bar) => {
        const lastShown = series?.data().at(-1)?.time as number | undefined;
        if (lastShown != null && bar.time < lastShown) return;
        series?.update({
          time: bar.time as UTCTimestamp,
          open: bar.open ?? bar.close,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        });
      }, (bar) => bar.time);
      setCandles(shownBars(next, null));
    });
  }, [bars, replay, symbol, timeframe]);

  // Learn has its own live socket (the shared one keeps one view per symbol, so NIFTY 5m here and
  // NIFTY 15m on the Chart tab would starve this tab). Nothing is added to the shared socket.
  useEffect(() => {
    onLiveView?.(null);
    if (bars || replay) return;
    return startLearnLive({ symbol, timeframe, sessions: ["normal"], indicators: [] });
  }, [bars, onLiveView, replay, symbol, timeframe]);

  useEffect(() => {
    if (timeframe === "5m" || bars) return;
    const ac = new AbortController();
    const query = replay && cursor != null
      ? learnReplayQuery({ symbol, timeframe: "5m", sessions: ["normal"], limit: 800 }, cursor)
      : { symbol, timeframe: "5m" as const, sessions: ["normal" as const], limit: 800 };
    void fetchCandles(query, ac.signal)
      .then((page) => {
        if (ac.signal.aborted) return;
        setM5Extra(shownBars(page.candles.map(toBar), replay ? cursor : null));
      })
      .catch(() => {
        if (!ac.signal.aborted) setM5Extra([]);
      });
    return () => ac.abort();
  }, [bars, cursor, replay, symbol, timeframe]);

  useEffect(() => {
    let gone = false;
    void loadSignalSummary().then((file) => {
      if (!gone) setSummary(file);
    });
    return () => { gone = true; };
  }, []);

  const chartBars = useMemo(() => {
    if (!practiceHold) {
      practiceCut.current = null;
      return candles;
    }
    if (candles.length < PRACTICE_BARS + 1) return candles;
    if (practiceCut.current == null) practiceCut.current = candles.length - PRACTICE_BARS;
    return candles.slice(0, practiceCut.current);
  }, [candles, practiceHold]);
  const eventMarks = useMemo(() => {
    const seen = new Set<string>();
    const marks: { time: number; title: string; verified: boolean }[] = [];
    for (const bar of chartBars) {
      const day = istClock(bar.time).day;
      if (seen.has(day)) continue;
      seen.add(day);
      const items = eventsOn(day, symbol);
      if (items.length === 0) continue;
      marks.push({
        time: bar.time,
        title: items.map((item) => item.title).join(", "),
        verified: items.every((item) => item.verified),
      });
    }
    return marks;
  }, [chartBars, symbol]);

  useEffect(() => {
    const shown = shownBars(chartBars, replay ? cursor : null);
    const signalSource = timeframe === "5m" ? shown : shownBars(m5Extra, replay ? cursor : null);
    const job = {
      bars: closedBars(shown, replay ? cursor : null),
      left,
      right,
      rangeSwings,
      timeframe,
      symbol,
      now: shown.at(-1)?.time ?? 0,
      m5: closedBars(signalSource, replay ? cursor : null),
      signalNow: (replay && cursor != null ? cursor : signalSource.at(-1)?.time) ?? 0,
      tfSeconds: TF_SECONDS[timeframe] ?? 300,
      components: symbol === "NIFTY50" && compBars ? compBars : undefined,
    };
    const id = ++req.current;
    if (workerRef.current) {
      workerRef.current.postMessage({ id, job });
      return;
    }
    const done = runJob(job, jobState.current);
    jobState.current = done.state;
    setRead(done.read);
  }, [candles, chartBars, compBars, cursor, left, m5Extra, rangeSwings, replay, right, symbol, timeframe]);

  // Nifty heavyweights (CMP setup): their 5m candles, fetched again at each new 5m candle.
  const m5Last = (timeframe === "5m" ? chartBars : m5Extra).at(-1)?.time ?? 0;
  useEffect(() => {
    if (symbol !== "NIFTY50" || bars) {
      setCompBars(null);
      return;
    }
    const ac = new AbortController();
    const query = (folder: string) =>
      replay && cursor != null
        ? learnReplayQuery({ symbol: folder, timeframe: "5m", sessions: ["normal"], limit: 800 }, cursor)
        : { symbol: folder, timeframe: "5m" as const, sessions: ["normal" as const], limit: 800 };
    void Promise.all(
      COMPONENTS.map((c) =>
        fetchCandles(query(c.symbol), ac.signal).then((page) => [
          c.id,
          page.candles
            .filter((x) => !(replay && cursor != null) || x.time + 300 <= cursor)
            .map((x) => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume })),
        ] as const),
      ),
    )
      .then((entries) => {
        if (!ac.signal.aborted) setCompBars(Object.fromEntries(entries));
      })
      .catch(() => {
        if (!ac.signal.aborted) setCompBars(null);
      });
    return () => ac.abort();
  }, [bars, compTick, cursor, m5Last, replay, symbol]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay || !read) return;
    overlay.setStudy({
      study: read.study,
      layers,
      limit: labelSwings,
      notes: notes.filter((note) => note.symbol === symbol),
      selected: picked?.id ?? null,
      signals: read.signals.signals,
      events: eventMarks,
      focus: ictFocus,
      tags: read ? mergeTags(tagInputs(read.study.lines, read.study.rounds, tagToggles, read.study.atr, read.study.last), read.study.atr, read.study.last).shown : [],
      showFaint: preset === "full",
      countdown: axisCountdown(clock, TF_SECONDS[timeframe] ?? 300, replay),
      background: theme === "dark" ? "rgba(12,16,22,0.85)" : "rgba(255,255,255,0.85)",
      bubbles: showBig && bigData && bigData.symbol === symbol
        ? { trades: visibleTrades(bigData.trades, replay ? cursor : null), minQty: bigLots * (bigData.lot ?? 65), future: bigData.future ?? "future" }
        : null,
    });
  }, [bigData, bigLots, clock, cursor, eventMarks, ictFocus, labelSwings, layers, notes, picked, preset, read, replay, showBig, symbol, tagToggles, theme, timeframe]);

  const dayKey = istClock((replay && cursor != null ? cursor : chartBars.at(-1)?.time) ?? Math.floor(Date.now() / 1000)).day;
  useEffect(() => { setReadDraft(reads[dayKey] ?? ""); }, [dayKey, reads]);

  const persist = (nextNotes: StudyNote[], nextReads: Record<string, string>) => {
    void saveNotes({ notes: nextNotes, reads: nextReads }).then(setSaved);
  };
  const addRef = useRef<(time: number, price: number, text: string) => void>(() => {});
  addRef.current = (time, price, text) => {
    const note: StudyNote = { id: `${symbol}-${time}-${notes.length}`, time, price, text, symbol };
    const next = [...notes, note];
    setNotes(next);
    setDraft("");
    persist(next, reads);
  };

  const quote = quoteOf(shownBars(chartBars, replay ? cursor : null));
  const sessionLine = chartBars.length === 0 ? "Waiting for candles." : (read?.study.banner ?? "Waiting for candles.");
  const banner = `${sessionLine} · ${todayLine(dayKey, symbol)}`;
  const warn = /failed|patient|No AMD|Weekend|Before the open|not enough/.test(banner);
  const tick = lastBarAt != null
    ? learnAxisTime(Math.floor(lastBarAt / 1000))
    : candles.at(-1) ? learnAxisTime(candles[candles.length - 1]!.time) : null;
  const feed = replay ? "replay" : link === "open" ? "live" : "feed down";
  const card = picked ? explainCard(picked.kind) : null;
  const visibleNotes = notes.filter((note) => note.symbol === symbol);
  useEffect(() => {
    setBannerLog((prev) => (prev.at(-1) === banner ? prev : [...prev, banner].slice(-40)));
  }, [banner]);
  useEffect(() => {
    const shown = shownBars(chartBars, replay ? cursor : null);
    seriesRef.current?.setData(shown.map((bar) => ({
      time: bar.time as UTCTimestamp,
      open: bar.open ?? bar.close,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    })));
  }, [chartBars, cursor, replay]);

  const liveDay = !replay && dayKey === istClock(Math.floor(Date.now() / 1000)).day;

  // Big trades bubbles for the shown day (futures prints moved onto the index); live days refresh every 10 s.
  useEffect(() => {
    if (!showBig || !hasFootprint(symbol)) {
      setBigData(null);
      return;
    }
    let stop = false;
    const load = () =>
      fetchBigTrades(symbol, dayKey, bigLots)
        .then((body) => !stop && setBigData(body))
        .catch(() => !stop && setBigData(null));
    void load();
    const timer = liveDay ? window.setInterval(load, 10_000) : undefined;
    return () => {
      stop = true;
      if (timer) window.clearInterval(timer);
    };
  }, [showBig, symbol, dayKey, bigLots, liveDay]);

  // Signal alert: sound + banner + flashing tab title, once per new open signal (live only).
  const stopTitle = () => {
    if (titleTimer.current != null) window.clearInterval(titleTimer.current);
    titleTimer.current = null;
    document.title = "TradeBoss";
  };
  useEffect(() => {
    const list = read?.signals.signals ?? [];
    const fresh = freshSignals(list, seenAlerts.current, Math.floor(Date.now() / 1000), replay);
    if (fresh.length === 0) return;
    for (const signal of fresh) seenAlerts.current.add(signal.id);
    const last = fresh[fresh.length - 1]!;
    setAlertMsg(fresh.map(alertText).join("\n"));
    if (!muted && audioReady()) for (const signal of fresh) playPlan(signal.side === "buy" ? buyPlan() : sellPlan(), 0.9);
    if (titleTimer.current != null) window.clearInterval(titleTimer.current);
    let k = 0;
    titleTimer.current = window.setInterval(() => {
      document.title = k++ % 2 ? titleText(last) : "TradeBoss · Learn";
    }, 800);
  }, [read, replay, muted]);
  useEffect(() => () => stopTitle(), []);
  const daySignals = useMemo(
    () => (read?.signals.signals ?? []).filter((signal) => istClock(signal.time).day === dayKey),
    [read, dayKey],
  );
  useEffect(() => {
    if (!hasFootprint(symbol) || (!showFp && tab !== "signals")) {
      setFpTags({});
      return;
    }
    let stop = false;
    const load = () =>
      fetchFootprint(symbol, dayKey, 5, 2)
        .then((body) => !stop && setFpTags(deltaTags(closedFp(body.bars, 5, replay ? cursor : null), daySignals)))
        .catch(() => !stop && setFpTags({}));
    void load();
    const timer = liveDay ? window.setInterval(load, 30_000) : undefined;
    return () => {
      stop = true;
      if (timer) window.clearInterval(timer);
    };
  }, [symbol, dayKey, showFp, tab, replay, cursor, daySignals, liveDay]);

  return (
    <div
      className={`learn${theme === "dark" ? " learn-dark" : ""}`}
      data-testid="learn-pane"
      onPointerDown={() => {
        if (!audioReady()) void unlockAudio().then(setSoundReady);
      }}
    >
      <header>
        <span className="brand">TradeBoss <em>Learn</em></span>
        <div className="sym seg">
          {SYMBOLS.map((item) => (
            <button key={item.id} type="button" aria-pressed={symbol === item.id} onClick={() => setSymbol(item.id)}>{item.label}</button>
          ))}
        </div>
        <div className="seg">
          {TIMEFRAMES.map((tf) => (
            <button key={tf} type="button" aria-pressed={timeframe === tf} onClick={() => setTimeframe(tf)}>{tf}</button>
          ))}
        </div>
        <div className="seg" data-testid="learn-presets">
          {(["levels", "amd", "ict", "full"] as const).map((name) => (
            <button key={name} type="button" aria-pressed={preset === name} onClick={() => {
              const view = viewFor(name);
              setPreset(name);
              setLayers(view.layers);
              setTagToggles(view.tags);
              savePreset(name);
            }}>{name === "levels" ? "Levels" : name === "amd" ? "AMD" : name === "ict" ? "ICT" : "Full"}</button>
          ))}
        </div>
        <button type="button" className="ghost" aria-pressed={!replay} onClick={() => { setReplay(false); setCursor(null); }}>Live</button>
        <button type="button" className="ghost" aria-pressed={replay} data-testid="learn-replay" onClick={() => {
          setReplay(true);
          setCursor(lastSessionOpen(Math.floor(Date.now() / 1000)));
          setSeek((n) => n + 1);
        }}>Replay</button>
        <button type="button" className="ghost" aria-pressed={showFp} data-testid="learn-footprint-toggle" onClick={() => setShowFp((on) => !on)}
          title="Estimated bid × ask volume per price from the near-month future">Footprint</button>
        <button type="button" className="ghost" data-testid="learn-sound" aria-pressed={soundReady && !muted}
          title={soundReady ? "A chime plays when a new signal opens" : "Browsers allow sound only after a click: click here once"}
          onClick={() => {
            if (!soundReady) void unlockAudio().then(setSoundReady);
            else setMuted((on) => !on);
          }}>{!soundReady ? "🔔 Enable sound" : muted ? "🔕 Muted" : "🔔 Sound on"}</button>
        {hasFootprint(symbol) && (
          <span className="bigctl">
            <button type="button" className="ghost" aria-pressed={showBig} data-testid="learn-bigtrades-toggle" onClick={() => setShowBig((on) => !on)}
              title="Bubbles where big aggressive futures orders traded: green buyers, red sellers">Big trades</button>
            {showBig && (
              <select aria-label="Big trade size" value={bigLots} onChange={(e) => setBigLots(Number(e.target.value))}>
                {BIG_LOTS.map((n) => <option key={n} value={n}>≥ {n} lots</option>)}
              </select>
            )}
            {showBig && bigData && <span className="status">{bigData.trades.length} today{bigData.note ? ` · ${bigData.note}` : ""}</span>}
          </span>
        )}
        {symbol === "NIFTY50" && (
          <button type="button" className="ghost" data-testid="learn-heavyweights" title="Check HDFC Bank, ICICI Bank, Reliance and Airtel now"
            onClick={() => {
              setCompTick((n) => n + 1);
              setPracticeHold(false);
              setTab("signals");
            }}>Heavyweights</button>
        )}
        <div className="head-right">
          <span className="status">
            <i className={`dot ${feed === "live" ? "live" : feed === "replay" ? "replay" : ""}`} />
            {feed}{tick ? ` · ${tick} IST` : ""}
          </span>
          {quote && <span className="quote">{quote.price}<small>range {quote.range}</small></span>}
          <button type="button" className="ghost" data-testid="learn-export" onClick={() => {
            const markdown = sessionMarkdown({
              day: dayKey,
              symbol,
              banners: bannerLog.length ? bannerLog : [banner],
              amd: read?.lesson.sessions ?? [],
              events: eventsOn(dayKey, symbol).map((item) => ({ title: item.title, verified: item.verified, source: item.source })),
              signals: read?.signals.signals ?? [],
              notes: visibleNotes.filter((note) => istClock(note.time).day === dayKey),
              read: reads[dayKey] ?? readDraft,
              practice: practiceRows,
            });
            const chart = chartRef.current as (IChartApi & { takeScreenshot?: () => HTMLCanvasElement }) | null;
            let png = "";
            try {
              const canvas = chart?.takeScreenshot?.();
              png = canvas ? (canvas.toDataURL("image/png").split(",")[1] ?? "") : "";
            } catch {
              png = "";
            }
            void fetch("/api/learn/export", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ day: dayKey, markdown, png }),
            }).then((res) => {
              if (!res.ok) throw new Error("export");
              setExportNote(`Saved data/learn/exports/${dayKey}/`);
            }).catch(() => setExportNote("The export could not be saved. Start the app and try again."));
          }}>Export for review</button>
          <button type="button" className="ghost" data-testid="learn-theme" onClick={() => setTheme((mode) => mode === "light" ? "dark" : "light")}>
            {theme === "light" ? "Dark" : "Light"}
          </button>
          {exportNote && <span className="status">{exportNote}</span>}
        </div>
        <p className="countdown" data-testid="learn-countdown">
          {countdownLine(clock, timeframe, TF_SECONDS[timeframe] ?? 300, replay, symbol)}
        </p>
      </header>
      {alertMsg && (
        <div className="sigalert" data-testid="learn-signal-alert" role="alert">
          <span>{alertMsg}</span>
          <button type="button" onClick={() => { setAlertMsg(null); stopTitle(); }}>OK</button>
        </div>
      )}
      <div className={`banner${warn ? " warn" : ""}`} data-testid="learn-banner">{banner}</div>
      {replay && cursor != null && (
        <div className="replaybar">
          <input aria-label="Replay cursor" type="datetime-local" value={toIstInput(cursor)} onChange={(e) => {
            const next = fromIstInput(e.target.value);
            if (next == null) return;
            setCursor(next);
            setSeek((n) => n + 1);
          }} />
          <button type="button" className="ghost" onClick={() => {
            if (cursor == null) return;
            const move = backReplay(candles, cursor);
            if (move.kind === "move") {
              setCursor(move.cursor);
              return;
            }
            if (move.kind !== "older" || bars) return;
            void fetchCandles(learnReplayQuery({
              symbol, timeframe, sessions: ["normal"], limit: 400, before: move.before,
            }, cursor)).then((page) => {
              const older = page.candles.map(toBar).filter((item) => item.time < move.before);
              const prev = older[older.length - 1];
              if (!prev) return;
              setCandles((curr) => {
                const seen = new Set(curr.map((item) => item.time));
                return [...older.filter((item) => !seen.has(item.time)), ...curr].sort((a, b) => a.time - b.time);
              });
              setCursor(prev.time);
            }).catch(() => {});
          }}>Back</button>
          <button type="button" className="ghost" onClick={() => {
            if (cursor == null) return;
            const move = stepReplay(candles, cursor);
            if (move.kind === "move") {
              setCursor(move.cursor);
              return;
            }
            if (move.kind !== "newer" || bars) return;
            void fetchCandles(learnReplayQuery({
              symbol, timeframe, sessions: ["normal"], limit: 1, after: move.after,
            }, move.after + 8 * 24 * 60 * 60)).then((page) => {
              const bar = page.candles.map(toBar).find((item) => item.time > move.after);
              if (!bar) return;
              setCandles((prev) => (
                prev.some((item) => item.time === bar.time) ? prev : [...prev, bar].sort((a, b) => a.time - b.time)
              ));
              setCursor(bar.time);
            }).catch(() => {});
          }}>Step</button>
        </div>
      )}
      <div className="body">
        <div className="mainstack">
        <div className="chartwrap">
          <div ref={host} className="chart" data-testid="learn-chart" />
          <div className="legend" data-testid="learn-legend">
            {legendText(legendBar(shownBars(chartBars, replay ? cursor : null), hover?.time ?? null))}
          </div>
          {hover && (
            <div className="hoverprice" data-testid="learn-hover-price" style={{ top: Math.max(0, hover.y - 9) }}>
              {hoverPrice(hover.price)}
            </div>
          )}
          {tip && <div className="tip" data-testid="learn-tip">{tip}</div>}
        </div>
        {showFp && (
          <FootprintPanel
            symbol={symbol}
            timeframe={timeframe}
            day={dayKey}
            live={liveDay}
            cursor={replay ? cursor : null}
            signals={daySignals}
            tags={fpTags}
          />
        )}
        </div>
        <aside>
          <div className="tabs" role="tablist">
            {(["layers", "events", "explain", "notes", "ict", "signals", "practice"] as const).map((name) => (
              <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => {
                if (name === "practice") setPracticeHold(true);
                else setPracticeHold(false);
                setTab(name);
              }}>
                {name === "ict" ? "ICT" : name[0]!.toUpperCase() + name.slice(1)}
              </button>
            ))}
          </div>
          <div className="panel">
            {tab === "layers" && (
              <>
                {LAYER_GROUPS.map((group) => (
                  <section key={group.title} className="group">
                    <h3>{group.title}</h3>
                    {group.rows.map((row) => (
                      <label key={row.key} className="row">
                        <input
                          type="checkbox"
                          checked={layers[row.key]}
                          data-testid={`learn-layer-${row.key}`}
                          onChange={() => setLayers((current) => ({ ...current, [row.key]: !current[row.key] }))}
                        />
                        {row.label}
                      </label>
                    ))}
                  </section>
                ))}
                <section className="group">
                  <h3>Axis tags</h3>
                  {([
                    ["bsl", "BSL / SSL"],
                    ["eq", "EQH / EQL"],
                    ["pd", "PDH / PDL"],
                    ["week", "Week high / low"],
                    ["or", "Opening range"],
                    ["round", "Round numbers"],
                  ] as const).map(([key, label]) => (
                    <label key={key} className="row">
                      <input type="checkbox" checked={tagToggles[key]} data-testid={`learn-tag-${key}`} onChange={() => setTagToggles((current) => ({ ...current, [key]: !current[key] }))} />
                      {label}
                    </label>
                  ))}
                </section>
                <section className="group" data-testid="learn-levels">
                  <h3>Levels</h3>
                  {(read?.study.zones ?? []).map((zone) => (
                    <button key={zone.id} type="button" className="event" onClick={() => {
                      setPicked({ id: zone.id, kind: "zone", detail: zone.detail, time: zone.lastTest ?? 0 });
                      setTab("explain");
                    }}>
                      <span>{zone.label}{zone.visible || (zone.faint && preset === "full") ? "" : " · list"}</span>
                    </button>
                  ))}
                  {read && (() => {
                    const axis = mergeTags(tagInputs(read.study.lines, read.study.rounds, tagToggles, read.study.atr, read.study.last), read.study.atr, read.study.last);
                    const onAxis = new Set(axis.shown.map((tag) => `${tag.price}-${tag.text}`));
                    return [...axis.shown, ...axis.rest].map((tag) => (
                      <button key={`${tag.price}-${tag.text}`} type="button" className="event" onClick={() => {
                        setPicked({ id: `tag-${tag.price}`, kind: "axis", detail: tag.detail, time: 0 });
                        setTab("explain");
                      }}>
                        <span>{tag.text}{onAxis.has(`${tag.price}-${tag.text}`) ? "" : " · list"}</span>
                      </button>
                    ));
                  })()}
                  {(read?.study.zones.length ?? 0) === 0 && <p>No key zone on the closed candles yet.</p>}
                </section>
                <section className="group">
                  <h3>Chart</h3>
                  <label className="row">Labels shown
                    <input aria-label="Labels shown" type="number" min={1} max={40} value={labelSwings} onChange={(e) => setLabelSwings(Number(e.target.value) || 1)} />
                  </label>
                  <label className="row">Pivot
                    <input aria-label="Pivot left" type="number" min={1} max={10} value={left} onChange={(e) => setLeft(Number(e.target.value) || 1)} />
                    <input aria-label="Pivot right" type="number" min={1} max={10} value={right} onChange={(e) => setRight(Number(e.target.value) || 1)} />
                  </label>
                  <label className="row">Range swings
                    <input aria-label="Range swings" type="number" min={1} max={20} value={rangeSwings} onChange={(e) => setRangeSwings(Number(e.target.value) || 1)} />
                  </label>
                </section>
              </>
            )}
            {tab === "events" && (
              <div>
                {(read?.study.events ?? []).map((event, index) => (
                  <button
                    key={`${event.time}-${event.text}-${index}`}
                    type="button"
                    className="event"
                    data-testid="learn-event"
                    onClick={() => {
                      setPicked({ id: `event-${index}`, kind: event.kind, detail: event.detail, time: event.time });
                      setTab("explain");
                    }}
                  >
                    <i style={{ background: event.color }} />
                    <span>
                      <b>{learnAxisTime(event.time)} IST</b>
                      <br />
                      {event.text}
                    </span>
                  </button>
                ))}
                {(read?.study.events.length ?? 0) === 0 && <p>No events on the closed candles yet.</p>}
              </div>
            )}
            {tab === "explain" && (
              card && picked ? (
                <article className="card" data-testid="learn-explain">
                  <h3>{card.title}</h3>
                  <div className="box"><b>On this chart</b><p>{picked.detail}</p><p>{learnAxisTime(picked.time)} IST</p></div>
                  <div className="box"><b>What it is</b><p>{card.what}</p></div>
                  <div className="box"><b>Why it matters</b><p>{card.why}</p></div>
                  <div className="box"><b>What to watch next</b><p>{card.next}</p></div>
                </article>
              ) : <p>Click a label, a line, a box, or an event.</p>
            )}
            {tab === "signals" && (
              <SignalsPanel
                symbol={symbol}
                book={read?.signals ?? emptyBook()}
                summary={summary}
                deltaTags={fpTags}
                components={symbol === "NIFTY50" ? (read?.signals.components ?? null) : undefined}
                componentsLoaded={compBars != null}
                onCheckComponents={() => setCompTick((n) => n + 1)}
                reviewNote={reviewNote}
                clock={replay && cursor != null ? cursor : clock}
                paused={replay}
                onReview={() => {
                  setReviewNote("Running the review…");
                  void runSignalReview()
                    .then((file) => {
                      setSummary(file);
                      setReviewNote("Review saved under data/learn/signals.");
                    })
                    .catch(() => setReviewNote("The review could not run. Start the app and try again."));
                }}
              />
            )}
            {tab === "ict" && <IctPanel focus={ictFocus} onFocus={setIctFocus} />}
            {tab === "practice" && (
              <PracticePanel
                bars={candles}
                hiddenFrom={practiceHold ? practiceCut.current : null}
                symbol={symbol}
                day={dayKey}
                onHold={setPracticeHold}
                onRows={setPracticeRows}
              />
            )}
            {tab === "notes" && (
              <div>
                <label className="row">Note
                  <input type="text" aria-label="Note text" value={draft} onChange={(e) => setDraft(e.target.value)} />
                </label>
                <p>
                  <button type="button" className="ghost" onClick={() => setNoteMode((on) => !on)}>
                    {noteMode ? "Click the chart…" : "Add on the chart"}
                  </button>
                  {" "}
                  <button type="button" className="ghost" onClick={() => {
                    const last = candles.at(-1);
                    if (last && draft.trim()) addRef.current(last.time, last.close, draft.trim());
                  }}>Add on last candle</button>
                </p>
                <ul>
                  {visibleNotes.map((note) => (
                    <li key={note.id}>{learnAxisTime(note.time)} · {note.price} · {note.text}</li>
                  ))}
                </ul>
                <label>My read of today
                  <textarea aria-label="My read of today" rows={5} value={readDraft} onChange={(e) => setReadDraft(e.target.value)} onBlur={() => {
                    const next = { ...reads, [dayKey]: readDraft };
                    setReads(next);
                    persist(notes, next);
                  }} />
                </label>
                {saved && <p>{saved === "file" ? "Saved in data/learn/notes." : "Saved in this browser. The notes file was unreachable."}</p>}
              </div>
            )}
          </div>
        </aside>
      </div>
      <footer data-testid="learn-credits">
        Read-only study chart — never places trades. Charts:{" "}
        <a href="https://www.tradingview.com/lightweight-charts/">TradingView Lightweight Charts™</a> (Apache 2.0).
      </footer>
    </div>
  );
}
