// EventBridge rules use UTC. Only the candidate at 08:00 London may start a run.
export const DAILY_RECONCILIATION_REQUESTER = "daily-scheduler";
const london = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function localParts(timestamp: string | number) {
  const ms = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return undefined;
  return Object.fromEntries(london.formatToParts(ms).map(part => [part.type, part.value]));
}
export function londonDay(timestamp: string | number): string | undefined {
  const p = localParts(timestamp);
  return p ? [p.year, p.month, p.day].join("-") : undefined;
}
export function reconciliationTrigger(event: unknown, now = Date.now()): "health" | "daily" | "ignore" {
  if (!event || typeof event !== "object") return "ignore";
  const input = event as { mode?: unknown; scheduledAt?: unknown };
  if (input.mode === "health") return "health";
  if (input.mode !== "daily-reconciliation" || typeof input.scheduledAt !== "string") return "ignore";
  const at = Date.parse(input.scheduledAt);
  if (!Number.isFinite(at) || at > now + 60_000 || now - at > 15 * 60_000) return "ignore";
  const p = localParts(at);
  return p?.hour === "08" && p.minute === "00" && londonDay(at) === londonDay(now) ? "daily" : "ignore";
}
export function dailyReconciliationDue(current: {
  pending: boolean; requestedAt?: string; lastRequestedAt?: string; lastCompletedAt?: string; lastFailedAt?: string;
} | undefined, now = Date.now()): boolean {
  if (!current) return true;
  if (current.pending) return false;
  const today = londonDay(now)!;
  return ![current.requestedAt, current.lastRequestedAt, current.lastCompletedAt, current.lastFailedAt]
    .some(at => at && (londonDay(at) || "") >= today);
}

// The 5-minute EventBridge tick's scheduled timestamp is stable across delivery
// jitter/retries. Exactly one of every three regular ticks is a maintenance tick.
// Legacy/manual health payloads without a usable timestamp run the full sweep.
export function healthMaintenanceDue(event: unknown): boolean {
  const at = event && typeof event === "object" ? (event as { scheduledAt?: unknown }).scheduledAt : undefined;
  if (typeof at !== "string") return true;
  const ms = Date.parse(at);
  return !Number.isFinite(ms) || Math.floor(ms / 300_000) % 3 === 0;
}
