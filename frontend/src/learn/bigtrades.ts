/** Big trades (Quantower-style bubbles) for Learn, watch only. Data: GET /api/learn/bigtrades.
 * Each bubble is one feed update of the near-month future whose traded quantity was at least the
 * chosen number of lots. Upstox sends snapshots about once a second, so one bubble can hold several
 * orders that traded in that second. Green = buyer lifted the ask, red = seller hit the bid. */

export interface BigTrade {
  /** exchange time, epoch s */
  t: number;
  /** price moved onto the index chart */
  p: number;
  /** traded price of the future */
  fp: number;
  q: number;
  lots: number;
  side: "buy" | "sell";
}

export interface BigTradesResponse {
  symbol: string;
  day: string;
  minLots: number;
  future?: string;
  lot?: number;
  mapped?: boolean;
  trades: BigTrade[];
  note?: string | null;
}

export const BIG_LOTS = [50, 100, 200, 500] as const;

/** 19800 -> "19.8K", 950 -> "950" */
export function kQty(q: number): string {
  if (q >= 1_000_000) return `${Math.round(q / 100_000) / 10}M`;
  if (q >= 1000) return `${Math.round(q / 100) / 10}K`;
  return `${Math.round(q)}`;
}

/** Bubble radius in px: area grows with quantity; the smallest shown bubble is 10 px, the cap 28 px. */
export function bubbleRadius(q: number, minQty: number): number {
  const ratio = Math.max(1, q / Math.max(1, minQty));
  return Math.min(28, 10 * Math.sqrt(ratio));
}

/** Replay shows only prints at or before the cursor. */
export function visibleTrades(trades: readonly BigTrade[], cursor: number | null): BigTrade[] {
  return cursor == null ? [...trades] : trades.filter((trade) => trade.t <= cursor);
}

export function bubbleTip(trade: BigTrade, future = "future"): string {
  const clock = new Date((trade.t + 5.5 * 3600) * 1000).toISOString().slice(11, 19);
  return `${trade.side === "buy" ? "Big BUY — buyer lifted the ask" : "Big SELL — seller hit the bid"}\n${kQty(trade.q)} qty (${trade.lots} lots) at ${clock} IST\n${future} ${trade.fp} · on the index ≈ ${trade.p}`;
}

export async function fetchBigTrades(symbol: string, day: string, minLots: number): Promise<BigTradesResponse> {
  const query = new URLSearchParams({ symbol, day, min_lots: String(minLots) });
  const res = await fetch(`/api/learn/bigtrades?${query.toString()}`);
  if (!res.ok) throw new Error(`bigtrades ${res.status}`);
  return (await res.json()) as BigTradesResponse;
}
