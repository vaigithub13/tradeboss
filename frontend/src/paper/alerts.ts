import type { PaperStatus } from "../api/paper";
import {
  entryMessage,
  exitMessage,
  exitR,
  holdMinutes,
  modeOf,
  slMoveMessage,
  type EntryPlan,
  type TradeMessage,
} from "../notify/tradeText";

/** A paper trade event: an option bought (entry), sold (exit), or its trailing stop moved (sl). */
export interface PaperAlert {
  kind: "entry" | "exit" | "sl";
  slot: string;
  /** the option leg: bought on entry, sold on exit */
  action: "BUY" | "SELL";
  contract: string;
  price: number | null;
  /** exits only: target, stop, reversal, square-off, ... */
  reason?: string;
  /** exits only: the trade's net P&L in rupees */
  net?: number;
  /** entries: the exit plan under the slot's rule */
  plan?: EntryPlan;
  /** exits: R multiple and minutes held */
  r?: number | null;
  holdMinutes?: number | null;
  /** sl: the stop's move */
  move?: { from: number; to: number; entry: number; stopFrac: number };
}

/** The slot's exit rule as the status sends it (backend ExitRule.to_dict). */
interface RuleLike {
  kind: string;
  stop: number;
  target: number;
  trail_every?: number;
  trail_by?: number;
}

/** A target at or above this fraction means "no target" (backend app/exits/rules.py NO_TARGET). */
const NO_TARGET = 50;

interface LevelsLike {
  premium_stop?: number | null;
  premium_target?: number | null;
  index_stop?: number | null;
  index_target?: number | null;
}

interface PositionLike {
  symbol?: string;
  direction?: string;
  lots?: number;
  units?: number;
  lot_size?: number;
  entry?: { price?: number; at_ms?: number };
  levels?: LevelsLike | null;
  source?: string;
}

/** What one slot looked like at the last poll: the entries and exits already seen. */
export interface SlotMemory {
  day: string | null;
  running: boolean;
  entries: Set<string>;
  exits: Set<string>;
  /** the open position's premium stop last seen, by position (symbol and entry time) */
  stops?: Record<string, number>;
}

export type AlertMemory = Record<string, SlotMemory>;

/** The trade fields the status sends (backend app/paper/book.py); the API type lists only a few. */
interface TradeLike {
  symbol: string;
  net: number;
  exit_reason: string;
  exit_price?: number;
  entry_at_ms?: number;
  exit_at_ms?: number;
  source?: string;
  entry_price?: number;
  direction?: string;
  lots?: number;
  units?: number;
  lot_size?: number;
  levels?: LevelsLike | null;
  index_entry?: number | null;
  index_exit?: number | null;
}

interface SignalLike {
  decided_at_ms: number;
  side: string;
  status: string;
  symbol: string | null;
  fill_price: number | null;
  source?: string;
  /** the index level of a stop order (the entry trigger) */
  order_price?: number | null;
}

const REASONS: Record<string, string> = {
  premium_target: "target", index_target: "target", target: "target",
  premium_stop: "stop", index_stop: "stop",
  square_off: "square-off",
  reverse: "reversal", signal: "reversal", reversal: "reversal",
  session_end: "session end", end_of_data: "session end",
  exit: "exit signal",
  stop: "stopped by user",
};

export function exitReasonLabel(raw: string): string {
  return REASONS[raw] ?? raw.replace(/_/g, " ");
}

const entryKey = (s: SignalLike): string => `${s.decided_at_ms}|${s.side}`;
const exitKey = (t: TradeLike): string => `${t.entry_at_ms ?? ""}|${t.exit_at_ms ?? ""}|${t.symbol}`;
const isLive = (source: string | undefined): boolean => (source ?? "live") === "live";

/** Entries are filled BUY/SELL signals (a BUY signal buys a CE, a SELL signal a PE: either way an option is bought). */
function filledEntries(status: PaperStatus): SignalLike[] {
  return ((status.signals ?? []) as unknown as SignalLike[]).filter(
    (s) => (s.side === "BUY" || s.side === "SELL") && s.status === "filled",
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function ruleOf(status: PaperStatus): RuleLike | null {
  const rule = (status as unknown as { exit_rule?: RuleLike | null }).exit_rule;
  return rule && typeof rule.stop === "number" ? rule : null;
}

function positionOf(status: PaperStatus): PositionLike | null {
  return (status.position as unknown as PositionLike | null) ?? null;
}

/** The plan of a new entry under the slot's rule: the open position's levels when it is still open (or the
 * closed trade's), else the rule applied to the fill. */
export function entryPlan(status: PaperStatus, s: SignalLike, trades: readonly TradeLike[]): EntryPlan {
  const pos = positionOf(status);
  const held: PositionLike | TradeLike | undefined = pos && pos.symbol === s.symbol
    ? pos
    : trades.find((t) => t.symbol === s.symbol && t.entry_price === s.fill_price);
  const entry = s.fill_price ?? (held && "entry" in held ? held.entry?.price : (held as TradeLike | undefined)?.entry_price) ?? 0;
  const base: EntryPlan = {
    entry,
    lots: held?.lots ?? null,
    lotSize: held?.lot_size ?? null,
    units: held?.units ?? null,
    trigger: typeof s.order_price === "number" ? s.order_price : null,
  };
  const rule = ruleOf(status);
  const levels = held?.levels ?? null;
  if (!rule) return { ...base, noRule: true };
  if (rule.kind === "premium") {
    const noTarget = rule.target >= NO_TARGET;
    return {
      ...base,
      stop: levels?.premium_stop ?? round2(entry * (1 - rule.stop)),
      stopFrac: rule.stop,
      target: noTarget ? null : levels?.premium_target ?? round2(entry * (1 + rule.target)),
      targetFrac: noTarget ? null : rule.target,
      trailEvery: rule.trail_every ?? null,
      trailBy: rule.trail_by ?? null,
    };
  }
  return { ...base, indexStop: levels?.index_stop ?? null, indexTarget: levels?.index_target ?? null };
}

/** R of a closed trade: premium rules against the stop fraction, index rules against the index stop. */
export function tradeR(status: PaperStatus, t: TradeLike): number | null {
  const rule = ruleOf(status);
  if (!rule) return null;
  if (rule.kind === "premium") {
    return t.entry_price != null && t.exit_price != null && t.entry_price > 0 ? exitR(t.entry_price, t.exit_price, rule.stop) : null;
  }
  const stop = t.levels?.index_stop;
  if (stop == null || t.index_entry == null || t.index_exit == null || t.index_entry === stop) return null;
  const dir = t.direction === "SHORT" ? -1 : 1;
  return (dir * (t.index_exit - t.index_entry)) / Math.abs(t.index_entry - stop);
}

const positionKey = (p: PositionLike): string => `${p.symbol ?? ""}|${p.entry?.at_ms ?? ""}`;

/**
 * The alerts between the last poll of a slot (`prev`) and this one, and the slot's new memory.
 *
 * Only live trades sound. Nothing sounds for:
 * - a replay run (a Start after the close), or a signal or trade marked `replay` (decided while a late Start caught up
 *   from the day's recording, before it went live);
 * - the first poll of a slot, a new day, or the first poll after the slot became running (whatever is already there
 *   was decided before this page saw the slot live: a reload, or a Start's catch-up);
 * - a slot switched off (`slotOn` false). Its memory still moves on, so switching it back on later does not replay
 *   what happened meanwhile.
 */
export function slotAlerts(prev: SlotMemory | undefined, status: PaperStatus, slotOn: boolean): {
  alerts: PaperAlert[];
  memory: SlotMemory;
} {
  const entries = filledEntries(status);
  const trades = (status.trades ?? []) as unknown as TradeLike[];
  const memory: SlotMemory = {
    day: status.day,
    running: status.state === "running",
    entries: new Set(entries.map(entryKey)),
    exits: new Set(trades.map(exitKey)),
    stops: {},
  };
  const pos = positionOf(status);
  const rule = ruleOf(status);
  const stopNow = pos?.levels?.premium_stop;
  if (pos && typeof stopNow === "number") memory.stops![positionKey(pos)] = stopNow;
  const watching = prev !== undefined && prev.running && prev.day === status.day && status.day !== null;
  if (!watching || !slotOn || status.source === "replay") return { alerts: [], memory };

  const alerts: PaperAlert[] = [];
  for (const s of entries) {
    if (prev.entries.has(entryKey(s)) || !isLive(s.source)) continue;
    alerts.push({
      kind: "entry", slot: status.slot, action: "BUY", contract: s.symbol ?? "", price: s.fill_price,
      plan: entryPlan(status, s, trades),
    });
  }
  // the trailing stop moved on the open position (paper engine; never a real stop)
  if (pos && rule?.kind === "premium" && typeof stopNow === "number" && isLive(pos.source)) {
    const before = prev.stops?.[positionKey(pos)];
    const entryPrice = pos.entry?.price;
    if (before != null && Math.abs(stopNow - before) > 1e-9 && entryPrice != null && entryPrice > 0) {
      alerts.push({
        kind: "sl", slot: status.slot, action: "SELL", contract: pos.symbol ?? "", price: stopNow,
        move: { from: before, to: stopNow, entry: entryPrice, stopFrac: rule.stop },
      });
    }
  }
  for (const t of trades) {
    if (prev.exits.has(exitKey(t)) || !isLive(t.source)) continue;
    alerts.push({
      kind: "exit", slot: status.slot, action: "SELL", contract: t.symbol, price: t.exit_price ?? null,
      reason: exitReasonLabel(t.exit_reason), net: t.net,
      r: tradeR(status, t), holdMinutes: holdMinutes(t.entry_at_ms, t.exit_at_ms),
    });
  }
  // an entry and its exit inside one poll: the entry first, then a stop move, then the exit
  const order = { entry: 0, sl: 1, exit: 2 } as const;
  alerts.sort((a, b) => order[a.kind] - order[b.kind]);
  return { alerts, memory };
}

/** Every slot of one poll: the alerts in slot order, and the memory for the next poll. */
export function deskAlerts(prev: AlertMemory, slots: PaperStatus[], slotOn: (slot: string) => boolean): {
  alerts: PaperAlert[];
  memory: AlertMemory;
} {
  const memory: AlertMemory = {};
  const alerts: PaperAlert[] = [];
  for (const status of slots) {
    const out = slotAlerts(prev[status.slot], status, slotOn(status.slot));
    memory[status.slot] = out.memory;
    alerts.push(...out.alerts);
  }
  return { alerts, memory };
}

/** The notification for a paper alert: always PAPER (the paper engine never places a real trade). */
export function alertNotification(a: PaperAlert): TradeMessage {
  const mode = modeOf("paper", a.slot);
  if (a.kind === "entry") {
    return entryMessage(mode, a.slot, a.contract, a.plan ?? { entry: a.price ?? 0 });
  }
  if (a.kind === "sl" && a.move) return slMoveMessage(mode, a.slot, a.contract, a.move);
  return exitMessage(mode, a.slot, a.contract, {
    exitPrice: a.price, reason: a.reason ?? "exit", net: a.net ?? null, r: a.r ?? null, holdMinutes: a.holdMinutes ?? null,
  });
}
