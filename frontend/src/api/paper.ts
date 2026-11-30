import { deleteJson, getJson, postJson, putJson } from "./client";
import type { PaperMark, PaperSignal } from "../paper/present";
import type { AssistSettings, AssistState, AssistTicket } from "../paper/assist";
import type {
  AccountStopProgress,
  OrderHelper,
  PaperOpenPosition,
  RealTotals,
  RealTradeLog,
  RealVsPaper,
} from "../paper/real";
import type { ExitCounts, ReportRow } from "../report/present";
import type { PaperTradeRow } from "../paper/trades";

/** One paper slot ("1".."6"): its own strategy, position and P&L. */
export interface PaperStatus {
  slot: string;
  state: "running" | "starting" | "stopped" | "disabled";
  ended_by: string | null;
  day: string | null;
  strategy: string | null;
  params: Record<string, unknown>;
  wanted_keys: string[];
  signals: PaperSignal[];
  trades: { symbol: string; net: number; exit_reason: string }[];
  summary: {
    trades: number; wins: number; net: number; modelled_legs: number; exits?: ExitCounts;
    /** the net had resting orders taken the exits paper's ticks missed (backend app/paper/shadow.py) */
    shadow_net?: number;
    shadow_diff?: number;
  } | null;
  position: PaperOpenPosition | null;
  mark: PaperMark | null;
  /** one row per closed trade (backend app/exits/report.py) */
  report?: ReportRow[];
  exit_rule?: { kind: string; stop: number; target: number } | null;
  /** live, or replay: a run started after the day's session ended (kept apart, never counted) */
  source?: "live" | "replay";
  /** who started the slot: launchd paper_autostart, or the Paper panel */
  start_source?: "auto" | "hand" | null;
  /** slot 9 only: the expiry straddle book the paper panel draws */
  book_status?: string | null;
  book?: ExpiryBookView | null;
}

export interface ExpiryLegView {
  kind: string;
  entry: number;
  stop: number;
  exit: number | null;
  reason: string | null;
  entry_ms: number;
  exit_ms: number | null;
}

export interface ExpiryBookView {
  status: "waiting" | "open" | "done" | "no_trade" | "missed_entry" | string;
  spot_at_entry: number | null;
  strike: number | null;
  legs: ExpiryLegView[];
  gross: number;
  costs: number;
  net: number;
}

export interface PaperWeek {
  week: string;
  totals: { trades: number; net: number; gross?: number; costs?: number; shadow_net?: number; shadow_diff?: number };
  exits: ExitCounts;
  excluded: string[];
}

/** Both slots; `state` is running when either runs. */
export interface PaperDeskStatus {
  state: "running" | "stopped" | "disabled";
  slots: PaperStatus[];
}

export const PAPER_SLOTS = ["1", "2", "3", "4", "5", "6", "7"] as const;

export const fetchPaperStatus = (): Promise<PaperDeskStatus> => getJson<PaperDeskStatus>("/api/paper/status");

export const startPaper = (
  slot: string,
  strategy: string,
  params: Record<string, unknown>,
  startSource: "auto" | "hand" = "hand",
): Promise<PaperStatus> =>
  postJson<PaperStatus>("/api/paper/start", { strategy, params, slot, start_source: startSource });

export const fetchPaperWeek = (slot: string, day: string): Promise<PaperWeek> =>
  getJson<PaperWeek>(`/api/paper/week?slot=${encodeURIComponent(slot)}&day=${encodeURIComponent(day)}`);

export const stopPaper = (slot: string): Promise<PaperStatus> =>
  postJson<PaperStatus>(`/api/paper/stop?slot=${encodeURIComponent(slot)}`, {});

/** Every paper trade over the slots, one row each (live days only). */
export const fetchPaperTrades = (): Promise<{ rows: PaperTradeRow[] }> => getJson<{ rows: PaperTradeRow[] }>("/api/paper/trades");

export interface PaperTradeWithReal extends PaperTradeRow {
  paper_key: string;
  real: RealTradeLog | null;
  real_vs_paper: RealVsPaper | null;
}

export interface RealTradesResponse {
  rows: PaperTradeWithReal[];
  totals: RealTotals;
  settings: { account_stop: number };
}

export const fetchRealTrades = (opts?: { slot?: string; from?: string; to?: string }): Promise<RealTradesResponse> => {
  const q = new URLSearchParams();
  if (opts?.slot) q.set("slot", opts.slot);
  if (opts?.from) q.set("from", opts.from);
  if (opts?.to) q.set("to", opts.to);
  const qs = q.toString();
  return getJson<RealTradesResponse>(`/api/paper/real${qs ? `?${qs}` : ""}`);
};

export const upsertRealTrade = (body: {
  slot: string;
  day: string;
  fill_time: number;
  contract?: string | null;
  entry_time: number;
  entry_price: number;
  exit_time: number;
  exit_price: number;
  exit_reason: string;
  charges: number;
  units: number;
}): Promise<{ trade: RealTradeLog }> => putJson("/api/paper/real", body);

export const deleteRealTrade = (key: string): Promise<{ deleted: string }> =>
  deleteJson(`/api/paper/real?key=${encodeURIComponent(key)}`);

export const fetchRealSettings = (): Promise<{ account_stop: number }> => getJson("/api/paper/real/settings");

export const saveRealSettings = (account_stop: number): Promise<{ account_stop: number }> =>
  putJson("/api/paper/real/settings", { account_stop });

export const fetchOrderHelper = (slot = "3"): Promise<{ slot: string; helper: OrderHelper | null; state: string }> =>
  getJson(`/api/paper/real/order-helper?slot=${encodeURIComponent(slot)}`);

export const fetchAssist = (): Promise<AssistState> => getJson("/api/paper/assist");

export const saveAssistSettings = (body: AssistSettings): Promise<AssistSettings> =>
  putJson("/api/paper/assist/settings", body);

export const fetchAssistTicket = (slot: string, decidedAtMs: number): Promise<{ ticket: AssistTicket | null; state: string }> =>
  getJson(`/api/paper/assist/ticket?slot=${encodeURIComponent(slot)}&decided_at_ms=${decidedAtMs}`);

export const postAssistTaken = (body: Record<string, unknown>): Promise<{ record: { stop: number; target: number; max_loss: number } }> =>
  postJson("/api/paper/assist/taken", body);

export const postAssistSkipped = (body: Record<string, unknown>): Promise<{ record: { kind: string } }> =>
  postJson("/api/paper/assist/skipped", body);

export const postAssistClosed = (body: Record<string, unknown>): Promise<{ record: { net: number } }> =>
  postJson("/api/paper/assist/closed", body);

export const postAssistTrail = (body: Record<string, unknown>): Promise<{ record: { stop: number } }> =>
  postJson("/api/paper/assist/trail", body);

export const postAssistPractice = (body: { bars: unknown[] }): Promise<{ id: string; shown: unknown[]; signal_close: number }> =>
  postJson("/api/paper/assist/practice", body);

export const postAssistPracticeRead = (body: Record<string, unknown>): Promise<{ saved: boolean }> =>
  postJson("/api/paper/assist/practice/read", body);

export const postAssistPracticeReveal = (): Promise<{ score: { direction_hit: boolean | null } }> =>
  postJson("/api/paper/assist/practice/reveal", {});

export type { AccountStopProgress, OrderHelper, RealTotals };

export interface PremiumView {
  symbol: string;
  key: string | null;
  ltp: number | null;
  bars: { time: number; open: number; high: number; low: number; close: number }[];
}

/** Today's 1m premium bars and LTP of one contract, from the live feed (read only). */
export const fetchPremium = (symbol: string): Promise<PremiumView> =>
  getJson<PremiumView>(`/api/paper/premium?symbol=${encodeURIComponent(symbol)}`);
