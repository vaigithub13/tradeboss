import { useEffect, useRef, useState } from "react";

import { playFrozenAlarm } from "../paper/sounds";
import { unansweredFor, useBackendStore } from "../store/backendStore";

/** No health answer for this long in market hours: the backend is frozen. */
export const FROZEN_AFTER_MS = 30_000;
/** The alarm sounds when the banner appears and again this often while it stays. */
export const ALARM_REPEAT_MS = 30_000;

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;

/** Monday to Friday, 09:15 to 15:30 IST. */
export function inMarketHours(nowMs: number): boolean {
  const ist = new Date(nowMs + IST_OFFSET_MS);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minute >= OPEN_MIN && minute < CLOSE_MIN;
}

export function isFrozen(clock: { lastOk: number | null; badSince: number | null }, nowMs: number): boolean {
  return inMarketHours(nowMs) && unansweredFor(clock, nowMs) >= FROZEN_AFTER_MS;
}

/** Red banner + siren when the API has not answered for 30 s during market hours. */
export function BackendWatchdog() {
  const lastOk = useBackendStore((s) => s.lastOk);
  const badSince = useBackendStore((s) => s.badSince);
  const [now, setNow] = useState(() => Date.now());
  const lastAlarm = useRef(0);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const frozen = isFrozen({ lastOk, badSince }, now);
  useEffect(() => {
    if (!frozen) {
      lastAlarm.current = 0;
      return;
    }
    if (now - lastAlarm.current >= ALARM_REPEAT_MS) {
      lastAlarm.current = now;
      playFrozenAlarm();
    }
  }, [frozen, now]);
  if (!frozen) return null;
  const seconds = Math.round(unansweredFor({ lastOk, badSince }, now) / 1000);
  return (
    <div
      role="alert"
      data-testid="backend-frozen"
      className="fixed inset-x-0 top-0 z-[1000] bg-red-700 px-4 py-2 text-center text-sm font-bold text-white shadow-lg"
    >
      BACKEND FROZEN — restart
      <span className="ml-3 font-normal text-red-100">
        No answer from the API for {seconds} s. Stop the backend (Ctrl+C) and run npm run session.
      </span>
    </div>
  );
}
