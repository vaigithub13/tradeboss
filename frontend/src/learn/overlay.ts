import type { CanvasRenderingTarget2D } from "fancy-canvas";

import { planEdges, placePatternPill, studyTip, zoneStudy, type Rect } from "./chartLook";
import { clearOf, edgeText, stackEdge } from "./edgeLabels";
import { sourceTags, strengthDots } from "./zones";
import { exitIcon, labelYs, positionText, showFullBox, TV_GREEN, TV_GREY, TV_RED } from "./positionTool";
import { bubbleRadius, bubbleTip, kQty, type BigTrade } from "./bigtrades";
import type { WatchSignal } from "./signals";
import { nearPrice } from "./sanity";
import type { Study, StudyBox, StudyLabel, StudyLayers, StudyNote } from "./study";
import { recentLabels } from "./study";
import type { AxisTag } from "./tags";
import { istClock, istEpoch } from "./time";
import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  SeriesAttachedParameter,
  Time,
  UTCTimestamp,
} from "lightweight-charts";

export interface LearnSegment {
  from: number;
  to: number;
  price: number;
  text: string;
  color: string;
  /** A short tag at the break, rather than a line across the whole swing. */
  short?: boolean;
}

export interface LearnMark {
  time: number;
  price: number;
  text: string;
  color: string;
  above: boolean;
}

export interface LearnBox {
  from: number;
  to: number;
  priceLow: number;
  priceHigh: number;
  color: string;
  text?: string;
}

export interface StackPoint {
  x: number;
  y: number;
  above: boolean;
  w: number;
}

/** Nudge labels that would share the same spot. Each step is 12px away from the candle. */
export function stackedYs(points: readonly StackPoint[]): number[] {
  const placed: { x: number; y: number; w: number }[] = [];
  const ys: number[] = [];
  for (const point of points) {
    let y = point.y;
    for (let step = 0; step < 8; step += 1) {
      const hit = placed.some((prev) => Math.abs(prev.x - point.x) < (prev.w + point.w) / 2 && Math.abs(prev.y - y) < 11);
      if (!hit) break;
      y += point.above ? -12 : 12;
    }
    placed.push({ x: point.x, y, w: point.w });
    ys.push(y);
  }
  return ys;
}

export interface ChartMark {
  id: string;
  kind: string;
  detail: string;
  time: number;
  tip?: string;
  low?: number;
  high?: number;
}

interface HitBox {
  x: number;
  y: number;
  w: number;
  h: number;
  mark: ChartMark;
}

/** A label pinned to the right edge of the pane: line names, axis tags, zone prices, the clock. */
interface EdgeItem {
  y: number;
  text: string;
  color: string;
  pill: boolean;
  ink?: string;
  alpha?: number;
  mark?: ChartMark;
}

interface Anchor {
  x: number;
  y: number;
  text: string;
  color: string;
  above: boolean;
  w: number;
  label?: StudyLabel;
}

/** Boxes, short BOS / CHoCH tags, and stacked swing labels. Font is 9px. */
export class LearnOverlay implements ISeriesPrimitive<Time> {
  segments: LearnSegment[] = [];
  marks: LearnMark[] = [];
  boxes: LearnBox[] = [];
  private study: Study | null = null;
  private layers: StudyLayers | null = null;
  private labelLimit = 12;
  private notes: StudyNote[] = [];
  private signals: WatchSignal[] = [];
  private events: { time: number; title: string; verified: boolean }[] = [];
  private focus = "";
  private selected: string | null = null;
  private tags: AxisTag[] = [];
  private showFaint = false;
  private countdown: string | null = null;
  private background = "rgba(255,255,255,0.85)";
  private bubbles: { trades: BigTrade[]; minQty: number; future: string } | null = null;
  hits: HitBox[] = [];
  private chart: IChartApi | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private requestUpdate: () => void = () => {};
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: CanvasRenderingTarget2D) => {
        target.useMediaCoordinateSpace(({ context, mediaSize }) => this.paint(context, mediaSize.width, mediaSize.height));
      },
    };
    this.views = [{ renderer: () => renderer, zOrder: () => "top" }];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void {
    this.chart = null;
    this.series = null;
  }

  updateAllViews(): void {}

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  setScene(scene: { segments: LearnSegment[]; marks: LearnMark[]; boxes: LearnBox[] }): void {
    this.segments = scene.segments;
    this.marks = scene.marks;
    this.boxes = scene.boxes;
    this.requestUpdate();
  }

  setStudy(input: {
    study: Study;
    layers: StudyLayers;
    limit: number;
    notes: StudyNote[];
    selected: string | null;
    signals?: WatchSignal[];
    events?: { time: number; title: string; verified: boolean }[];
    focus?: string;
    tags?: AxisTag[];
    showFaint?: boolean;
    countdown?: string | null;
    /** Backing for right-edge text, so a label stays readable over a candle. */
    background?: string;
    /** Big trades bubbles (futures prints moved onto the index); null hides them */
    bubbles?: { trades: BigTrade[]; minQty: number; future: string } | null;
  }): void {
    this.bubbles = input.bubbles ?? null;
    this.study = input.study;
    this.layers = input.layers;
    this.labelLimit = input.limit;
    this.notes = input.notes;
    this.signals = input.signals ?? [];
    this.events = input.events ?? [];
    this.focus = input.focus ?? "";
    this.selected = input.selected;
    this.tags = input.tags ?? [];
    this.showFaint = input.showFaint ?? false;
    this.countdown = input.countdown ?? null;
    if (input.background) this.background = input.background;
    this.requestUpdate();
  }

  pick(x: number, y: number): ChartMark | null {
    const hits = this.hits.filter((hit) => x >= hit.x && x <= hit.x + hit.w && y >= hit.y && y <= hit.y + hit.h);
    hits.sort((a, b) => a.w * a.h - b.w * b.h);
    return hits[0]?.mark ?? null;
  }

  private paint(ctx: CanvasRenderingContext2D, width = 0, height = 0): void {
    if (this.study && this.layers) {
      this.paintStudy(ctx, width, height);
      return;
    }
    const chart = this.chart;
    const series = this.series;
    if (!chart || !series) return;
    ctx.save();
    ctx.font = "9px sans-serif";
    ctx.lineWidth = 1;
    const anchors: Anchor[] = [];
    for (const box of this.boxes) {
      const x1 = chart.timeScale().timeToCoordinate(box.from as UTCTimestamp);
      const x2 = chart.timeScale().timeToCoordinate(box.to as UTCTimestamp);
      const y1 = series.priceToCoordinate(box.priceHigh);
      const y2 = series.priceToCoordinate(box.priceLow);
      if (x1 == null || x2 == null || y1 == null || y2 == null) continue;
      const left = Math.min(x1, x2);
      const right = Math.max(x1, x2, left + 8);
      const top = Math.min(y1, y2);
      const bottom = Math.max(y1, y2, top + 1);
      ctx.fillStyle = box.color;
      ctx.fillRect(left, top, right - left, bottom - top);
      if (box.text) anchors.push({ x: left + 4, y: top + 10, text: box.text, color: "#1c2330", above: true, w: box.text.length * 5.2 });
    }
    for (const seg of this.segments) {
      const x1 = chart.timeScale().timeToCoordinate(seg.from as UTCTimestamp);
      const x2 = chart.timeScale().timeToCoordinate(seg.to as UTCTimestamp);
      const y = series.priceToCoordinate(seg.price);
      if (x1 == null || x2 == null || y == null) continue;
      const end = Math.max(x1, x2);
      const start = seg.short ? end - 32 : Math.min(x1, x2);
      ctx.strokeStyle = seg.color;
      ctx.beginPath();
      ctx.moveTo(start, y);
      ctx.lineTo(end, y);
      ctx.stroke();
      anchors.push({ x: end + 3, y: y - 3, text: seg.text, color: seg.color, above: true, w: seg.text.length * 5.2 });
    }
    for (const mark of this.marks) {
      const x = chart.timeScale().timeToCoordinate(mark.time as UTCTimestamp);
      const y = series.priceToCoordinate(mark.price);
      if (x == null || y == null) continue;
      drawArrow(ctx, x, y, mark.above, mark.color);
      anchors.push({
        x: x + 6,
        y: mark.above ? y - 8 : y + 10,
        text: mark.text,
        color: mark.color,
        above: mark.above,
        w: mark.text.length * 5.2,
      });
    }
    const ys = stackedYs(anchors);
    for (let i = 0; i < anchors.length; i += 1) {
      const anchor = anchors[i]!;
      ctx.fillStyle = anchor.color;
      ctx.fillText(anchor.text, anchor.x, ys[i]!);
    }
    ctx.restore();
  }

  private paintStudy(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const chart = this.chart;
    const series = this.series;
    const study = this.study;
    const layers = this.layers;
    if (!chart || !series || !study || !layers) return;
    const hits: HitBox[] = [];
    const xOf = (time: number) => chart.timeScale().timeToCoordinate(time as UTCTimestamp);
    const yOf = (price: number) => series.priceToCoordinate(price);
    ctx.save();
    ctx.lineWidth = 1;
    if (layers.session) {
      for (const session of study.sessions) {
        const x1 = xOf(session.t1);
        const x2 = xOf(session.t2);
        if (x1 == null || x2 == null) continue;
        const left = Math.min(x1, x2);
        const w = Math.max(Math.abs(x2 - x1), 2);
        const y = height - (layers.killzones ? 36 : 12);
        ctx.fillStyle = session.text;
        ctx.globalAlpha = 0.55;
        ctx.fillRect(left, y, w, 10);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#ffffff";
        ctx.font = "600 9px sans-serif";
        const short = session.name === "Opening hour" ? "Open" : session.name === "Midday" ? "Mid" : "Close";
        if (w > 28) ctx.fillText(short, left + 3, y + 8);
        hits.push({ x: left, y, w, h: 10, mark: { id: `ses-${session.t1}`, kind: "session", detail: session.name, time: session.t1 } });
      }
    }
    if (layers.killzones) {
      for (const zone of study.killzones ?? []) {
        const x1 = xOf(zone.t1);
        const x2 = xOf(zone.t2);
        if (x1 == null || x2 == null) continue;
        const left = Math.min(x1, x2);
        const w = Math.max(Math.abs(x2 - x1), 2);
        const silver = zone.kind === "sb";
        const y = silver ? height - 12 : height - 24;
        const on = !this.focus || this.focus === zone.kind;
        ctx.globalAlpha = on ? 1 : 0.25;
        ctx.fillStyle = silver ? "rgba(234,88,12,0.55)" : "rgba(30,64,175,0.30)";
        ctx.fillRect(left, y, w, 10);
        ctx.fillStyle = silver ? "#fff" : "#1e3a8a";
        ctx.font = "600 9px sans-serif";
        ctx.fillText(zone.name, left + 3, y + 8);
        ctx.globalAlpha = 1;
        hits.push({ x: left, y, w, h: 10, mark: { id: `kz-${zone.t1}-${zone.name}`, kind: zone.kind, detail: zone.detail, time: zone.t1 } });
      }
      const days = [...new Set(study.sessions.map((session) => istClock(session.t1).day))];
      ctx.font = "600 9px sans-serif";
      for (const day of days) {
        const [year, month, date] = day.split("-").map(Number);
        const closeAt = istEpoch(year ?? 1970, month ?? 1, date ?? 1, 15, 30);
        const x = xOf(closeAt);
        if (x == null) continue;
        ctx.fillStyle = "#b91c1c";
        ctx.fillRect(x, height - 10, 2, 10);
        ctx.fillText("Market close", x + 4, height - 2);
        hits.push({
          x, y: height - 12, w: 70, h: 12,
          mark: { id: `close-${day}`, kind: "session", detail: `Market close 15:30 IST ${day}`, time: closeAt },
        });
      }
    }
    const boxes = study.boxes.filter((box) => showBox(box, layers, study));
    const wide = new Set(bandBoxes(boxes, study.last).map((box) => box.id));
    for (const box of boxes) {
      const y1 = yOf(box.p1);
      const y2 = yOf(box.p2);
      if (y1 == null || y2 == null) continue;
      const top = Math.min(y1, y2);
      const band = Math.max(Math.abs(y2 - y1), 3);
      const hot = !this.focus || focused(box.kind, this.focus);
      const full = wide.has(box.id);
      const x1 = full ? 0 : xOf(box.t1);
      const x2 = full ? width : xOf(box.t2);
      if (x1 == null || x2 == null) continue;
      const left = Math.min(x1, x2);
      const w = Math.max(Math.abs(x2 - x1), 6);
      ctx.globalAlpha = hot ? (full ? 0.9 : 1) : 0.2;
      ctx.fillStyle = box.color;
      ctx.fillRect(left, top, w, band);
      ctx.strokeStyle = box.border;
      ctx.lineWidth = 1;
      if (!full) ctx.strokeRect(left, top, w, band);
      ctx.globalAlpha = 1;
      if (box.guide != null) {
        const ys = yOf(box.guide);
        if (ys != null) {
          ctx.strokeStyle = "#2563eb";
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(left, ys);
          ctx.lineTo(left + w, ys);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.font = "600 9px sans-serif";
          ctx.fillStyle = "#2563eb";
          ctx.fillText("70.5%", left + w - 36, ys - 2);
        }
      }
      if (box.label) {
        ctx.font = "600 10px sans-serif";
        ctx.fillStyle = box.labelColor;
        ctx.fillText(box.label.slice(0, 16), left + 4, top + 11);
        const prices = `${Math.round(Math.min(box.p1, box.p2)).toLocaleString("en-IN")}–${Math.round(Math.max(box.p1, box.p2)).toLocaleString("en-IN")}`;
        ctx.fillText(prices, Math.max(4, left + w - prices.length * 6), top + 11);
      }
      hits.push({ x: left, y: top, w, h: band, mark: { id: box.id, kind: box.kind, detail: box.detail, time: box.confirm } });
    }
    const edge: EdgeItem[] = [];
    const lines = study.lines.filter((line) => showLine(line, layers) && !LIQUIDITY_KIND.has(line.kind) && (!line.old || layers.crtOlder));
    for (const line of lines) {
      const y = yOf(line.price);
      if (y == null) continue;
      const x1 = xOf(line.t1);
      const x2 = xOf(line.t2);
      const structure = line.kind === "bos" || line.kind === "choch";
      if (line.kind !== "eq" && (x1 == null || x2 == null)) continue;
      const end = line.kind === "eq" ? width : Math.max(x1 ?? 0, x2 ?? 0);
      const start = line.kind === "eq" ? 0 : line.short ? end - 32 : Math.min(x1 ?? 0, x2 ?? 0);
      const alpha = line.old ? 0.4 : 1;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = line.color;
      ctx.lineWidth = 1;
      ctx.setLineDash(line.dashed || line.kind === "eq" ? [4, 3] : []);
      ctx.beginPath();
      ctx.moveTo(start, y);
      ctx.lineTo(Math.max(end, start + 8), y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      const mark: ChartMark = { id: line.id, kind: line.kind, detail: line.detail, time: line.confirm, tip: line.tip };
      if (structure) {
        // BOS / CHoCH keep their short arrow tag at the break.
        ctx.font = "600 9px sans-serif";
        ctx.fillStyle = line.color;
        ctx.fillText(line.label.slice(0, 12), end + 4, y - 3);
      } else {
        // Every other level line is named at the right edge only, never over the candles.
        edge.push({ y, text: line.kind === "eq" ? edgeText("EQ 50%", line.price) : edgeText(line.label, line.price), color: line.color, pill: false, alpha, mark });
      }
      hits.push({ x: start, y: y - 6, w: Math.max(end - start, 8), h: 12, mark });
    }
    if (layers.round) {
      ctx.setLineDash([2, 4]);
      for (const mark of study.rounds) {
        const y = yOf(mark.price);
        if (y == null) continue;
        ctx.strokeStyle = mark.major ? "rgba(100,116,139,0.45)" : "rgba(100,116,139,0.2)";
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
        hits.push({
          x: 0, y: y - 4, w: width, h: 8,
          mark: { id: `round-${mark.price}`, kind: "round", detail: `${mark.price}${mark.major ? " (100 points)" : ""}`, time: study.sessions[0]?.t1 ?? 0 },
        });
      }
      ctx.setLineDash([]);
    }
    if (layers.events) {
      ctx.font = "600 10px sans-serif";
      for (const mark of this.events) {
        const x = xOf(mark.time);
        if (x == null) continue;
        ctx.fillStyle = mark.verified ? "#1d4ed8" : "#b45309";
        ctx.fillRect(x, 18, 2, 12);
        ctx.fillText(mark.title.slice(0, 12), x + 4, 28);
        hits.push({
          x, y: 16, w: 120, h: 16,
          mark: { id: `event-${mark.time}-${mark.title}`, kind: "event", detail: `${mark.title}${mark.verified ? "" : " (unverified)"}`, time: mark.time },
        });
      }
    }
    if (layers.signals) {
      // TradingView-style long / short position tool (see positionTool.ts)
      const data = series.data() as readonly { time: Time }[];
      const times = data.map((bar) => bar.time as number);
      const xAt = (time: number): number | null => {
        const n = times.length;
        if (!n) return null;
        if (time <= times[0]!) return xOf(times[0]!);
        const lastT = times[n - 1]!;
        if (time >= lastT) {
          const step = n > 1 ? lastT - times[n - 2]! : 300;
          return chart.timeScale().logicalToCoordinate((n - 1 + (time - lastT) / step) as Logical);
        }
        let lo = 0;
        let hi = n - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (times[mid]! <= time) lo = mid;
          else hi = mid;
        }
        return xOf(times[lo]!);
      };
      for (const signal of this.signals) {
        const x1 = xAt(signal.time);
        const yEntry = yOf(signal.entry);
        const yTp = yOf(signal.tp);
        const ySl = yOf(signal.sl);
        if (x1 == null || yEntry == null || yTp == null || ySl == null) continue;
        const reason = `${signal.setup} ${signal.side.toUpperCase()} ${signal.status}. ${signal.why}`;
        const detail = `${reason}. SL ${signal.sl}, TP ${signal.tp} (${signal.tpNote}).`;
        const tip = studyTip(signal.side, signal.entry, signal.sl, signal.tp);
        const mark = { id: signal.id, kind: "signal", detail, time: signal.time, tip,
          low: Math.min(signal.sl, signal.tp), high: Math.max(signal.sl, signal.tp) } as const;
        const buy = signal.side === "buy";
        const text = positionText(signal, study.last);
        if (showFullBox(signal, this.selected)) {
          const endX = signal.exitTime != null ? xAt(signal.exitTime) : xAt(times[times.length - 1]! + 6 * 300);
          const right = Math.min(Math.max(endX ?? x1 + 120, x1 + 60), width - 4);
          const w = right - x1;
          ctx.fillStyle = "rgba(8,153,129,0.20)";
          ctx.fillRect(x1, Math.min(yEntry, yTp), w, Math.abs(yTp - yEntry));
          ctx.fillStyle = "rgba(242,54,69,0.20)";
          ctx.fillRect(x1, Math.min(yEntry, ySl), w, Math.abs(ySl - yEntry));
          if (this.selected === signal.id) {
            ctx.strokeStyle = "#111827";
            ctx.lineWidth = 2;
            ctx.strokeRect(x1, Math.min(yTp, ySl), w, Math.abs(yTp - ySl));
            ctx.lineWidth = 1;
          }
          ctx.strokeStyle = TV_GREY;
          ctx.beginPath();
          ctx.moveTo(x1, Math.round(yEntry) + 0.5);
          ctx.lineTo(x1 + w, Math.round(yEntry) + 0.5);
          ctx.stroke();
          const ys = labelYs(signal.side, yEntry, yTp, ySl);
          tvLabel(ctx, x1 + w / 2, ys.target, text.target, TV_GREEN, width);
          tvLabel(ctx, x1 + w / 2, ys.stop, text.stop, TV_RED, width);
          // two-line P&L box in the middle of the target side
          ctx.font = "500 11px sans-serif";
          const bw = Math.max(ctx.measureText(text.line1).width, ctx.measureText(text.line2).width) + 16;
          const bh = 34;
          const bx = Math.min(Math.max(x1 + w / 2 - bw / 2, 2), width - bw - 2);
          const by = ys.mid - bh / 2;
          ctx.fillStyle = text.tone;
          roundRect(ctx, bx, by, bw, bh, 4);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.textAlign = "center";
          ctx.fillText(text.line1, bx + bw / 2, by + 14);
          ctx.fillText(text.line2, bx + bw / 2, by + 28);
          ctx.textAlign = "left";
          // handles: round on the entry, square on the corners (look only)
          ctx.fillStyle = "#ffffff";
          ctx.strokeStyle = "#2962ff";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(x1, yEntry, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          for (const [hx, hy] of [[x1, yTp], [x1, ySl], [x1 + w, yEntry]] as const) {
            roundRect(ctx, hx - 5, hy - 5, 10, 10, 2);
            ctx.fill();
            ctx.stroke();
          }
          ctx.lineWidth = 1;
          hits.push({ x: x1, y: Math.min(yTp, ySl), w, h: Math.abs(yTp - ySl), mark });
          hits.push({ x: bx, y: by, w: bw, h: bh, mark });
          continue;
        }
        // finished: entry dot, dotted path to the exit, ✓ / ✗ / ⏱ icon (click to open the box again)
        const exitX = signal.exitTime != null ? xAt(signal.exitTime) : null;
        const exitY = signal.exit != null ? yOf(signal.exit) : null;
        ctx.fillStyle = buy ? "#16a34a" : "#dc2626";
        ctx.beginPath();
        ctx.arc(x1, yEntry, 3.5, 0, Math.PI * 2);
        ctx.fill();
        hits.push({ x: x1 - 5, y: yEntry - 5, w: 10, h: 10, mark });
        if (exitX == null || exitY == null) continue;
        const icon = exitIcon(signal.status);
        ctx.strokeStyle = icon.color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, yEntry);
        ctx.lineTo(exitX, exitY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        ctx.fillStyle = icon.color;
        ctx.beginPath();
        ctx.arc(exitX, exitY, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = "700 11px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(icon.glyph, exitX, exitY + 4);
        ctx.textAlign = "left";
        hits.push({ x: exitX - 10, y: exitY - 10, w: 20, h: 20, mark });
      }
    }
    if (layers.notes) {
      for (const note of this.notes) {
        const x = xOf(note.time);
        const y = yOf(note.price);
        if (x == null || y == null) continue;
        ctx.fillStyle = "#b45309";
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = "600 11px sans-serif";
        ctx.fillText(note.text, x + 8, y - 4);
        hits.push({ x: x - 4, y: y - 8, w: 80, h: 16, mark: { id: note.id, kind: "note", detail: note.text, time: note.time } });
      }
    }
    let edgeTop = 4;
    let edgeBottom = height - 40;
    if (layers.zones) {
      const drawn = study.zones
        .filter((item) => item.visible || (item.faint && this.showFaint))
        .sort((a, b) => b.high - a.high);
      for (const zone of drawn) {
        const y1 = yOf(zone.high);
        const y2 = yOf(zone.low);
        if (y1 == null || y2 == null) continue;
        const top = Math.min(y1, y2);
        const band = Math.max(Math.abs(y2 - y1), 3);
        const ink = zone.role === "resistance" ? "#dc2626" : zone.role === "support" ? "#16a34a" : "#6b7280";
        const fill = zone.role === "resistance" ? "rgba(220,38,38,0.12)" : zone.role === "support" ? "rgba(22,163,74,0.12)" : "rgba(107,114,128,0.16)";
        ctx.globalAlpha = zone.faint ? 0.45 : 1;
        ctx.fillStyle = fill;
        ctx.fillRect(0, top, width, band);
        ctx.strokeStyle = ink;
        ctx.strokeRect(0, top, width, band);
        ctx.font = "600 10px sans-serif";
        ctx.fillStyle = ink;
        const side = zone.role === "resistance" ? "R" : zone.role === "support" ? "S" : "In";
        const caption = zone.role === "inside"
          ? "price inside zone"
          : `${side} · ${sourceTags(zone.sources)} ${strengthDots(zone.strength)}`;
        ctx.fillText(caption, 6, top + Math.min(12, band - 1));
        const prices = Math.round(zone.low) === Math.round(zone.high)
          ? Math.round(zone.low).toLocaleString("en-IN")
          : `${Math.round(zone.low).toLocaleString("en-IN")}–${Math.round(zone.high).toLocaleString("en-IN")}`;
        ctx.globalAlpha = 1;
        edge.push({ y: top + band / 2, text: prices, color: ink, pill: false, alpha: zone.faint ? 0.45 : 1 });
        const reading = zoneStudy(zone, study.last);
        hits.push({
          x: 0, y: top, w: width, h: band,
          mark: {
            id: zone.id, kind: "zone", detail: zone.detail, time: zone.lastTest ?? 0,
            tip: studyTip(reading.tone, reading.entry, reading.sl, reading.tp),
            low: zone.low, high: zone.high,
          },
        });
      }
      let topSlot = 0;
      let bottomSlot = 0;
      for (const plan of planEdges(study.zones, study.last)) {
        const y = plan.above ? 6 + topSlot++ * 18 : height - 52 - bottomSlot++ * 18;
        const w = plan.text.length * 6.2 + 8;
        pill(ctx, width - w - 8, y, plan.text, plan.side === "sell" ? "#dc2626" : "#16a34a", "#ffffff");
        hits.push({
          x: width - w - 8, y, w, h: 14,
          mark: {
            id: plan.id, kind: "plan", detail: plan.detail, time: 0,
            tip: plan.tip, low: plan.low, high: plan.high,
          },
        });
      }
      if (topSlot) edgeTop = 6 + topSlot * 18 + 2;
      if (bottomSlot) edgeBottom = height - 52 - (bottomSlot - 1) * 18 - 10;
    }
    if (this.countdown) {
      const y = yOf(study.last);
      if (y != null) edge.push({ y: y + 17, text: this.countdown, color: "#b45309", ink: "#ffffff", pill: true });
    }
    for (const tag of this.tags) {
      const y = yOf(tag.price);
      if (y == null) continue;
      const red = tag.kinds.includes("pd") && /PDH|PWH|OR high/.test(tag.text);
      const green = tag.kinds.includes("pd") && /PDL|PWL|OR low/.test(tag.text);
      edge.push({
        y, text: tag.text.slice(0, 16), color: red ? "#dc2626" : green ? "#16a34a" : "#7c3aed", ink: "#ffffff", pill: true,
        mark: { id: `tag-${tag.price}`, kind: "axis", detail: tag.detail, time: 0 },
      });
    }
    // One right-edge column: labels within 14 px are nudged apart instead of overlapping.
    const edgeYs = stackEdge(edge.map((item) => item.y), 14, edgeTop + 7, edgeBottom);
    const edgeRects: Rect[] = edge.map((item, i) => {
      const w = item.text.length * 6.2 + 8;
      return { x: width - w - 6, y: edgeYs[i]! - 7, w, h: 14 };
    });
    const labels = recentLabels(study.labels.filter((label) => showLabel(label, layers) && (!label.old || layers.crtOlder)), this.labelLimit);
    const anchors: Anchor[] = labels.map((label) => {
      const x = xOf(label.time);
      const y = yOf(label.price);
      return {
        x: x ?? Number.NaN,
        y: y ?? Number.NaN,
        text: label.text,
        color: label.color,
        above: label.pos === "above",
        w: label.text.length * 7 + 8,
        label,
      };
    }).filter((anchor) => Number.isFinite(anchor.x) && Number.isFinite(anchor.y));
    const ys = stackPills(anchors);
    for (let i = 0; i < anchors.length; i += 1) {
      const anchor = anchors[i]!;
      const label = anchor.label!;
      const pattern = label.kind.startsWith("engulf") || label.kind.startsWith("pin") || label.kind === "doji" || label.kind === "inside";
      const swing = label.kind === "hh" || label.kind === "hl" || label.kind === "lh" || label.kind === "ll" || label.kind === "swing_high" || label.kind === "swing_low";
      const upSwing = label.kind === "hh" || label.kind === "hl" || label.kind === "swing_low";
      const placed = pattern
        ? placePatternPill(anchor.x, anchor.above ? anchor.y : anchor.y - 10, anchor.above ? anchor.y + 10 : anchor.y, anchor.above)
        : null;
      const y = placed ? placed.y : (ys[i] ?? anchor.y);
      const x = placed ? placed.x : anchor.x;
      const w = placed ? placed.w : swing ? anchor.text.length * 5.4 + 8 : anchor.w;
      const h = swing ? 13 : 15;
      const wanted = placed ? y : anchor.above ? y - h : y;
      // Candle pills stay on their candle but never cover a right-edge line label.
      const clear = clearOf({ x, y: wanted, w, h }, edgeRects, anchor.above);
      if (!clear) continue;
      const top = clear.y;
      ctx.globalAlpha = label.old ? 0.4 : 1;
      ctx.font = swing || pattern ? "600 9px sans-serif" : "600 11px sans-serif";
      ctx.fillStyle = swing ? (upSwing ? "#dcfce7" : "#fee2e2") : label.color;
      roundRect(ctx, x, top, w, h, 4);
      ctx.fill();
      ctx.fillStyle = swing ? (upSwing ? "#166534" : "#991b1b") : label.textColor;
      ctx.fillText(label.text, x + 4, top + (swing ? 10 : 11));
      if (this.selected === label.id) {
        ctx.strokeStyle = "#b45309";
        ctx.strokeRect(x - 1, top - 1, w + 2, h + 2);
      }
      ctx.globalAlpha = 1;
      hits.push({ x, y: top, w, h, mark: { id: label.id, kind: label.kind, detail: label.detail, time: label.time, tip: label.tip } });
    }
    for (let i = 0; i < edge.length; i += 1) {
      const item = edge[i]!;
      const rect = edgeRects[i]!;
      ctx.globalAlpha = item.alpha ?? 1;
      if (item.pill) {
        pill(ctx, rect.x, rect.y, item.text, item.color, item.ink ?? "#ffffff");
      } else {
        ctx.font = "600 10px sans-serif";
        ctx.fillStyle = this.background;
        roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 4);
        ctx.fill();
        ctx.fillStyle = item.color;
        ctx.fillText(item.text, rect.x + 4, rect.y + 11);
      }
      ctx.globalAlpha = 1;
      if (item.mark) hits.push({ ...rect, mark: item.mark });
    }
    if (this.bubbles && this.bubbles.trades.length > 0) {
      // Big trades: a bubble on the candle that holds the print, at its price on the index
      const data = series.data() as readonly { time: Time }[];
      const times = data.map((bar) => bar.time as number);
      const barOf = (time: number): number | null => {
        let lo = 0;
        let hi = times.length - 1;
        let found = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (times[mid]! <= time) {
            found = mid;
            lo = mid + 1;
          } else hi = mid - 1;
        }
        return found < 0 ? null : times[found]!;
      };
      const ordered = [...this.bubbles.trades].sort((a, b) => b.q - a.q); // big ones underneath
      for (const trade of ordered) {
        const start = barOf(trade.t);
        const x = start == null ? null : xOf(start);
        const y = yOf(trade.p);
        if (x == null || y == null) continue;
        const r = bubbleRadius(trade.q, this.bubbles.minQty);
        const buy = trade.side === "buy";
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = buy ? "#16a34a" : "#dc2626";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineWidth = 1;
        if (r >= 13) {
          const text = kQty(trade.q);
          ctx.font = `700 ${r >= 18 ? 11 : 9}px sans-serif`;
          ctx.fillStyle = "#ffffff";
          ctx.fillText(text, x - ctx.measureText(text).width / 2, y + 4);
        }
        const tip = bubbleTip(trade, this.bubbles.future);
        hits.push({ x: x - r, y: y - r, w: 2 * r, h: 2 * r, mark: { id: `big-${trade.t}-${trade.q}`, kind: "bigtrade", detail: tip, time: trade.t, tip } });
      }
    }
    this.hits = hits;
    ctx.restore();
  }
}

const LIQUIDITY_KIND = new Set(["pdh", "pdl", "pwh", "pwl", "or_h", "or_l", "eqh", "eql"]);

/** Nearest unfilled gap or block on each side, plus the ICT overlap and the OTE band. */
function bandBoxes(boxes: readonly StudyBox[], last: number): StudyBox[] {
  const pool = boxes.filter((box) => box.kind.startsWith("fvg") || box.kind.startsWith("ob"));
  const mid = (box: StudyBox) => (box.p1 + box.p2) / 2;
  const above = pool.filter((box) => Math.min(box.p1, box.p2) >= last).sort((a, b) => mid(a) - mid(b))[0];
  const below = pool.filter((box) => Math.max(box.p1, box.p2) <= last).sort((a, b) => mid(b) - mid(a))[0];
  return [
    ...(above ? [above] : []),
    ...(below ? [below] : []),
    ...boxes.filter((box) => box.kind.startsWith("ict") || box.kind === "ote"),
  ];
}

function pill(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, fill: string, ink: string): void {
  ctx.font = "600 10px sans-serif";
  const w = text.length * 6.2 + 8;
  ctx.fillStyle = fill;
  roundRect(ctx, x, y, w, 14, 4);
  ctx.fill();
  ctx.fillStyle = ink;
  ctx.fillText(text, x + 4, y + 11);
}

function finished(state: string | undefined): boolean {
  return state === "filled" || state === "old" || state === "filled-small" || state === "done" || state === "broken";
}

function showBox(box: { kind: string; state?: string; p1: number; p2: number }, layers: StudyLayers, study: Study): boolean {
  const faded = finished(box.state);
  const close = box.kind.startsWith("fvg") || box.kind.startsWith("ob") || box.kind.startsWith("ict") || box.kind.startsWith("brk") || box.kind.startsWith("uni");
  const nearby = !close || (faded && layers.fvgFilled) || nearPrice(Math.min(box.p1, box.p2), Math.max(box.p1, box.p2), study.last, study.atr);
  if (box.kind.startsWith("fvg")) return layers.fvg && nearby && (!faded || layers.fvgFilled);
  if (box.kind.startsWith("ob")) return layers.ob && box.state !== "broken" && nearby && (!faded || layers.fvgFilled);
  if (box.kind.startsWith("amd")) return layers.amd && (!faded || layers.fvgFilled);
  if (box.kind.startsWith("ict")) return layers.ict && nearby && (!faded || layers.fvgFilled);
  if (box.kind.startsWith("brk")) return layers.breaker && nearby && (!faded || layers.fvgFilled);
  if (box.kind.startsWith("uni")) return layers.unicorn && nearby && (!faded || layers.fvgFilled);
  if (box.kind === "ote" || box.kind === "premium" || box.kind === "discount") return layers.ote && (!faded || layers.fvgFilled);
  if (box.kind === "ndog" || box.kind === "nwog") return layers.gaps && (!faded || layers.fvgFilled);
  return true;
}

function showLine(line: { kind: string }, layers: StudyLayers): boolean {
  if (line.kind === "eq") return layers.ote;
  if (line.kind.startsWith("crt")) return layers.crt;
  if (line.kind === "bos" || line.kind === "choch") return layers.structure;
  return layers.liquidity;
}

function focused(kind: string, focus: string): boolean {
  if (!focus) return true;
  if (focus === "bos") return kind === "bos" || kind === "choch";
  if (focus === "liq") return kind === "sweep" || kind.startsWith("pd") || kind.startsWith("pw") || kind === "eqh" || kind === "eql" || kind.startsWith("or_");
  if (focus === "ndog") return kind === "ndog" || kind === "nwog";
  if (focus === "eq") return kind === "eq" || kind === "premium" || kind === "discount" || kind === "ote";
  return kind.startsWith(focus);
}

function showLabel(label: { kind: string; key?: boolean }, layers: StudyLayers): boolean {
  if (label.kind === "mss") return layers.structure;
  if (label.kind.startsWith("crt")) return layers.crt;
  if (label.kind === "sweep") return layers.liquidity;
  if (label.kind === "amd_m") return layers.amd;
  if (label.kind === "hh" || label.kind === "hl" || label.kind === "lh" || label.kind === "ll" || label.kind === "swing_high" || label.kind === "swing_low") {
    return layers.swing;
  }
  if (label.kind === "engulf_bull" || label.kind === "engulf_bear" || label.kind === "pin_bull" || label.kind === "pin_bear" || label.kind === "doji" || label.kind === "inside") {
    return layers.pattern && (label.key === true || layers.patternAll);
  }
  return false;
}

function stackPills(points: readonly Anchor[]): number[] {
  const placed: { x: number; y: number; w: number }[] = [];
  const ys: number[] = [];
  for (const point of points) {
    let y = point.above ? point.y - 16 : point.y + 4;
    for (let step = 0; step < 8; step += 1) {
      const hit = placed.some((prev) => Math.abs(prev.x - point.x) < (prev.w + point.w) / 2 && Math.abs(prev.y - y) < 16);
      if (!hit) break;
      y += point.above ? -17 : 17;
    }
    placed.push({ x: point.x, y, w: point.w });
    ys.push(y);
  }
  return ys;
}

/** TradingView-style label: coloured box with white text, kept inside the pane. */
function tvLabel(ctx: CanvasRenderingContext2D, cx: number, cy: number, text: string, fill: string, width: number): void {
  ctx.font = "500 11px sans-serif";
  const w = ctx.measureText(text).width + 14;
  const h = 18;
  const x = Math.min(Math.max(cx - w / 2, 2), Math.max(width - w - 2, 2));
  ctx.fillStyle = fill;
  roundRect(ctx, x, cy - h / 2, w, h, 4);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fillText(text, x + 7, cy + 4);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawArrow(ctx: CanvasRenderingContext2D, x: number, y: number, above: boolean, color: string): void {
  const tip = above ? y - 6 : y + 6;
  const base = above ? y - 1 : y + 1;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, tip);
  ctx.lineTo(x - 3.5, base);
  ctx.lineTo(x + 3.5, base);
  ctx.closePath();
  ctx.fill();
}
