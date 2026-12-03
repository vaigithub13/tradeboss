/** REAL notification text for the real-assist slots (5 and 7). Text only: no assist rule, stop or exit changes here. */

import {
  entryMessage,
  exitMessage,
  exitR,
  holdMinutes,
  modeOf,
  noticeMessage,
  price,
  slMoveMessage,
  type EntryPlan,
  type TradeMessage,
} from "../notify/tradeText";
import type { AssistEvent, AssistRecord, AssistTicket } from "./assist";
import { R_FRAC, TRAIL_BY, TRAIL_EVERY, lockStop, unitsOf } from "./liveTrade";

/** The plan a REAL entry shows: the ticket's limit, real lots, stop and target (or the trail and the +1R lock). */
export function ticketPlan(t: AssistTicket, opts: { lockOn: boolean; trigger?: number | null }): EntryPlan {
  const entry = t.suggested_limit ?? t.ask ?? t.ltp ?? t.paper_fill ?? 0;
  const trailing = Boolean(t.trailing);
  return {
    entry,
    stop: t.stop,
    stopFrac: t.stop_frac,
    target: trailing ? null : t.target,
    targetFrac: trailing ? null : t.target_frac,
    trailEvery: trailing ? TRAIL_EVERY : null,
    trailBy: trailing ? TRAIL_BY : null,
    lockAt: trailing && opts.lockOn && entry > 0 ? lockStop(entry) : null,
    lots: t.lots,
    lotSize: t.lot_size,
    units: t.quantity,
    risk: t.max_loss,
    trigger: opts.trigger ?? null,
  };
}

export function realEntryMessage(event: AssistEvent, ticket: AssistTicket | null, opts: {
  lockOn: boolean;
  trigger?: number | null;
  /** without a ticket: the slot rule's plan on the paper fill, without lots (real lots are on the ticket) */
  fallback?: EntryPlan;
}): TradeMessage {
  const mode = modeOf("assist", event.slot);
  const contract = ticket?.contract ?? event.contract;
  const plan = ticket
    ? ticketPlan(ticket, opts)
    : { ...(opts.fallback ?? { entry: event.fillPrice ?? 0 }), lots: null, lotSize: null, units: null, risk: null, trigger: opts.trigger ?? null };
  return entryMessage(mode, event.slot, contract, plan);
}

/** The paper engine exited the slot's trade: the real one should follow. R and net from the real fill when the
 * real trade is open (net before charges), else from the paper prices. */
export function realExitMessage(event: AssistEvent, real: AssistRecord | null, stopFrac = R_FRAC): TradeMessage {
  const mode = modeOf("assist", event.slot);
  const entry = real?.fill_price ?? event.entryPrice ?? null;
  const exit = event.exitPrice ?? null;
  const units = real ? unitsOf(real) : 0;
  const r = entry != null && exit != null && entry > 0 ? exitR(entry, exit, stopFrac) : null;
  const net = real && entry != null && exit != null && units > 0 ? (exit - entry) * units : null;
  return exitMessage(mode, event.slot, event.contract, {
    exitPrice: exit,
    reason: event.reason ?? "exit",
    r,
    net,
    holdMinutes: holdMinutes(real?.entry_time != null ? real.entry_time * 1000 : event.entryAtMs, event.exitAtMs),
    note: net != null ? "Check your real position (net before charges)." : "Check your real position.",
  });
}

/** A trail step or the +1R lock: from the real stop held now to the new one. */
export function realSlMoveMessage(rec: AssistRecord | null, slot: string, contract: string, to: number): TradeMessage | null {
  const entry = rec?.fill_price ?? null;
  const from = rec?.stop ?? null;
  if (entry == null || !(entry > 0) || from == null) return null;
  const msg = slMoveMessage(modeOf("assist", slot), slot, contract, { from, to, entry, stopFrac: R_FRAC });
  return { ...msg, body: `${msg.body}\nMove your real SL to ${price(to)}.` };
}

export function realNotice(slot: string | null, headline: string, body: string, good = false): TradeMessage {
  return noticeMessage(modeOf("assist", slot ?? "5"), slot, headline, body, good);
}
