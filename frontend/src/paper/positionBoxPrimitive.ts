import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  Time,
} from "lightweight-charts";

export interface BoxShape {
  /** unix seconds of the entry: the box starts here and runs to the right edge */
  entryTime: number;
  entry: number;
  stop: number;
  top: number;
  /** solid and bold for REAL, dashed and muted for PAPER */
  style: "real" | "paper";
}

/** A TradingView-style long position box: red entry → SL, green entry → target, from the entry to the right edge. */
export class PositionBoxPrimitive implements ISeriesPrimitive<Time> {
  private shape: BoxShape | null = null;
  private series: ISeriesApi<"Candlestick"> | null = null;
  private chart: IChartApi | null = null;
  private requestUpdate: () => void = () => {};
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: CanvasRenderingTarget2D) => {
        target.useMediaCoordinateSpace(({ context, mediaSize }) => this.paint(context, mediaSize.width));
      },
    };
    this.views = [{ renderer: () => renderer, zOrder: () => "bottom" }];
  }

  attached(param: SeriesAttachedParameter<Time, "Candlestick">): void {
    this.series = param.series as ISeriesApi<"Candlestick">;
    this.chart = param.chart as IChartApi;
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void {
    this.series = null;
    this.chart = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  setShape(shape: BoxShape | null): void {
    this.shape = shape;
    this.requestUpdate();
  }

  private paint(ctx: CanvasRenderingContext2D, width: number): void {
    const { series, chart, shape } = this;
    if (!series || !chart || !shape) return;
    const minute = (Math.floor(shape.entryTime / 60) * 60) as Time;
    const x0 = chart.timeScale().timeToCoordinate(minute) ?? 0;
    const yEntry = series.priceToCoordinate(shape.entry);
    const yStop = series.priceToCoordinate(shape.stop);
    const yTop = series.priceToCoordinate(shape.top);
    if (yEntry == null || yStop == null || yTop == null) return;
    const left = Math.max(0, x0);
    const w = Math.max(0, width - left);
    const real = shape.style === "real";
    ctx.save();
    ctx.fillStyle = real ? "rgba(34,197,94,0.20)" : "rgba(34,197,94,0.10)";
    ctx.fillRect(left, Math.min(yTop, yEntry), w, Math.abs(yEntry - yTop));
    ctx.fillStyle = real ? "rgba(239,68,68,0.22)" : "rgba(239,68,68,0.10)";
    ctx.fillRect(left, Math.min(yEntry, yStop), w, Math.abs(yStop - yEntry));
    ctx.lineWidth = real ? 2 : 1;
    ctx.setLineDash(real ? [] : [5, 4]);
    ctx.strokeStyle = real ? "rgba(56,189,248,0.95)" : "rgba(148,163,184,0.8)";
    ctx.strokeRect(left + 0.5, Math.min(yTop, yStop) + 0.5, w - 1, Math.abs(yStop - yTop));
    ctx.restore();
  }
}
