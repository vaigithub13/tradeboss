/** Sends a popup to the phone too (backend forwards it to the ntfy app). Fire-and-forget: a failure never
 * affects the desktop popup or the sound. The backend sends each key once, so several tabs are fine. */
export function pushPhone(title: string, body: string, key?: string, priority?: number): void {
  try {
    if (typeof fetch !== "function") return;
    void fetch("/api/notify/phone", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(priority == null ? { title, body, key: key ?? null } : { title, body, key: key ?? null, priority }),
    }).catch(() => undefined);
  } catch {
    // no network / no backend: the desktop popup still shows
  }
}
