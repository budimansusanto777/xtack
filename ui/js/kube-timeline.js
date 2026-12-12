// @ts-check
// Kube Event Timeline tab: filters, cached snapshot, manual refresh, and copyable report.
import { $, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { prefillInvestigateForm } from "./post-deploy.js";

const FILTERS_STORAGE_KEY = "xtack-kube-timeline-filters";
const KIND_LABELS = {
  restart: "Container restarts",
  cannotStart: "Crash loops and image errors",
  evicted: "Evictions",
  failed: "Failed pods",
  unschedulable: "Pods that could not be scheduled",
  deploy: "Deploys",
  autoscaler: "Autoscaler changes",
};
const CONTEXT_KINDS = new Set(["deploy", "autoscaler"]);
const ENV_LABELS = { prod: "Production", stg: "Staging", sandbox: "Sandbox", dev: "Dev" };

const kt = {
  loaded: false,
  loading: false,
  /** @type {any} */
  options: null,
  /** @type {any} */
  filters: null,
  /** @type {any} */
  snapshot: null,
  search: "",
  /** @type {number | null} */
  ageTimer: null,
};

/** @param {string} kind @param {string} message */
function showBanner(kind, message) {
  const box = $("kt-banner");
  if (!box) return;
  if (!message) {
    box.hidden = true;
    return;
  }
  setResultBox(box, kind, message);
}

/** @param {number} ms */
function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** @param {string | null} iso */
function formatStamp(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`;
}

function renderAge() {
  const el = $("kt-age");
  if (!el) return;
  const fetchedAt = kt.snapshot?.fetchedAt;
  if (!fetchedAt) {
    el.className = "badge badge-neutral";
    el.textContent = "No data";
    el.title = "Nothing saved for these filters yet. Click Refresh.";
    return;
  }
  const ageMs = Date.now() - Date.parse(fetchedAt);
  const stale = ageMs > Number(kt.snapshot.staleAfterMs || 15 * 60_000);
  el.className = stale ? "badge badge-warn" : "badge badge-ok";
  el.textContent = `Data: ${formatAge(ageMs)}${stale ? " (stale)" : ""}`;
  el.title = `Read from Grafana at ${formatStamp(fetchedAt)}`;
}

function readSavedFilters() {
  try {
    const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveFilters() {
  try {
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(kt.filters));
  } catch {
    // Storage full or disabled: filters just reset on reload.
  }
}

/**
 * @param {string} containerId
 * @param {Array<{ value: string, label: string, italic?: boolean }>} items
 * @param {string[]} selected
 * @param {string} name
 */
function renderChecks(containerId, items, selected, name) {
  const el = $(containerId);
  if (!el) return;
  if (items.length === 0) {
    el.innerHTML = '<span class="helper-text">None available.</span>';
    return;
  }
  el.innerHTML = items
    .map(
      (item) => `<label class="obs-inline-check${item.italic ? " kt-context" : ""}">
        <input type="checkbox" data-kt-${name}="${escapeHtml(item.value)}" ${
        selected.includes(item.value) ? "checked" : ""
      } />
        <span>${escapeHtml(item.label)}</span>
      </label>`
    )
    .join("");
}

function renderFilters() {
  const opts = kt.options;
  const f = kt.filters;
  if (!opts || !f) return;
  renderChecks(
    "kt-envs",
    opts.envs.map((v) => ({ value: v, label: ENV_LABELS[v] || v })),
    f.envs,
    "env"
  );
  const orgItems = opts.orgs.map((o) => ({ value: String(o.orgId), label: o.name }));
  for (const org of f.orgs) {
    if (!orgItems.some((o) => o.value === org)) orgItems.push({ value: org, label: org });
  }
  renderChecks("kt-orgs", orgItems, f.orgs, "org");
  if (orgItems.length === 0 && Array.isArray(opts.errors) && opts.errors.length > 0) {
    const orgsEl = $("kt-orgs");
    if (orgsEl) {
      orgsEl.innerHTML = `<span class="helper-text">Could not list Grafana orgs: ${escapeHtml(opts.errors.join(" | "))}</span>`;
    }
  }
  renderChecks(
    "kt-kinds",
    opts.kinds.map((k) => ({ value: k, label: KIND_LABELS[k] || k, italic: CONTEXT_KINDS.has(k) })),
    f.kinds,
    "kind"
  );
  const rangeSel = /** @type {HTMLSelectElement | null} */ ($("kt-range"));
  if (rangeSel) {
    rangeSel.innerHTML = opts.rangeHours
      .map((h) => `<option value="${h}" ${h === f.rangeHours ? "selected" : ""}>Last ${h} hour${h === 1 ? "" : "s"}</option>`)
      .join("");
  }
  const nsInput = /** @type {HTMLInputElement | null} */ ($("kt-namespaces"));
  if (nsInput && document.activeElement !== nsInput) nsInput.value = f.namespaces.join(", ");
}

/** @param {any} row */
function rowMatchesSearch(row) {
  const q = kt.search.trim().toLowerCase();
  if (!q) return true;
  const pods = (row.pods || []).map((p) => p.pod).join(" ");
  return `${row.namespace} ${row.workload} ${pods} ${row.details} ${row.label}`.toLowerCase().includes(q);
}

/** @param {any} row */
function podsCellHtml(row) {
  const count = Number(row.podCount || 0);
  if (count === 0) return '<span class="helper-text">-</span>';
  const label = row.kind === "deploy" ? "ReplicaSet" : "pod";
  const summary = `${count} ${label}${count === 1 ? "" : "s"}`;
  const items = (row.pods || [])
    .map((p) => {
      const parts = [p.container, p.count > 1 ? `×${p.count}` : "", p.reason, p.exitCode !== null && p.exitCode !== undefined ? `exit ${p.exitCode}` : "", formatStamp(p.time)]
        .filter(Boolean)
        .join(" · ");
      return `<li><span class="mono">${escapeHtml(p.pod)}</span>${parts ? ` <span class="helper-text">${escapeHtml(parts)}</span>` : ""}</li>`;
    })
    .join("");
  const more = count > (row.pods || []).length ? `<li class="helper-text">+${count - row.pods.length} more</li>` : "";
  return `<details class="kt-pods"><summary>${escapeHtml(summary)}</summary><ul>${items}${more}</ul></details>`;
}

/** @param {any} row */
function whatBadgeHtml(row) {
  const cls = row.context
    ? "badge badge-neutral"
    : row.kind === "restart" || row.kind === "cannotStart"
    ? "badge badge-err"
    : "badge badge-warn";
  const count = row.count > 1 ? ` ×${row.count}` : "";
  return `<span class="${cls}">${escapeHtml(row.label)}${escapeHtml(count)}</span>`;
}

function renderTable() {
  const tbody = $("kt-tbody");
  if (!tbody) return;
  const rows = (kt.snapshot?.rows || []).filter(rowMatchesSearch);
  if (!kt.snapshot) {
    tbody.innerHTML = `<tr><td colspan="7" class="helper-text">${
      kt.loading ? "Loading..." : "Nothing saved for these filters yet. Click Refresh to read Grafana."
    }</td></tr>`;
    return;
  }
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="helper-text">No events match these filters.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((row, i) => {
      const links = [
        row.exploreUrl
          ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(row.exploreUrl)}" target="_blank" rel="noopener noreferrer">Grafana</a>`
          : "",
        row.logsUrl
          ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(row.logsUrl)}" target="_blank" rel="noopener noreferrer">Logs</a>`
          : "",
        row.context
          ? ""
          : `<button type="button" class="btn btn-primary btn-sm" data-kt-investigate="${i}">Investigate</button>`,
      ].join("");
      return `<tr class="${row.context ? "kt-context-row" : ""}">
        <td class="mono obs-nowrap">${escapeHtml(formatStamp(row.time) || "-")}</td>
        <td>${whatBadgeHtml(row)}</td>
        <td class="mono">${escapeHtml(row.namespace)}</td>
        <td class="mono"><strong>${escapeHtml(row.workload)}</strong></td>
        <td>${podsCellHtml(row)}</td>
        <td>${escapeHtml(row.details)}</td>
        <td class="obs-right"><div class="obs-actions">${links}</div></td>
      </tr>`;
    })
    .join("");
  tbody.dataset.rowCount = String(rows.length);
}

function renderSummary() {
  const summary = $("kt-summary");
  const chips = $("kt-chips");
  const queriesBody = $("kt-queries-body");
  const snap = kt.snapshot;
  if (!snap) {
    if (summary) summary.textContent = "";
    if (chips) chips.innerHTML = "";
    if (queriesBody) queriesBody.innerHTML = "";
    return;
  }
  const rows = snap.rows || [];
  if (summary) {
    summary.textContent = `${snap.eventCount} event(s) in ${rows.length} row(s), newest first, last ${
      snap.range?.hours
    }h (${formatStamp(snap.range?.fromIso)} to ${formatStamp(snap.range?.toIso)}) · ${snap.queryCount} Prometheus queries`;
  }
  if (chips) {
    chips.innerHTML = Object.entries(snap.counts || {})
      .map(
        ([kind, n]) =>
          `<span class="service-pill${CONTEXT_KINDS.has(kind) ? " kt-context" : ""}">${escapeHtml(
            KIND_LABELS[kind] || kind
          )}: <strong class="num">${Number(n)}</strong></span>`
      )
      .join("");
  }
  if (queriesBody) {
    queriesBody.innerHTML = (snap.queries || [])
      .map(
        (q) =>
          `<div class="helper-text">${escapeHtml(q.label)}</div><pre class="obs-query-box">${escapeHtml(q.query)}</pre>`
      )
      .join("");
  }
}

function renderAll() {
  renderFilters();
  renderAge();
  renderSummary();
  renderTable();
  const refreshBtn = /** @type {HTMLButtonElement | null} */ ($("btn-kt-refresh"));
  if (refreshBtn) {
    refreshBtn.disabled = kt.loading;
    refreshBtn.textContent = kt.loading ? "Reading..." : "Refresh";
  }
}

/** @param {any} res */
function applyResponse(res) {
  kt.snapshot = res?.snapshot || null;
  if (res?.filters) kt.filters = res.filters;
  const errors = Array.isArray(kt.snapshot?.errors) ? kt.snapshot.errors : [];
  if (res?.throttled) {
    const secs = Math.ceil(Number(res.nextRefreshInMs || 0) / 1000);
    showBanner("info", `Showing the copy read ${formatAge(Date.now() - Date.parse(kt.snapshot?.fetchedAt || ""))}. Refresh is limited to once a minute per filter set; try again in ${secs}s.`);
  } else if (errors.length > 0) {
    showBanner("info", `Some signals could not be read (rows for them may be missing): ${errors.slice(0, 3).join(" | ")}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ""}`);
  } else {
    showBanner("info", "");
  }
}

/** @param {boolean} refresh */
async function loadTimeline(refresh) {
  if (!kt.filters || kt.loading) return;
  kt.loading = true;
  renderAll();
  try {
    const res = await apiJson("/api/observability/kube-timeline", {
      method: "POST",
      body: JSON.stringify({ filters: kt.filters, refresh }),
    });
    applyResponse(res);
  } catch (err) {
    showBanner("err", err.message);
  } finally {
    kt.loading = false;
    renderAll();
  }
}

async function ensureLoaded() {
  if (kt.loaded) return;
  kt.loaded = true;
  try {
    kt.options = await apiJson("/api/observability/kube-timeline/options");
  } catch (err) {
    kt.loaded = false;
    showBanner("err", err.message);
    return;
  }
  if (Array.isArray(kt.options.errors) && kt.options.errors.length > 0) {
    showBanner("info", kt.options.errors.join(" | "));
  }
  kt.filters = { ...kt.options.defaults, ...(readSavedFilters() || {}) };
  await loadTimeline(false);
  if (kt.ageTimer === null) kt.ageTimer = window.setInterval(renderAge, 30_000);
}

/**
 * @param {string} name
 * @param {string} value
 * @param {boolean} checked
 */
function toggleFilterValue(name, value, checked) {
  const field = name === "env" ? "envs" : name === "org" ? "orgs" : "kinds";
  const current = new Set(kt.filters[field]);
  if (checked) current.add(value);
  else current.delete(value);
  kt.filters = { ...kt.filters, [field]: Array.from(current) };
}

function onFiltersChanged() {
  saveFilters();
  loadTimeline(false);
}

function buildReport() {
  const snap = kt.snapshot;
  if (!snap) return "";
  const rows = (snap.rows || []).filter(rowMatchesSearch);
  const lines = [
    `Kube Event Timeline · last ${snap.range?.hours}h · read ${formatStamp(snap.fetchedAt)}`,
    `${snap.eventCount} event(s) in ${rows.length} row(s)`,
    "",
    ...rows.map(
      (r) =>
        `- ${formatStamp(r.time) || "-"} · ${r.label}${r.count > 1 ? ` ×${r.count}` : ""} · ${r.namespace}/${r.workload} · ${r.details}`
    ),
  ];
  return lines.join("\n");
}

export function wireKubeTimelineEvents() {
  window.addEventListener("xtack:tab-changed", (ev) => {
    const detail = /** @type {CustomEvent} */ (ev).detail || {};
    if (detail.tabId === "tab-obs-kube") ensureLoaded();
  });
  if (document.querySelector('#tab-obs-kube[aria-selected="true"]')) ensureLoaded();

  $("btn-kt-refresh")?.addEventListener("click", () => loadTimeline(true));

  for (const [id, name] of [
    ["kt-envs", "env"],
    ["kt-orgs", "org"],
    ["kt-kinds", "kind"],
  ]) {
    $(id)?.addEventListener("change", (ev) => {
      const input = /** @type {HTMLInputElement | null} */ (ev.target);
      const value = input?.getAttribute(`data-kt-${name}`);
      if (!input || value === null || !kt.filters) return;
      toggleFilterValue(name, value, input.checked);
      onFiltersChanged();
    });
  }

  $("kt-range")?.addEventListener("change", (ev) => {
    if (!kt.filters) return;
    kt.filters = { ...kt.filters, rangeHours: Number(/** @type {HTMLSelectElement} */ (ev.target).value) };
    onFiltersChanged();
  });

  $("kt-namespaces")?.addEventListener("change", (ev) => {
    if (!kt.filters) return;
    const namespaces = /** @type {HTMLInputElement} */ (ev.target).value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    kt.filters = { ...kt.filters, namespaces };
    onFiltersChanged();
  });

  $("kt-search")?.addEventListener("input", (ev) => {
    kt.search = /** @type {HTMLInputElement} */ (ev.target).value;
    renderTable();
  });

  $("btn-kt-copy")?.addEventListener("click", async () => {
    const report = buildReport();
    if (!report) {
      showBanner("info", "Nothing to copy yet. Click Refresh first.");
      return;
    }
    try {
      await navigator.clipboard.writeText(report);
      showBanner("ok", "Report copied to the clipboard.");
    } catch (err) {
      showBanner("err", `Copy failed: ${err.message}`);
    }
  });

  $("kt-tbody")?.addEventListener("click", (ev) => {
    const btn = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (ev.target)?.closest?.("[data-kt-investigate]")
    );
    if (!btn) return;
    const rows = (kt.snapshot?.rows || []).filter(rowMatchesSearch);
    const row = rows[Number(btn.dataset.ktInvestigate)];
    if (!row) return;
    prefillInvestigateForm({
      service: row.workload,
      org: row.org || "",
      symptom: `${row.label}${row.count > 1 ? ` x${row.count}` : ""} in ${row.namespace}/${row.workload}: ${row.details}`,
    });
  });
}
