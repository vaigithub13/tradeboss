/// <reference lib="webworker" />
import { computeWatch, type WatchJob } from "./watchJob";

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (ev: MessageEvent<{ id: number; job: WatchJob }>) => {
  ctx.postMessage({ id: ev.data.id, signals: computeWatch(ev.data.job) });
};
