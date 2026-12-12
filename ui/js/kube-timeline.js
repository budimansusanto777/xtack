// @ts-check
// Kube Event Timeline tab: compact filter bar, cached snapshot, manual refresh, and copyable report.
import { $, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { prefillInvestigateForm } from "./post-deploy.js";
import { formatAge, formatStamp, renderAgeBadge } from "./snapshot-age.js";

const FILTERS_STORAGE_KEY = "xtack-kube-timeline-filters";
const ENV_STORAGE_KEY = "xtack-kube-timeline-env";
const ALL = "ALL";
const ALL_ORGS = "__all__";
const OTHER_ENV = "other";
/** Short pill labels; the long text is the pill tooltip. */
const KIND_PILLS = {
  restart: { label: "Restarts", title: "Container restarts, with the last termination reason and exit code" },
  cannotStart: { label: "Can't start", title: "Crash loops and image pull or config errors" },
  evicted: { label: "Evicted", title: "Pods evicted by the kubelet" },
  failed: { label: "Failed", title: "Pods in the Failed phase" },
  unschedulable: { label: "Unschedulable", title: "Pods the scheduler could not place" },
  deploy: { label: "Deploys", title: "New ReplicaSets: context that can explain a restart" },
  autoscaler: { label: "Autoscaler", title: "HPA replica changes: context that can explain a restart" },
};
const CONTEXT_KINDS = ["deploy", "autoscaler"];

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
  /** Kind shown in the table (client-side); ALL shows every fetched kind. */
  kindFilter: ALL,
  /** Environment shown in the table (client-side); ALL shows every environment. */
  envFilter: ALL,
  /** @type {number | null} */
  ageTimer: null,
};

/** @returns {string[]} */
function environmentNames() {
  return Array.isArray(kt.options?.environments) ? kt.options.environments : [];
}

/** @returns {string[]} */
function problemKinds() {
  return (kt.options?.kinds || []).filter((/** @type {string} */ k) => !CONTEXT_KINDS.includes(k));
}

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

function renderAge() {
  renderAgeBadge(
    $("kt-age"),
    kt.snapshot?.fetchedAt,
    Number(kt.snapshot?.staleAfterMs || 15 * 60_000),
    "Nothing read for these filters yet. Click Refresh."
  );
}

function readSaved(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or disabled: the choice just resets on reload.
  }
}

/**
 * Fetch filters: every problem kind is always read (the pills filter in the browser), plus the
 * context kinds the user switched on. Namespaces always come from the Observability scope.
 * @param {any} saved
 */
function buildFilters(saved) {
  const defaults = kt.options.defaults;
  const savedKinds = Array.isArray(saved?.kinds) ? saved.kinds : [];
  return {
    ...defaults,
    orgs: Array.isArray(saved?.orgs) && saved.orgs.length > 0 ? saved.orgs : defaults.orgs,
    rangeHours: saved?.rangeHours || defaults.rangeHours,
    kinds: [...problemKinds(), ...CONTEXT_KINDS.filter((k) => savedKinds.includes(k))],
    namespaces: defaults.namespaces,
  };
}

/** @param {any} row */
function rowVisible(row) {
  if (environmentNames().length > 0 && kt.envFilter !== ALL && (row.environment || OTHER_ENV) !== kt.envFilter) {
    return false;
  }
  if (kt.kindFilter !== ALL && row.kind !== kt.kindFilter) return false;
  const q = kt.search.trim().toLowerCase();
  if (!q) return true;
  const pods = (row.pods || []).map((/** @type {any} */ p) => p.pod).join(" ");
  return `${row.namespace} ${row.workload} ${pods} ${row.details} ${row.label}`.toLowerCase().includes(q);
}

/** Rows that pass the environment filter only, for the pill counts. @param {any} row */
function rowInEnvironment(row) {
  return environmentNames().length === 0 || kt.envFilter === ALL || (row.environment || OTHER_ENV) === kt.envFilter;
}

function renderSelects() {
  const opts = kt.options;
  const f = kt.filters;
  if (!opts || !f) return;

  const envSel = /** @type {HTMLSelectElement | null} */ ($("kt-env"));
  if (envSel) {
    const names = environmentNames();
    envSel.hidden = names.length === 0;
    if (names.length > 0 && kt.envFilter !== ALL && kt.envFilter !== OTHER_ENV && !names.includes(kt.envFilter)) {
      kt.envFilter = ALL;
    }
    envSel.innerHTML = [
      `<option value="${ALL}">Env: All</option>`,
      ...names.map((n) => `<option value="${escapeHtml(n)}">Env: ${escapeHtml(n)}</option>`),
      `<option value="${OTHER_ENV}">Env: other</option>`,
    ].join("");
    envSel.value = kt.envFilter;
  }

  const orgSel = /** @type {HTMLSelectElement | null} */ ($("kt-org"));
  if (orgSel) {
    /** @type {Array<{ value: string, label: string }>} */
    const items = opts.orgs.map((/** @type {any} */ o) => ({ value: String(o.orgId), label: o.name }));
    for (const org of f.orgs) {
      if (!items.some((o) => o.value === org)) items.push({ value: org, label: org });
    }
    const allIds = items.map((o) => o.value);
    const isAll = items.length > 1 && f.orgs.length === items.length && allIds.every((id) => f.orgs.includes(id));
    const options = [
      ...(items.length === 0 ? [{ value: "", label: "Default org" }] : []),
      ...items,
      ...(items.length > 1 ? [{ value: ALL_ORGS, label: "All orgs" }] : []),
    ];
    orgSel.innerHTML = options
      .map((o) => `<option value="${escapeHtml(o.value)}">Org: ${escapeHtml(o.label)}</option>`)
      .join("");
    orgSel.value = isAll ? ALL_ORGS : f.orgs[0] || options[0]?.value || "";
    orgSel.title =
      items.length === 0 && Array.isArray(opts.errors) && opts.errors.length > 0
        ? `Could not list Grafana orgs: ${opts.errors.join(" | ")}`
        : "Grafana org to read";
  }

  const rangeSel = /** @type {HTMLSelectElement | null} */ ($("kt-range"));
  if (rangeSel) {
    rangeSel.innerHTML = opts.rangeHours
      .map((/** @type {number} */ h) => `<option value="${h}">Range: ${h}h</option>`)
      .join("");
    rangeSel.value = String(f.rangeHours);
  }

  const source = $("kt-source");
  if (source) {
    const n = f.namespaces.length;
    source.textContent = `Source: Grafana Thanos kube-state-metrics PromQL · ${
      n === 0 ? "all namespaces" : `${n} namespace${n === 1 ? "" : "s"} from Edit Scope`
    } · read on Refresh`;
  }
}

function renderPills() {
  const el = $("kt-pills");
  if (!el || !kt.options || !kt.filters) return;
  const rows = (kt.snapshot?.rows || []).filter(rowInEnvironment);
  /** @type {Record<string, number>} */
  const counts = {};
  for (const row of rows) counts[row.kind] = (counts[row.kind] || 0) + Number(row.count || 0);
  const total = rows.filter((r) => !r.context).reduce((acc, r) => acc + Number(r.count || 0), 0);
  const pill = (/** @type {string} */ value, /** @type {string} */ label, /** @type {string} */ title, /** @type {number | null} */ n) =>
    `<button type="button" class="btn btn-secondary btn-sm obs-pill${kt.kindFilter === value ? " is-active" : ""}" data-kt-kind="${escapeHtml(
      value
    )}" title="${escapeHtml(title)}">${escapeHtml(label)}${n === null ? "" : `<span class="num">${n}</span>`}</button>`;
  const fetched = new Set(kt.filters.kinds);
  el.innerHTML = [
    pill(ALL, "All", "Every kind read", kt.snapshot ? total : null),
    ...problemKinds().map((k) => pill(k, KIND_PILLS[k]?.label || k, KIND_PILLS[k]?.title || k, kt.snapshot ? counts[k] || 0 : null)),
    // Context kinds are read on demand: their pill toggles reading them, and their rows show under All.
    ...CONTEXT_KINDS.map(
      (k) =>
        `<button type="button" class="btn btn-secondary btn-sm obs-pill kt-context-pill${fetched.has(k) ? " is-active" : ""}" data-kt-context="${k}" aria-pressed="${fetched.has(
          k
        )}" title="${escapeHtml(`${fetched.has(k) ? "Stop reading" : "Also read"} ${KIND_PILLS[k].title.toLowerCase()}`)}">${
          fetched.has(k) ? "✓" : "+"
        } ${escapeHtml(KIND_PILLS[k].label)}${
          fetched.has(k) && kt.snapshot ? `<span class="num">${counts[k] || 0}</span>` : ""
        }</button>`
    ),
  ].join("");
}

/** @param {any} row */
function podsCellHtml(row) {
  const count = Number(row.podCount || 0);
  if (count === 0) return '<span class="helper-text">-</span>';
  const label = row.kind === "deploy" ? "ReplicaSet" : "pod";
  const summary = `${count} ${label}${count === 1 ? "" : "s"}`;
  const items = (row.pods || [])
    .map((/** @type {any} */ p) => {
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
function kindBadgeHtml(row) {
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
  if (!kt.snapshot) {
    tbody.innerHTML = `<tr><td colspan="7" class="helper-text">${
      kt.loading ? "Reading Grafana..." : "Nothing read for these filters yet. Click Refresh."
    }</td></tr>`;
    return;
  }
  const rows = (kt.snapshot.rows || []).filter(rowVisible);
  const showEnv = environmentNames().length > 0;
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="helper-text">No Kubernetes events match the current filter.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((row, i) => {
      const links = [
        row.exploreUrl
          ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(row.exploreUrl)}" target="_blank" rel="noopener noreferrer">Explore</a>`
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
        <td>${kindBadgeHtml(row)}</td>
        <td class="mono">${escapeHtml(row.namespace)}${
          showEnv ? ` <span class="badge badge-neutral">${escapeHtml(row.environment || OTHER_ENV)}</span>` : ""
        }</td>
        <td class="mono"><strong>${escapeHtml(row.workload)}</strong></td>
        <td>${podsCellHtml(row)}</td>
        <td>${escapeHtml(row.details)}</td>
        <td class="obs-right"><div class="obs-actions">${links}</div></td>
      </tr>`;
    })
    .join("");
}

function renderSummary() {
  const summary = $("kt-summary");
  if (!summary) return;
  const snap = kt.snapshot;
  if (!snap) {
    summary.textContent = "";
    return;
  }
  const rows = (snap.rows || []).filter(rowVisible);
  const events = rows.filter((r) => !r.context).reduce((acc, r) => acc + Number(r.count || 0), 0);
  summary.textContent = `${events} event${events === 1 ? "" : "s"} in ${rows.length} row${rows.length === 1 ? "" : "s"}, newest first · last ${
    snap.range?.hours
  }h (${formatStamp(snap.range?.fromIso)} to ${formatStamp(snap.range?.toIso)})`;
}

function renderAll() {
  renderSelects();
  renderAge();
  renderPills();
  renderTable();
  renderSummary();
  const refreshBtn = /** @type {HTMLButtonElement | null} */ ($("btn-kt-refresh"));
  if (refreshBtn) {
    refreshBtn.disabled = kt.loading;
    refreshBtn.textContent = kt.loading ? "Reading..." : "Refresh";
  }
}

function renderRows() {
  renderPills();
  renderTable();
  renderSummary();
}

/** @param {any} res */
function applyResponse(res) {
  kt.snapshot = res?.snapshot || null;
  if (res?.filters) kt.filters = { ...res.filters, namespaces: kt.filters.namespaces };
  const errors = Array.isArray(kt.snapshot?.errors) ? kt.snapshot.errors : [];
  const warnings = Array.isArray(kt.snapshot?.warnings) ? kt.snapshot.warnings : [];
  if (res?.throttled) {
    const secs = Math.ceil(Number(res.nextRefreshInMs || 0) / 1000);
    showBanner("info", `Showing the copy read ${formatAge(Date.now() - Date.parse(kt.snapshot?.fetchedAt || ""))}. Refresh works once a minute; try again in ${secs}s.`);
  } else if (errors.length > 0) {
    showBanner("info", `Some signals could not be read, so rows may be missing: ${errors.slice(0, 3).join(" | ")}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ""}`);
  } else if (warnings.length > 0) {
    showBanner("info", `Thanos returned partial data, so some rows may be missing: ${warnings.slice(0, 2).join(" | ")}`);
  } else {
    showBanner("info", "");
  }
}

/**
 * @param {boolean} refresh
 * @param {{ readIfMissing?: boolean }} [opts] read Grafana when nothing is saved for these filters
 */
async function loadTimeline(refresh, opts = {}) {
  if (!kt.filters || kt.loading) return;
  kt.loading = true;
  renderAll();
  try {
    let res = await apiJson("/api/observability/kube-timeline", {
      method: "POST",
      body: JSON.stringify({ filters: kt.filters, refresh }),
    });
    if (!refresh && opts.readIfMissing && !res?.snapshot) {
      res = await apiJson("/api/observability/kube-timeline", {
        method: "POST",
        body: JSON.stringify({ filters: kt.filters, refresh: true }),
      });
    }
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
  kt.filters = buildFilters(readSaved(FILTERS_STORAGE_KEY));
  const savedEnv = readSaved(ENV_STORAGE_KEY);
  kt.envFilter = typeof savedEnv === "string" ? savedEnv : ALL;
  await loadTimeline(false);
  if (kt.ageTimer === null) kt.ageTimer = window.setInterval(renderAge, 30_000);
}

/** Fetch filters changed: show the saved copy for them, or read Grafana once if there is none. */
function onFiltersChanged() {
  save(FILTERS_STORAGE_KEY, { orgs: kt.filters.orgs, rangeHours: kt.filters.rangeHours, kinds: kt.filters.kinds });
  loadTimeline(false, { readIfMissing: true });
}

function buildReport() {
  const snap = kt.snapshot;
  if (!snap) return "";
  const rows = (snap.rows || []).filter(rowVisible);
  const events = rows.filter((r) => !r.context).reduce((acc, r) => acc + Number(r.count || 0), 0);
  const lines = [
    `Kube Event Timeline · last ${snap.range?.hours}h · read ${formatStamp(snap.fetchedAt)}`,
    `${events} event(s) in ${rows.length} row(s)`,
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

  // Saved scope changes: environment rules re-tag the saved rows on the server, and the
  // namespaces to read follow the scope.
  window.addEventListener("xtack:obs-scope-changed", (ev) => {
    const scope = /** @type {CustomEvent} */ (ev).detail?.scope;
    if (!kt.options || !kt.filters || !scope) return;
    if (Array.isArray(scope.environments)) {
      kt.options = { ...kt.options, environments: scope.environments.map((/** @type {any} */ r) => r.name) };
    }
    if (Array.isArray(scope.namespaces)) {
      const namespaces = [...scope.namespaces].sort((a, b) => a.localeCompare(b));
      kt.options = { ...kt.options, defaults: { ...kt.options.defaults, namespaces } };
      kt.filters = { ...kt.filters, namespaces };
    }
    loadTimeline(false);
  });

  $("kt-env")?.addEventListener("change", (ev) => {
    kt.envFilter = /** @type {HTMLSelectElement} */ (ev.target).value || ALL;
    save(ENV_STORAGE_KEY, kt.envFilter);
    renderRows();
  });

  $("kt-org")?.addEventListener("change", (ev) => {
    if (!kt.filters) return;
    const value = /** @type {HTMLSelectElement} */ (ev.target).value;
    const all = (kt.options?.orgs || []).map((/** @type {any} */ o) => String(o.orgId));
    kt.filters = { ...kt.filters, orgs: value === ALL_ORGS ? all : value ? [value] : [] };
    onFiltersChanged();
  });

  $("kt-range")?.addEventListener("change", (ev) => {
    if (!kt.filters) return;
    kt.filters = { ...kt.filters, rangeHours: Number(/** @type {HTMLSelectElement} */ (ev.target).value) };
    onFiltersChanged();
  });

  $("kt-pills")?.addEventListener("click", (ev) => {
    const btn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (ev.target)?.closest?.("button"));
    if (!btn || !kt.filters) return;
    const context = btn.dataset.ktContext;
    if (context) {
      const kinds = new Set(kt.filters.kinds);
      if (kinds.has(context)) {
        kinds.delete(context);
        if (kt.kindFilter === context) kt.kindFilter = ALL;
      } else {
        kinds.add(context);
      }
      kt.filters = { ...kt.filters, kinds: (kt.options?.kinds || []).filter((/** @type {string} */ k) => kinds.has(k)) };
      onFiltersChanged();
      return;
    }
    kt.kindFilter = btn.dataset.ktKind || ALL;
    renderRows();
  });

  $("kt-search")?.addEventListener("input", (ev) => {
    kt.search = /** @type {HTMLInputElement} */ (ev.target).value;
    renderTable();
    renderSummary();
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
    const rows = (kt.snapshot?.rows || []).filter(rowVisible);
    const row = rows[Number(btn.dataset.ktInvestigate)];
    if (!row) return;
    prefillInvestigateForm({
      service: row.workload,
      org: row.org || "",
      symptom: `${row.label}${row.count > 1 ? ` x${row.count}` : ""} in ${row.namespace}/${row.workload}: ${row.details}`,
    });
  });
}
