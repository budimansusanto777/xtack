// @ts-check
// Shared helpers for views that show a saved snapshot with its age (Kube timeline, Pub/Sub).

/** @param {number} ms */
export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Local "YYYY-MM-DD HH:MM:SS", or "" for a missing or invalid time. @param {string | null | undefined} iso */
export function formatStamp(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  /** @param {number} n */
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`;
}

/**
 * Show "Data: 5m ago", with "(stale)" and a warning color once older than staleAfterMs.
 * @param {HTMLElement | null} el
 * @param {string | null | undefined} fetchedAt
 * @param {number} staleAfterMs
 * @param {string} emptyTitle
 */
export function renderAgeBadge(el, fetchedAt, staleAfterMs, emptyTitle) {
  if (!el) return;
  if (!fetchedAt) {
    el.className = "badge badge-neutral";
    el.textContent = "No data";
    el.title = emptyTitle;
    return;
  }
  const ageMs = Date.now() - Date.parse(fetchedAt);
  const stale = ageMs > staleAfterMs;
  el.className = stale ? "badge badge-warn" : "badge badge-ok";
  el.textContent = `Data: ${formatAge(ageMs)}${stale ? " (stale)" : ""}`;
  el.title = `Read at ${formatStamp(fetchedAt)}`;
}
