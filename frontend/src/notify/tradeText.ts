/** Phone / desktop text for trade events. Text only: nothing here changes a slot, an exit or the real assist.
 *
 * Every message starts with PAPER or REAL. REAL is only ever the real-assist slots 5 and 7 (the trades you place by
 * hand); everything the paper engine does, slots 5 and 7 included, is PAPER. Each message is at most three lines:
 * the title, and a body of one or two lines. */

export type TradeMode = "PAPER" | "REAL";

/** The real-assist slots. A paper slot is never REAL. */
export const REAL_SLOTS = ["5", "7"] as const;

/** ntfy priority: REAL is urgent, PAPER is normal. */
export const PRIORITY: Record<TradeMode, number> = { REAL: 5, PAPER: 3 };

export function modeOf(source: "paper" | "assist", slot: string): TradeMode {
  return source === "assist" && (REAL_SLOTS as readonly string[]).includes(slot) ? "REAL" : "PAPER";
}

/** REAL: 🟢 for an entry or a good outcome, 🔴 for a loss or a warning. PAPER: 🔔. */
export function emojiOf(mode: TradeMode, good = true): string {
  if (mode === "PAPER") return "🔔";
  return good ? "🟢" : "🔴";
}

export interface TradeMessage {
  title: string;
  body: string;
  mode: TradeMode;
  priority: number;
}

/** The exit plan at entry, per the slot's rule. Prices are premium unless marked index. */
export interface EntryPlan {
  entry: number;
  /** premium stop at entry, and its fraction of the entry (0.2 = −20%) */
  stop?: number | null;
  stopFrac?: number | null;
  /** premium target, or null when the slot has no fixed target */
  target?: number | null;
  targetFrac?: number | null;
  /** trailing stop: each +trailEvery of the entry raises the stop by trailBy of the entry */
  trailEvery?: number | null;
  trailBy?: number | null;
  /** real assist: the "+1R lock at 2R" setting is on; the lock price */
  lockAt?: number | null;
  /** index-level exits (ATR rule) */
  indexStop?: number | null;
  indexTarget?: number | null;
  /** the index level a stop order entered on */
  trigger?: number | null;
  /** no exit rule: the slot exits on the opposite signal */
  noRule?: boolean;
  lots?: number | null;
  lotSize?: number | null;
  units?: number | null;
  /** rupee risk when known better than (entry − stop) × units (the ticket's max loss) */
  risk?: number | null;
}

// ---------------------------------------------------------------- formatting

export function price(v: number): string {
  return v.toFixed(2);
}

function index(v: number): string {
  return v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pct(frac: number): string {
  const n = Math.round(frac * 1000) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function rupee(v: number): string {
  return `₹${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;
}

export function signedRupee(v: number): string {
  return `${v < 0 ? "−" : "+"}${rupee(v)}`;
}

export function signedR(r: number): string {
  const x = Math.round(r * 10) / 10;
  return `${x < 0 ? "−" : "+"}${Math.abs(x).toFixed(1)}R`;
}

function unitsOf(plan: EntryPlan): number | null {
  if (plan.units != null && plan.units > 0) return plan.units;
  if (plan.lots != null && plan.lotSize != null && plan.lots > 0 && plan.lotSize > 0) return plan.lots * plan.lotSize;
  return null;
}

function lotsText(plan: EntryPlan): string | null {
  const units = unitsOf(plan);
  if (plan.lots != null && plan.lots > 0 && plan.lotSize != null && plan.lotSize > 0) {
    return `${plan.lots} lot${plan.lots === 1 ? "" : "s"} × ${plan.lotSize}`;
  }
  return units != null ? `${units} qty` : null;
}

// ---------------------------------------------------------------- entry

/** "🔔 PAPER · Slot 4 · BUY NIFTY 25550 PE 08 DEC 26" + "Entry … · SL … · TP …" + "Risk … · Reward … (1 lot × 65)" */
export function entryMessage(mode: TradeMode, slot: string, contract: string, plan: EntryPlan): TradeMessage {
  const title = `${emojiOf(mode)} ${mode} · Slot ${slot} · BUY ${contract}`;
  const units = unitsOf(plan);
  const parts = [`Entry ${price(plan.entry)}`];
  let reward: number | null = null;
  if (plan.noRule) {
    parts.push("SL/TP: none — exits on the opposite signal");
  } else if (plan.indexStop != null || plan.indexTarget != null) {
    if (plan.indexStop != null) parts.push(`index SL ${index(plan.indexStop)}`);
    if (plan.indexTarget != null) parts.push(`TP ${index(plan.indexTarget)}`);
  } else {
    if (plan.stop != null) parts.push(`SL ${price(plan.stop)}${plan.stopFrac != null ? ` (−${pct(plan.stopFrac)}%)` : ""}`);
    if (plan.target != null) {
      parts.push(`TP ${price(plan.target)}${plan.targetFrac != null ? ` (+${pct(plan.targetFrac)}%)` : ""}`);
      if (units != null) reward = (plan.target - plan.entry) * units;
    } else if (plan.trailEvery != null && plan.trailBy != null) {
      parts.push(`TP: none — trail SL +${pct(plan.trailBy)}% per +${pct(plan.trailEvery)}%`);
    } else if (plan.stop != null) {
      parts.push("TP: none");
    }
  }
  const risk = plan.risk ?? (plan.stop != null && units != null && !plan.noRule ? (plan.entry - plan.stop) * units : null);
  const third: string[] = [];
  const lots = lotsText(plan);
  if (risk != null && risk > 0) third.push(`Risk ${rupee(risk)}`);
  if (reward != null && reward > 0) third.push(`Reward ${rupee(reward)}`);
  let line3 = third.join(" · ");
  if (lots) line3 = line3 ? `${line3} (${lots})` : lots;
  const extras: string[] = [];
  if (plan.lockAt != null) extras.push(`Lock +1R at 2R: ${price(plan.lockAt)}`);
  if (plan.trigger != null) extras.push(`trigger ${index(plan.trigger)}`);
  line3 = [line3, ...extras].filter(Boolean).join(" · ");
  return { title, body: line3 ? `${parts.join(" · ")}\n${line3}` : parts.join(" · "), mode, priority: PRIORITY[mode] };
}

// ---------------------------------------------------------------- SL move

/** R of a stop level against the entry: (stop − entry) / (entry × stop fraction). */
export function stopR(stop: number, entry: number, stopFrac: number): number {
  return (stop - entry) / (entry * stopFrac);
}

/** "SL moved 128.93 → 141.80 (+0.0R → locked +1R)" */
export function slMoveMessage(mode: TradeMode, slot: string, contract: string, move: {
  from: number;
  to: number;
  entry: number;
  stopFrac: number;
}): TradeMessage {
  const before = stopR(move.from, move.entry, move.stopFrac);
  const after = stopR(move.to, move.entry, move.stopFrac);
  const afterText = Math.round(after * 10) / 10 > 0 ? `locked ${signedR(after).replace(".0R", "R")}` : signedR(after);
  const good = move.to >= move.from;
  return {
    title: `${emojiOf(mode, good)} ${mode} · Slot ${slot} · SL ${contract}`,
    body: `SL moved ${price(move.from)} → ${price(move.to)} (${signedR(before)} → ${afterText})`,
    mode,
    priority: PRIORITY[mode],
  };
}

// ---------------------------------------------------------------- exit

export interface ExitFacts {
  exitPrice: number | null;
  reason: string;
  net?: number | null;
  r?: number | null;
  holdMinutes?: number | null;
  /** an extra line, e.g. "Check your real position." */
  note?: string;
}

/** R multiple of a closed premium trade under a premium stop fraction. */
export function exitR(entry: number, exit: number, stopFrac: number): number {
  return (exit - entry) / (entry * stopFrac);
}

export function holdMinutes(entryAtMs: number | null | undefined, exitAtMs: number | null | undefined): number | null {
  if (entryAtMs == null || exitAtMs == null || exitAtMs < entryAtMs) return null;
  return Math.round((exitAtMs - entryAtMs) / 60_000);
}

function holdText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "Exit 166.05 · stop · −1.0R · net −₹2,794 · 42 min" */
export function exitMessage(mode: TradeMode, slot: string, contract: string, facts: ExitFacts): TradeMessage {
  const good = facts.net != null ? facts.net >= 0 : facts.r != null ? facts.r >= 0 : !/stop/.test(facts.reason);
  const parts = [facts.exitPrice == null ? "Exit (price n/a)" : `Exit ${price(facts.exitPrice)}`, facts.reason || "exit"];
  if (facts.r != null && Number.isFinite(facts.r)) parts.push(signedR(facts.r));
  if (facts.net != null) parts.push(`net ${signedRupee(facts.net)}`);
  if (facts.holdMinutes != null) parts.push(holdText(facts.holdMinutes));
  const body = facts.note ? `${parts.join(" · ")}\n${facts.note}` : parts.join(" · ");
  return { title: `${emojiOf(mode, good)} ${mode} · Slot ${slot} · SELL ${contract}`, body, mode, priority: PRIORITY[mode] };
}

/** Any other trade notice (SL near, reminders): prefixed and limited to one body line. */
export function noticeMessage(mode: TradeMode, slot: string | null, headline: string, body: string, good = false): TradeMessage {
  const where = slot ? ` · Slot ${slot}` : "";
  return { title: `${emojiOf(mode, good)} ${mode}${where} · ${headline}`, body, mode, priority: PRIORITY[mode] };
}

/** REAL first: a batch of messages in the order they should go out. */
export function realFirst<T extends { mode: TradeMode }>(messages: readonly T[]): T[] {
  return [...messages].sort((a, b) => (a.mode === b.mode ? 0 : a.mode === "REAL" ? -1 : 1));
}
