// @ts-check
// Pub/Sub tab: per-project inventory of topics and subscriptions with backlog, from a saved snapshot.
import { $, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { formatAge, renderAgeBadge } from "./snapshot-age.js";

const FILTERS_STORAGE_KEY = "xtack-pubsub-inventory-filters";
const CONSOLE_BASE = "https://console.cloud.google.com/cloudpubsub";
const DELIVERY_LABELS = { pull: "Pull", push: "Push", bigquery: "BigQuery", cloudStorage: "Cloud Storage" };
const PART_LABELS = { config: "The topics and subscriptions", counts: "The message counts" };

const ps = {
  loaded: false,
  loading: false,
  /** @type {any} */
  data: null,
  search: "",
  onlyHigh: false,
  hideEmpty: false,
  /** @type {"name" | "subs" | "undelivered" | "age"} */
  sortKey: "undelivered",
  /** @type {Set<string>} */
  closedProjects: new Set(),
  /** @type {Set<string>} */
  collapsedTopics: new Set(),
  errorsHidden: false,
  /** @type {number | null} */
  ageTimer: null,
};

function thresholds() {
  return { high: Number(ps.data?.thresholds?.high || 1000), veryHigh: Number(ps.data?.thresholds?.veryHigh || 10000) };
}

/** @param {string} kind @param {string} message */
function showBanner(kind, message) {
  const box = $("ps-banner");
  if (!box) return;
  if (!message) {
    box.hidden = true;
    return;
  }
  setResultBox(box, kind, message);
}

/** "10 s", "10 min", "3 h", "7 d". @param {number | null | undefined} sec */
function formatSeconds(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "-";
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

function loadSavedFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTERS_STORAGE_KEY) || "null");
    if (saved && typeof saved === "object") {
      ps.onlyHigh = saved.onlyHigh === true;
      ps.hideEmpty = saved.hideEmpty === true;
      if (["name", "subs", "undelivered", "age"].includes(saved.sortKey)) ps.sortKey = saved.sortKey;
    }
  } catch {
    // Ignore unreadable saved filters.
  }
}

function saveFilters() {
  try {
    localStorage.setItem(
      FILTERS_STORAGE_KEY,
      JSON.stringify({ onlyHigh: ps.onlyHigh, hideEmpty: ps.hideEmpty, sortKey: ps.sortKey })
    );
  } catch {
    // Storage full or disabled: filters just reset on reload.
  }
}

/**
 * Group one project's subscriptions under their topics and attach backlog counts.
 * Subscriptions of a topic in another project, or of a deleted topic, get their own group.
 * @param {any} project
 */
function buildTopics(project) {
  const projectId = project.projectId;
  const undelivered = project.counts?.undelivered || {};
  const ages = project.counts?.oldestUnackedSec || {};
  const hasCounts = Boolean(project.countsReadAt);
  /** @type {Map<string, any>} */
  const topics = new Map();
  for (const t of project.topics || []) {
    topics.set(`projects/${projectId}/topics/${t.name}`, {
      key: `projects/${projectId}/topics/${t.name}`,
      name: t.name,
      topicProject: projectId,
      storageRegions: t.storageRegions || [],
      external: false,
      deleted: false,
      subs: [],
    });
  }
  for (const s of project.subscriptions || []) {
    const key = s.topic || "_deleted-topic_";
    if (!topics.has(key)) {
      const deleted = !s.topicName;
      topics.set(key, {
        key,
        name: deleted ? "(deleted topic)" : s.topicName,
        topicProject: s.topicProject || null,
        storageRegions: null,
        external: !deleted && s.topicProject !== projectId,
        deleted,
        subs: [],
      });
    }
    const count = hasCounts && Object.prototype.hasOwnProperty.call(undelivered, s.name) ? Number(undelivered[s.name]) : null;
    const age = hasCounts && Object.prototype.hasOwnProperty.call(ages, s.name) ? Number(ages[s.name]) : null;
    topics.get(key).subs.push({ ...s, undelivered: count, oldestUnackedSec: age });
  }
  return Array.from(topics.values());
}

/** @param {any[]} subs */
function sumUndelivered(subs) {
  const known = subs.filter((s) => s.undelivered !== null);
  return known.length === 0 ? null : known.reduce((acc, s) => acc + s.undelivered, 0);
}

/** @param {any[]} subs */
function maxAge(subs) {
  const known = subs.map((s) => s.oldestUnackedSec).filter((v) => v !== null);
  return known.length === 0 ? null : Math.max(...known);
}

/** @param {any} project */
function filterProject(project) {
  const q = ps.search.trim().toLowerCase();
  const { high } = thresholds();
  const shown = [];
  for (const topic of buildTopics(project)) {
    if (ps.hideEmpty && topic.subs.length === 0) continue;
    const topicMatches = !q || topic.name.toLowerCase().includes(q);
    const subs = topic.subs.filter(
      (s) =>
        (topicMatches || s.name.toLowerCase().includes(q)) &&
        (!ps.onlyHigh || (s.undelivered !== null && s.undelivered >= high))
    );
    if (ps.onlyHigh && subs.length === 0) continue;
    if (q && !topicMatches && subs.length === 0) continue;
    shown.push({ ...topic, shownSubs: subs, undelivered: sumUndelivered(subs), oldestUnackedSec: maxAge(subs) });
  }
  /** @param {any} a @param {any} b */
  const byKey = (a, b) => {
    if (ps.sortKey === "name") return a.name.localeCompare(b.name);
    if (ps.sortKey === "subs") return b.shownSubs.length - a.shownSubs.length || a.name.localeCompare(b.name);
    const field = ps.sortKey === "age" ? "oldestUnackedSec" : "undelivered";
    return (b[field] ?? -1) - (a[field] ?? -1) || a.name.localeCompare(b.name);
  };
  shown.sort(byKey);
  for (const t of shown) t.shownSubs.sort(byKey);
  return shown;
}

/** @param {number | null} value @param {number} max */
function backlogCellHtml(value, max) {
  if (value === null) return '<span class="helper-text" title="No sample in the last 15 minutes">-</span>';
  const { high, veryHigh } = thresholds();
  const level = value >= veryHigh ? "very-high" : value >= high ? "high" : "low";
  const pct = max > 0 ? Math.max(4, Math.round((Math.log10(value + 1) / Math.log10(max + 1)) * 100)) : 0;
  const badge =
    level === "very-high"
      ? '<span class="badge badge-err">very high</span>'
      : level === "high"
      ? '<span class="badge badge-warn">high</span>'
      : "";
  return `<div class="ps-backlog"><span class="ps-bar"><span class="ps-bar-fill ps-${level}" style="width:${
    value > 0 ? pct : 0
  }%"></span></span><span class="num">${value.toLocaleString()}</span>${badge}</div>`;
}

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** @param {boolean} on */
const onOff = (on) => (on ? '<span class="badge badge-ok">On</span>' : '<span class="helper-text">Off</span>');

/** @param {any} project @param {any} topic @param {number} max */
function topicRowsHtml(project, topic, max) {
  const collapseKey = `${project.projectId}|${topic.key}`;
  const collapsed = ps.collapsedTopics.has(collapseKey);
  const topicLink =
    topic.deleted || !topic.topicProject
      ? `<strong>${escapeHtml(topic.name)}</strong>`
      : `<a href="${CONSOLE_BASE}/topic/detail/${encodeURIComponent(topic.name)}?project=${encodeURIComponent(
          topic.topicProject
        )}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(topic.name)}</strong></a>`;
  const notes = [
    topic.external ? `<span class="badge badge-neutral" title="The topic lives in another project">in ${escapeHtml(topic.topicProject)}</span>` : "",
    topic.deleted ? '<span class="badge badge-warn">deleted</span>' : "",
  ].join("");
  const stored = topic.storageRegions === null ? "-" : topic.storageRegions.length ? topic.storageRegions.join(", ") : "Any region";
  const toggle = topic.shownSubs.length
    ? `<button type="button" class="ps-toggle" data-ps-topic="${escapeHtml(collapseKey)}" aria-expanded="${!collapsed}" title="${
        collapsed ? "Show" : "Hide"
      } subscriptions">${collapsed ? "▸" : "▾"}</button>`
    : '<span class="ps-toggle-spacer"></span>';
  const copy = topic.deleted
    ? ""
    : `<button type="button" class="ps-copy" data-ps-copy="${escapeHtml(topic.name)}" title="Copy topic name">Copy</button>`;
  const rows = [
    `<tr class="ps-topic-row">
      <td class="mono">${toggle}${topicLink} ${copy} ${notes}</td>
      <td class="obs-right num">${topic.shownSubs.length}</td>
      <td>${escapeHtml(stored)}</td>
      <td>${backlogCellHtml(topic.undelivered, max)}</td>
      <td class="num">${formatSeconds(topic.oldestUnackedSec)}</td>
      <td colspan="6"></td>
    </tr>`,
  ];
  if (collapsed) return rows.join("");
  for (const s of topic.shownSubs) {
    const badges = [
      `<span class="badge badge-neutral">${escapeHtml(DELIVERY_LABELS[s.delivery] || s.delivery || "Pull")}</span>`,
      s.deadLetterTopic
        ? `<span class="badge badge-neutral" title="Dead-letter topic ${escapeHtml(s.deadLetterTopic)}${
            s.maxDeliveryAttempts ? ` after ${s.maxDeliveryAttempts} attempts` : ""
          }">DLQ</span>`
        : "",
      s.hasFilter ? '<span class="badge badge-neutral" title="Only messages matching a filter are delivered">Filter</span>' : "",
      s.detached ? '<span class="badge badge-warn">detached</span>' : "",
      s.state && s.state !== "ACTIVE" ? `<span class="badge badge-err">${escapeHtml(s.state)}</span>` : "",
    ].join("");
    const symptom = `Pub/Sub subscription ${s.name} in project ${project.projectId}: ${
      s.undelivered === null ? "unknown" : s.undelivered.toLocaleString()
    } undelivered messages, oldest unacked ${formatSeconds(s.oldestUnackedSec)}`;
    rows.push(`<tr class="ps-sub-row">
      <td class="mono ps-sub-name"><a href="${CONSOLE_BASE}/subscription/detail/${encodeURIComponent(
        s.name
      )}?project=${encodeURIComponent(project.projectId)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
      s.name
    )}</a> ${badges}</td>
      <td></td>
      <td></td>
      <td>${backlogCellHtml(s.undelivered, max)}</td>
      <td class="num">${formatSeconds(s.oldestUnackedSec)}</td>
      <td class="num">${formatSeconds(s.ackDeadlineSeconds)}</td>
      <td class="num">${formatSeconds(s.messageRetentionSeconds)}</td>
      <td>${onOff(Boolean(s.messageOrdering))}</td>
      <td>${onOff(Boolean(s.exactlyOnce))}</td>
      <td>${s.expirationTtlSeconds === null ? "Never" : formatSeconds(s.expirationTtlSeconds)}</td>
      <td class="obs-right"><button type="button" class="btn btn-secondary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
        s.name
      )}" data-symptom="${escapeHtml(symptom)}">Investigate</button></td>
    </tr>`);
  }
  return rows.join("");
}

/** @param {string} key @param {string} label */
function sortHeaderHtml(key, label) {
  const active = ps.sortKey === key;
  return `<button type="button" class="ps-sort${active ? " is-active" : ""}" data-ps-sort="${key}" title="Sort by ${escapeHtml(
    label.toLowerCase()
  )}">${escapeHtml(label)}${active ? (key === "name" ? " ↑" : " ↓") : ""}</button>`;
}

function renderProjects() {
  const container = $("ps-projects");
  if (!container) return;
  const projects = ps.data?.projects || [];
  const { high } = thresholds();
  const totals = { read: 0, topics: 0, subs: 0, undelivered: 0, high: 0 };
  if (projects.length === 0) {
    container.innerHTML =
      '<p class="helper-text">No GCP projects in Scope. Add them with Edit Scope / Discover at the top of Observability.</p>';
  }
  const filtered = projects.map((p) => ({ project: p, topics: p.notReadYet ? [] : filterProject(p) }));
  let max = 0;
  for (const { topics } of filtered) {
    for (const t of topics) for (const s of t.shownSubs) if (s.undelivered !== null) max = Math.max(max, s.undelivered);
  }
  const html = filtered.map(({ project, topics }) => {
    const errors = Array.isArray(project.errors) ? project.errors : [];
    // A project counts as read only when its topics and subscriptions were read at this Refresh.
    if (project.configReadAt && !errors.some((e) => e.part === "config")) totals.read += 1;
    const subs = topics.flatMap((t) => t.shownSubs);
    const undelivered = subs.reduce((acc, s) => acc + (s.undelivered ?? 0), 0);
    const highCount = subs.filter((s) => s.undelivered !== null && s.undelivered >= high).length;
    totals.topics += topics.length;
    totals.subs += subs.length;
    totals.undelivered += undelivered;
    totals.high += highCount;
    const badges = [
      highCount ? `<span class="badge badge-warn">${highCount} high</span>` : "",
      project.notReadYet ? '<span class="badge badge-neutral">not read yet</span>' : "",
      errors.some((e) => e.savedCopyFrom)
        ? '<span class="badge badge-warn" title="Part of this project could not be read; an older copy is shown">saved copy</span>'
        : "",
      errors.some((e) => !e.savedCopyFrom) ? '<span class="badge badge-err">not read</span>' : "",
      project.truncated ? '<span class="badge badge-warn" title="Very large project: the listing was cut off">cut off</span>' : "",
    ].join(" ");
    const summary = `<summary class="ps-project-summary"><strong>${escapeHtml(project.name || project.projectId)}</strong>
      <span class="mono helper-text">${escapeHtml(project.projectId)}</span>
      <span class="helper-text">· ${plural(topics.length, "topic")} · ${plural(subs.length, "subscription")} · ${
        project.countsReadAt ? `${undelivered.toLocaleString()} undelivered` : "message counts unknown"
      }</span>
      ${badges}</summary>`;
    const open = !ps.closedProjects.has(project.projectId);
    let body;
    if (project.notReadYet) {
      body = '<p class="helper-text ps-empty">Not read yet. Click Refresh.</p>';
    } else if (topics.length === 0) {
      body = `<p class="helper-text ps-empty">${
        project.configReadAt ? "No topics match the filters." : "Topics and subscriptions could not be read."
      }</p>`;
    } else {
      body = `<div class="obs-table-wrap"><table class="obs-table ps-table">
        <thead><tr>
          <th>${sortHeaderHtml("name", "Topic / subscription")}</th>
          <th class="obs-right">${sortHeaderHtml("subs", "Subscriptions")}</th>
          <th>Stored in</th>
          <th>${sortHeaderHtml("undelivered", "Undelivered messages")}</th>
          <th>${sortHeaderHtml("age", "Oldest unacked")}</th>
          <th>Ack deadline</th>
          <th>Retention</th>
          <th>Message ordering</th>
          <th>Exactly-once delivery</th>
          <th>Expiration</th>
          <th class="obs-right">Actions</th>
        </tr></thead>
        <tbody>${topics.map((t) => topicRowsHtml(project, t, max)).join("")}</tbody>
      </table></div>`;
    }
    return `<details class="ps-project" data-ps-project="${escapeHtml(project.projectId)}"${open ? " open" : ""}>${summary}${body}</details>`;
  });
  if (projects.length > 0) container.innerHTML = html.join("");

  const set = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  set("ps-kpi-projects", `${totals.read} / ${projects.length}`);
  set("ps-kpi-topics", totals.topics.toLocaleString());
  set("ps-kpi-subs", totals.subs.toLocaleString());
  set("ps-kpi-undelivered", totals.undelivered.toLocaleString());
  set("ps-kpi-high", totals.high.toLocaleString());
}

/** @param {any} p */
const projectLabel = (p) => (p.name && p.name !== p.projectId ? `${p.name} (${p.projectId})` : p.projectId);

function renderErrors() {
  const box = $("ps-errors");
  if (!box) return;
  const items = [];
  // The same failure on several projects (expired credentials, VPN down) is listed once.
  /** @type {Map<string, { e: any, projects: Set<string>, count: number }>} */
  const groups = new Map();
  for (const p of ps.data?.projects || []) {
    for (const e of p.errors || []) {
      const key = `${e.kind}|${e.googleMessage}`;
      const group = groups.get(key) || { e, projects: new Set(), count: 0 };
      group.projects.add(projectLabel(p));
      group.count += 1;
      groups.set(key, group);
    }
  }
  for (const p of ps.data?.projects || []) {
    for (const e of p.errors || []) {
      const group = groups.get(`${e.kind}|${e.googleMessage}`);
      if (!group) continue;
      if (group.projects.size > 1) {
        groups.delete(`${e.kind}|${e.googleMessage}`);
        items.push(`<li><span class="badge badge-neutral">GCP</span> <strong>${group.projects.size} projects</strong> — ${escapeHtml(
          `${group.count} reads failed (${Array.from(group.projects).join(", ")}); each project shows its saved copy if it has one.`
        )} ${escapeHtml(e.action || "")}${
          e.googleMessage ? ` <span class="helper-text">Google's answer: ${escapeHtml(e.googleMessage)}</span>` : ""
        }</li>`);
        continue;
      }
      const what = `${PART_LABELS[e.part] || "Data"} of project ${p.projectId} could not be read`;
      const fallback = e.savedCopyFrom
        ? `, so the copy read ${formatAge(Date.now() - Date.parse(e.savedCopyFrom))} is shown instead.`
        : ", and there is no saved copy to show instead.";
      items.push(`<li><span class="badge badge-neutral">GCP</span> <strong>project ${escapeHtml(projectLabel(p))}</strong> — ${escapeHtml(what + fallback)} ${escapeHtml(e.action || "")}${
        e.googleMessage ? ` <span class="helper-text">Google's answer: ${escapeHtml(e.googleMessage)}</span>` : ""
      }</li>`);
    }
  }
  if (items.length === 0 || ps.errorsHidden) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = `<div class="ps-errors-head"><strong>${items.length} problem(s) reading Google</strong><button type="button" class="btn btn-secondary btn-sm" id="btn-ps-hide-errors">Hide</button></div><ul>${items.join(
    ""
  )}</ul>`;
}

function renderControls() {
  const refreshBtn = /** @type {HTMLButtonElement | null} */ ($("btn-ps-refresh"));
  if (refreshBtn) {
    refreshBtn.disabled = ps.loading;
    refreshBtn.textContent = ps.loading ? "Reading..." : "Refresh";
  }
  const onlyHigh = /** @type {HTMLInputElement | null} */ ($("ps-only-high"));
  if (onlyHigh) onlyHigh.checked = ps.onlyHigh;
  const hideEmpty = /** @type {HTMLInputElement | null} */ ($("ps-hide-empty"));
  if (hideEmpty) hideEmpty.checked = ps.hideEmpty;
  const search = /** @type {HTMLInputElement | null} */ ($("ps-search"));
  if (search && document.activeElement !== search) search.value = ps.search;
}

/** Oldest data actually shown, so a saved copy is not passed off as fresh. */
function oldestDataAt() {
  let oldest = null;
  for (const p of ps.data?.projects || []) {
    for (const at of [p.configReadAt, p.countsReadAt]) {
      if (at && (!oldest || Date.parse(at) < Date.parse(oldest))) oldest = at;
    }
  }
  return oldest;
}

function renderAge() {
  renderAgeBadge(
    $("ps-age"),
    oldestDataAt(),
    Number(ps.data?.staleAfterMs || 15 * 60_000),
    "Nothing saved yet. Click Refresh."
  );
}

function renderAll() {
  renderAge();
  renderControls();
  renderErrors();
  renderProjects();
}

/** @param {any} data */
function applyData(data) {
  ps.data = data;
  ps.errorsHidden = false;
  if (data?.throttled) {
    const secs = Math.ceil(Number(data.nextRefreshInMs || 0) / 1000);
    showBanner("info", `Refresh is limited to once a minute; try again in ${secs}s. Showing the saved copy.`);
  } else {
    showBanner("info", "");
  }
}

async function refresh() {
  if (ps.loading) return;
  ps.loading = true;
  renderControls();
  try {
    applyData(await apiJson("/api/observability/pubsub-inventory/refresh", { method: "POST", body: "{}" }));
  } catch (err) {
    showBanner("err", err.message);
  } finally {
    ps.loading = false;
    renderAll();
  }
}

async function ensureLoaded() {
  if (ps.loaded) return;
  ps.loaded = true;
  loadSavedFilters();
  try {
    applyData(await apiJson("/api/observability/pubsub-inventory"));
  } catch (err) {
    ps.loaded = false;
    showBanner("err", err.message);
  }
  renderAll();
  if (ps.ageTimer === null) ps.ageTimer = window.setInterval(renderAge, 30_000);
}

export function wirePubsubInventoryEvents() {
  window.addEventListener("xtack:tab-changed", (ev) => {
    const detail = /** @type {CustomEvent} */ (ev).detail || {};
    if (detail.tabId === "tab-obs-pubsub") ensureLoaded();
  });
  if (document.querySelector('#tab-obs-pubsub[aria-selected="true"]')) ensureLoaded();

  $("btn-ps-refresh")?.addEventListener("click", refresh);

  $("ps-search")?.addEventListener("input", (ev) => {
    ps.search = /** @type {HTMLInputElement} */ (ev.target).value;
    renderProjects();
  });
  $("ps-only-high")?.addEventListener("change", (ev) => {
    ps.onlyHigh = /** @type {HTMLInputElement} */ (ev.target).checked;
    saveFilters();
    renderProjects();
  });
  $("ps-hide-empty")?.addEventListener("change", (ev) => {
    ps.hideEmpty = /** @type {HTMLInputElement} */ (ev.target).checked;
    saveFilters();
    renderProjects();
  });
  $("btn-ps-open-all")?.addEventListener("click", () => {
    ps.closedProjects.clear();
    renderProjects();
  });
  $("btn-ps-close-all")?.addEventListener("click", () => {
    for (const p of ps.data?.projects || []) ps.closedProjects.add(p.projectId);
    renderProjects();
  });
  $("btn-ps-reset")?.addEventListener("click", () => {
    ps.search = "";
    ps.onlyHigh = false;
    ps.hideEmpty = false;
    ps.sortKey = "undelivered";
    ps.collapsedTopics.clear();
    saveFilters();
    renderControls();
    renderProjects();
  });

  $("ps-errors")?.addEventListener("click", (ev) => {
    if (/** @type {Element} */ (ev.target)?.closest?.("#btn-ps-hide-errors")) {
      ps.errorsHidden = true;
      renderErrors();
    }
  });

  const container = $("ps-projects");
  // <details> toggle events do not bubble, so listen in the capture phase.
  container?.addEventListener(
    "toggle",
    (ev) => {
      const el = /** @type {HTMLDetailsElement} */ (ev.target);
      const id = el?.dataset?.psProject;
      if (!id) return;
      if (el.open) ps.closedProjects.delete(id);
      else ps.closedProjects.add(id);
    },
    true
  );
  container?.addEventListener("click", async (ev) => {
    const target = /** @type {Element} */ (ev.target);
    const sortBtn = /** @type {HTMLElement | null} */ (target?.closest?.("[data-ps-sort]"));
    if (sortBtn) {
      ps.sortKey = /** @type {any} */ (sortBtn.dataset.psSort);
      saveFilters();
      renderProjects();
      return;
    }
    const toggle = /** @type {HTMLElement | null} */ (target?.closest?.("[data-ps-topic]"));
    if (toggle) {
      const key = toggle.dataset.psTopic || "";
      if (ps.collapsedTopics.has(key)) ps.collapsedTopics.delete(key);
      else ps.collapsedTopics.add(key);
      renderProjects();
      return;
    }
    const copy = /** @type {HTMLElement | null} */ (target?.closest?.("[data-ps-copy]"));
    if (copy) {
      try {
        await navigator.clipboard.writeText(copy.dataset.psCopy || "");
        copy.textContent = "Copied";
        window.setTimeout(() => {
          copy.textContent = "Copy";
        }, 1200);
      } catch (err) {
        showBanner("err", `Copy failed: ${err.message}`);
      }
    }
  });
}
