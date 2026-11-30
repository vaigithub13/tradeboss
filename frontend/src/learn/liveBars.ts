/** Apply a live tick to the forming candle, then hand the closed candles to the study. */

export function pushLiveBar<T>(
  current: readonly T[],
  incoming: readonly T[],
  update: (bar: T) => void,
  key: (bar: T) => number,
): T[] {
  // A bar message carries the last two candles. The chart refuses to redraw a candle older than its
  // newest one (lightweight-charts throws), so only the newest and newer candles are redrawn; the
  // full list below still takes every incoming candle.
  const newest = current.length ? key(current[current.length - 1]!) : -Infinity;
  for (const bar of incoming) if (key(bar) >= newest) update(bar);
  const byTime = new Map(current.map((bar) => [key(bar), bar]));
  for (const bar of incoming) byTime.set(key(bar), bar);
  return [...byTime.values()].sort((a, b) => key(a) - key(b));
}
