// @ts-check
import { $ } from "./util.js";

// The server rejects non-GET requests without this header (CSRF guard).
export const CSRF_HEADER = { "X-Xtack-Csrf": "1" };

export async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...CSRF_HEADER,
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || `Request failed with HTTP ${res.status}`);
  }
  return data;
}
