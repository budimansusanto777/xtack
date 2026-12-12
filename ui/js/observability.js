// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, setResultBox } from "./util.js";
import { CSRF_HEADER, apiJson } from "./api.js";
import {
  HTTP_METRIC_PRESETS,
  buildHttpQueries,
  httpJoinMatcher,
  normalizeHttpMetrics,
  validateHttpMetrics,
} from "./http-metrics.js";
import { getPrimaryProjectDir } from "./projects.js";
import { loadChatSessions, selectChatSession } from "./chat.js";
import {
  buildInvestigatePrompt,
  pickPostDeployPreset,
  prefillInvestigateForm,
} from "./post-deploy.js";

const OBS_LIVE_TABS = new Set([
  "tab-obs-rules",
  "tab-obs-services",
  "tab-obs-kube",
  "tab-obs-pubsub",
  "tab-obs-sqlredis",
  "tab-obs-watchlist",
]);

const OBS_TITLES = {
  "tab-obs-rules": "Rule Triggers",
  "tab-obs-services": "Service Health",
  "tab-obs-kube": "Kube Event Timeline",
  "tab-obs-pubsub": "Pub/Sub",
  "tab-obs-sqlredis": "SQL & Redis",
  "tab-obs-watchlist": "Watchlist Services",
};

const obsState = {
  sweepNumber: 0,
  lastSweepAt: /** @type {string | null} */ (null),
  serviceSweepNumber: 0,
  lastServiceSweepAt: /** @type {string | null} */ (null),
  scope: {
    org: "",
    namespaces: /** @type {string[]} */ ([]),
    gcpProjects: /** @type {string[]} */ ([]),
    serviceHealthServices: /** @type {string[]} */ ([]),
    serviceHealthWindow: "5m",
    serviceHealthAutoSweep: false,
    watchlistOnly: false,
    intervalSec: 300,
    adaptiveOnFiring: false,
    autoTriggerAi: false,
    environments: /** @type {Array<{ name: string, namespacePattern: string }>} */ ([]),
    httpMetrics: /** @type {any} */ (null),
  },
  watchlist: /** @type {any[]} */ ([]),
  rules: /** @type {any[]} */ ([]),
  serviceHealth: /** @type {any[]} */ ([]),
  kubeEvents: /** @type {any[]} */ ([]),
  pubsub: /** @type {any[]} */ ([]),
  sql: /** @type {any[]} */ ([]),
  redis: /** @type {any[]} */ ([]),
  errors: /** @type {string[]} */ ([]),
  /** Queries that failed or came back partial in the last sweeps. */
  gaps: /** @type {Array<{ source: string, status: string, detail: string }>} */ ([]),
  noDataNamespaces: /** @type {string[]} */ ([]),
  discoveredNamespaces: /** @type {string[]} */ ([]),
  discoveredProjects: /** @type {any[]} */ ([]),
  discoveredServices: /** @type {Array<{ name: string, namespace: string }>} */ ([]),
  modalSelectedNs: new Set(),
  modalSelectedProj: new Set(),
  modalSelectedServices: new Set(),
  modalNsFilter: "",
  modalProjFilter: "",
  modalSvcFilter: "",
  paused: false,
  sweeping: false,
  countdownSec: 300,
  serviceSweeping: false,
  serviceCountdownSec: 300,
  activeTabId: "",
  svcSearch: "",
  svcIssuesOnly: false,
  svcSort: "severity",
  selectedSvcKey: "",
  showOkRules: false,
  scopeCollapsed:
    typeof localStorage !== "undefined" &&
    localStorage.getItem("xtack-obs-scope-collapsed") === "1",
  timerId: /** @type {number | null} */ (null),
  autoTriggerTimestamps: /** @type {number[]} */ ([]),
};

function hasActiveScope() {
  return (
    obsState.scope.namespaces.length > 0 ||
    obsState.scope.gcpProjects.length > 0
  );
}

function hasServiceTargets() {
  return (
    (obsState.scope.serviceHealthServices?.length || 0) > 0 ||
    obsState.watchlist.some((w) => w.kind === "k8s")
  );
}

function isWatchedName(name) {
  const target = String(name || "").trim().toLowerCase();
  return Boolean(
    target &&
      obsState.watchlist.some((w) => String(w.name || "").toLowerCase() === target)
  );
}

function passesWatchlistFilter(item) {
  if (!obsState.scope.watchlistOnly) return true;
  const name =
    item.service || item.workload || item.subscription || item.name || "";
  return isWatchedName(name);
}

/** "25m" / "3h 10m" for a positive duration in ms. @param {number} ms */
function shortDuration(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
}

/**
 * When the rule's related deploy happened, relative to the rule firing (or to now while warming).
 * @param {any} r
 */
function deployTiming(r) {
  const deployMs = Date.parse(r.recentDeploy?.createdAt || "");
  if (!Number.isFinite(deployMs)) return "";
  const firingMs = Date.parse(r.firingSince || "");
  if (!Number.isFinite(firingMs)) return `${shortDuration(Date.now() - deployMs)} ago`;
  const diff = firingMs - deployMs;
  return diff >= 0 ? `${shortDuration(diff)} before firing` : `${shortDuration(-diff)} after firing started`;
}

/** Rule symptom for investigations, with the related deploy when there is one. @param {any} r */
function ruleSymptom(r) {
  const base = r.symptom || r.ruleText || "";
  const d = r.recentDeploy;
  if (!d) return base;
  return `${base}. Recent deploy: Deployment ${d.deployment} (ReplicaSet ${d.replicaset}) created ${d.createdAt}, ${deployTiming(r)}.`;
}

/** Chronic, flapping, and recent-deploy tags for a rule row. @param {any} r */
function ruleTagsHtml(r) {
  const tags = [];
  if (r.flapping) {
    const n = Array.isArray(r.fireStarts) ? r.fireStarts.length : 0;
    tags.push(
      `<span class="badge badge-warn" title="${escapeHtml(
        `Started firing ${n} times in 24h. The AI trigger is suppressed until it settles.`
      )}">flapping</span>`
    );
  }
  if (r.chronic) {
    const since = Date.parse(r.firingSince || "");
    tags.push(
      `<span class="badge badge-neutral" title="${escapeHtml(
        Number.isFinite(since) ? `Firing for ${shortDuration(Date.now() - since)} without a break` : "Firing for over a day"
      )}">chronic</span>`
    );
  }
  if (r.recentDeploy) {
    const d = r.recentDeploy;
    tags.push(
      `<span class="badge badge-neutral" title="${escapeHtml(
        `Deployment ${d.deployment} rolled out ReplicaSet ${d.replicaset} at ${new Date(d.createdAt).toLocaleString()}`
      )}">deploy ${escapeHtml(deployTiming(r))}</span>`
    );
  }
  return tags.length > 0 ? `<div class="obs-rule-tags">${tags.join("")}</div>` : "";
}

function ruleStateBadgeClass(ruleState) {
  if (ruleState === "FIRING" || ruleState === "ReplicaFailure" || ruleState === "OOMKilled") {
    return "badge badge-err";
  }
  if (
    ruleState === "INVESTIGATING" ||
    ruleState === "ErrImagePull" ||
    ruleState === "ImagePullBackOff" ||
    ruleState === "CrashLoopBackOff" ||
    ruleState === "Restart" ||
    ruleState === "WARN" ||
    ruleState === "RISING"
  ) {
    return "badge badge-warn";
  }
  if (ruleState === "OK" || ruleState === "DRAINING") {
    return "badge badge-ok";
  }
  return "badge badge-neutral";
}

function watchButtonHtml(name, kind, scope) {
  const watched = isWatchedName(name);
  const label = watched ? "Watching" : "+ Watch";
  const cls = watched ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm";
  return `<button type="button" class="${cls}" data-obs-action="watch" data-watch-name="${escapeHtml(
    name
  )}" data-watch-kind="${escapeHtml(kind)}" data-watch-scope="${escapeHtml(
    scope
  )}">${label}</button>`;
}

const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
const MAX_ENV_RULES = 12;

/** @param {Array<{ name: string, namespacePattern: string }> | undefined} rules */
function formatEnvRules(rules) {
  return (rules || []).map((r) => `${r.name}: ${r.namespacePattern}`).join("\n");
}

/**
 * Parse "name: regex" lines from the Environments editor; the server re-validates.
 * @param {string} text
 */
function parseEnvRules(text) {
  /** @type {Array<{ name: string, namespacePattern: string }>} */
  const rules = [];
  /** @type {string[]} */
  const errors = [];
  const seen = new Set();
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const sep = line.indexOf(":");
    const name = sep > 0 ? line.slice(0, sep).trim() : "";
    const namespacePattern = sep > 0 ? line.slice(sep + 1).trim() : "";
    const where = `Line ${i + 1}`;
    if (!ENV_NAME_RE.test(name)) {
      errors.push(`${where}: write it as "name: regex"; the name uses letters, digits, ".", "_" or "-" (max 32).`);
      return;
    }
    if (name.toLowerCase() === "other" || seen.has(name.toLowerCase())) {
      errors.push(`${where}: "${name}" is reserved or already used.`);
      return;
    }
    if (!namespacePattern || namespacePattern.length > 200) {
      errors.push(`${where}: the namespace regex is empty or longer than 200 characters.`);
      return;
    }
    try {
      new RegExp(namespacePattern, "i");
    } catch (err) {
      errors.push(`${where}: invalid regex (${err.message}).`);
      return;
    }
    seen.add(name.toLowerCase());
    rules.push({ name, namespacePattern });
  });
  if (rules.length > MAX_ENV_RULES) errors.push(`At most ${MAX_ENV_RULES} environments.`);
  return { rules, errors };
}

const HTTP_FIELDS = [
  "requestsMetric",
  "statusLabel",
  "latencyBucketMetric",
  "latencyUnit",
  "serviceLabel",
  "joinBy",
  "joinLabel",
  "extraMatchers",
];

/** @param {any} mapping */
function fillHttpFields(mapping) {
  for (const field of HTTP_FIELDS) {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | null} */ ($(`obs-http-${field}`));
    if (el) el.value = String(mapping?.[field] ?? "");
  }
  syncHttpJoinLabel();
}

function readHttpFields() {
  /** @type {Record<string, string>} */
  const out = {};
  for (const field of HTTP_FIELDS) {
    const el = /** @type {HTMLInputElement | HTMLSelectElement | null} */ ($(`obs-http-${field}`));
    out[field] = (el?.value || "").trim();
  }
  if (out.joinBy === "none") out.joinLabel = "";
  return out;
}

function syncHttpJoinLabel() {
  const joinBy = /** @type {HTMLSelectElement | null} */ ($("obs-http-joinBy"));
  const joinLabel = /** @type {HTMLInputElement | null} */ ($("obs-http-joinLabel"));
  if (joinLabel) joinLabel.disabled = joinBy?.value === "none";
}

function showObsBanner(kind, message) {
  const box = $("obs-banner");
  if (!box) return;
  if (!message) {
    box.hidden = true;
    syncScopeToggleUi();
    return;
  }
  setResultBox(box, kind, message);
  syncScopeToggleUi();
}

function syncScopeToggleUi() {
  const bodyEl = $("obs-header-body");
  const btn = $("btn-obs-toggle-scope");
  const pill = $("obs-scope-summary-pill");
  const collapsed = obsState.scopeCollapsed;
  if (bodyEl) bodyEl.hidden = collapsed;
  const scopeCount =
    obsState.scope.namespaces.length +
    obsState.scope.gcpProjects.length +
    (obsState.scope.serviceHealthServices?.length || 0) +
    (obsState.scope.org ? 1 : 0);
  const hasNotice = Boolean($("obs-banner") && !$("obs-banner")?.hidden);
  if (btn) {
    btn.setAttribute("aria-expanded", String(!collapsed));
    const label = collapsed ? "Show Scope and notices" : "Hide Scope and notices";
    btn.setAttribute("aria-label", label);
    btn.title = label;
  }
  if (pill) {
    pill.hidden = !collapsed;
    pill.textContent = `Scope (${scopeCount})`;
    pill.classList.toggle("has-notice", hasNotice);
    pill.title = hasNotice
      ? "Show Scope and active notices"
      : "Show Scope filters";
  }
}

function toggleScopeCollapsed() {
  obsState.scopeCollapsed = !obsState.scopeCollapsed;
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(
      "xtack-obs-scope-collapsed",
      obsState.scopeCollapsed ? "1" : "0"
    );
  }
  syncScopeToggleUi();
}

function currentIntervalSec() {
  const baseSec = obsState.scope.intervalSec || 300;
  if (!obsState.scope.adaptiveOnFiring) return baseSec;
  const anyFiring = obsState.rules
    .filter(passesWatchlistFilter)
    .some((r) => r.state === "FIRING" || r.state === "INVESTIGATING");
  if (anyFiring) return Math.min(60, baseSec);
  return baseSec;
}

function isServiceHealthTabActive() {
  return obsState.activeTabId === "tab-obs-services";
}

function syncChromeVisibility(tabId) {
  obsState.activeTabId = tabId || "";
  const chrome = $("obs-shared-chrome");
  if (!chrome) return;
  const visible = OBS_LIVE_TABS.has(tabId);
  chrome.hidden = !visible;
  if (visible && $("obs-page-title")) {
    $("obs-page-title").textContent = OBS_TITLES[tabId] || "Observability";
  }
  if (visible) {
    renderScopeAndHeader();
    renderKpisAndBadges();
  }
}

function formatCountdown(sec) {
  const clamped = Math.max(0, Math.trunc(sec));
  const mm = String(Math.floor(clamped / 60)).padStart(2, "0");
  const ss = String(clamped % 60).padStart(2, "0");
  return `Next in ${mm}:${ss}`;
}

function renderScopeAndHeader() {
  const svcTab = isServiceHealthTabActive();
  const counterEl = $("obs-sweep-counter");
  const countdownEl = $("obs-sweep-countdown");
  const pauseBtn = $("btn-obs-pause");
  const sweepBtn = /** @type {HTMLButtonElement | null} */ ($("btn-obs-sweep-now"));

  if (svcTab) {
    const autoOn = obsState.scope.serviceHealthAutoSweep === true;
    if (counterEl) counterEl.textContent = `Svc #${obsState.serviceSweepNumber}`;
    if (countdownEl) {
      countdownEl.textContent = !hasServiceTargets()
        ? "No services"
        : obsState.serviceSweeping
        ? "Sweeping..."
        : !autoOn
        ? "Paused"
        : formatCountdown(obsState.serviceCountdownSec);
    }
    if (pauseBtn) pauseBtn.textContent = autoOn ? "Pause Auto" : "Resume Auto";
    if (sweepBtn) {
      sweepBtn.textContent = "Sweep Services";
      sweepBtn.disabled = obsState.serviceSweeping || !hasServiceTargets();
    }
  } else {
    if (counterEl) counterEl.textContent = `Core #${obsState.sweepNumber}`;
    if (countdownEl) {
      countdownEl.textContent = !hasActiveScope()
        ? "No scope"
        : obsState.paused
        ? "Paused"
        : obsState.sweeping
        ? "Sweeping..."
        : formatCountdown(obsState.countdownSec);
    }
    if (pauseBtn) pauseBtn.textContent = obsState.paused ? "Resume" : "Pause";
    if (sweepBtn) {
      sweepBtn.textContent = "Sweep Now";
      sweepBtn.disabled = obsState.sweeping;
    }
  }

  const autoAiEl = /** @type {HTMLInputElement | null} */ ($("obs-toggle-auto-ai"));
  if (autoAiEl) autoAiEl.checked = obsState.scope.autoTriggerAi === true;

  const watchOnlyEl = /** @type {HTMLInputElement | null} */ ($("obs-toggle-watchlist-only"));
  if (watchOnlyEl) watchOnlyEl.checked = obsState.scope.watchlistOnly === true;

  const watchOnlyLabel = $("obs-watchlist-only-label");
  if (watchOnlyLabel) {
    watchOnlyLabel.textContent = `Watchlist Services Only (${obsState.watchlist.length})`;
  }

  const chipsEl = $("obs-scope-chips");
  if (chipsEl) {
    const chips = [];
    if (obsState.scope.org) {
      chips.push(`<span class="service-pill mono">org:${escapeHtml(obsState.scope.org)}</span>`);
    }
    for (const ns of obsState.scope.namespaces) {
      chips.push(`<span class="service-pill mono">ns:${escapeHtml(ns)}</span>`);
    }
    for (const proj of obsState.scope.gcpProjects) {
      chips.push(`<span class="service-pill mono">gcp:${escapeHtml(proj)}</span>`);
    }
    for (const svc of obsState.scope.serviceHealthServices || []) {
      chips.push(`<span class="service-pill mono">svc:${escapeHtml(svc)}</span>`);
    }
    chipsEl.innerHTML =
      chips.join("") ||
      '<span class="helper-text">No namespaces or GCP projects selected. Click Edit Scope / Discover.</span>';
  }
  syncScopeToggleUi();
}

function renderKpisAndBadges() {
  const rules = obsState.rules.filter(passesWatchlistFilter);
  const firingCount = rules.filter((r) => r.state === "FIRING").length;
  const invCount = rules.filter((r) => r.state === "INVESTIGATING").length;
  const mutedCount = rules.filter((r) => r.state === "MUTED").length;

  if ($("obs-kpi-rules-val")) $("obs-kpi-rules-val").textContent = `${firingCount} firing`;
  if ($("obs-kpi-rules-sub")) {
    const chronicCount = rules.filter((r) => r.state === "FIRING" && r.chronic).length;
    const flappingCount = rules.filter((r) => r.state === "FIRING" && r.flapping).length;
    $("obs-kpi-rules-sub").textContent = [
      `${invCount} investigating`,
      `${mutedCount} muted`,
      ...(chronicCount > 0 ? [`${chronicCount} chronic`] : []),
      ...(flappingCount > 0 ? [`${flappingCount} flapping`] : []),
    ].join(" · ");
  }

  const modeEl = $("obs-sweep-mode");
  if (modeEl) {
    if (isServiceHealthTabActive()) {
      if (!hasServiceTargets()) {
        modeEl.className = "badge badge-neutral";
        modeEl.textContent = "Pick Services";
      } else if (obsState.scope.serviceHealthAutoSweep === true) {
        modeEl.className = "badge badge-ok";
        modeEl.textContent = `${Math.round(currentIntervalSec() / 60)}m auto`;
      } else {
        modeEl.className = "badge badge-neutral";
        modeEl.textContent = "On-Demand";
      }
    } else if (obsState.paused) {
      modeEl.className = "badge badge-neutral";
      modeEl.textContent = "Paused";
    } else if (firingCount + invCount > 0) {
      modeEl.className = "badge badge-warn";
      modeEl.textContent = obsState.scope.adaptiveOnFiring
        ? "1m adaptive (firing)"
        : `${Math.round(currentIntervalSec() / 60)}m sweep · ${firingCount + invCount} firing`;
    } else if (hasActiveScope()) {
      modeEl.className = "badge badge-ok";
      modeEl.textContent = `${Math.round(currentIntervalSec() / 60)}m sweep`;
    } else {
      modeEl.className = "badge badge-neutral";
      modeEl.textContent = "Setup Scope";
    }
  }

  const kube = obsState.kubeEvents.filter(passesWatchlistFilter);
  if ($("obs-kpi-kube-val")) $("obs-kpi-kube-val").textContent = `${kube.length} issues`;
  if ($("obs-kpi-kube-sub")) {
    $("obs-kpi-kube-sub").textContent = `${obsState.scope.namespaces.length} scoped namespace(s)`;
  }

  const pubsub = obsState.pubsub.filter(passesWatchlistFilter);
  const totalUndelivered = pubsub.reduce((acc, s) => acc + Number(s.undelivered || 0), 0);
  const risingCount = pubsub.filter((s) => s.status === "RISING").length;
  if ($("obs-kpi-pubsub-val")) {
    $("obs-kpi-pubsub-val").textContent = totalUndelivered.toLocaleString();
  }
  if ($("obs-kpi-pubsub-sub")) {
    $("obs-kpi-pubsub-sub").textContent = `${risingCount} rising subscription(s)`;
  }

  const sql = obsState.sql.filter(passesWatchlistFilter);
  const redis = obsState.redis.filter(passesWatchlistFilter);
  const warnCount =
    sql.filter((s) => s.warn).length + redis.filter((r) => r.warn).length;
  if ($("obs-kpi-sqlredis-val")) {
    $("obs-kpi-sqlredis-val").textContent = `${warnCount} warnings`;
  }
  if ($("obs-kpi-sqlredis-sub")) {
    $("obs-kpi-sqlredis-sub").textContent = `${sql.length} SQL · ${redis.length} Redis`;
  }

  if ($("nav-obs-rules-badge")) {
    $("nav-obs-rules-badge").textContent = String(firingCount + invCount);
  }
  const svcRows = obsState.serviceHealth;
  const svcDegraded = svcRows.filter((s) => s.severity === "CRITICAL" || s.severity === "WARN").length;
  const svcTargetsCount = (obsState.scope.serviceHealthServices || []).length;
  if ($("obs-kpi-services-val")) {
    $("obs-kpi-services-val").textContent = `${svcDegraded} degraded`;
  }
  if ($("obs-kpi-services-sub")) {
    const svcModeLabel = obsState.scope.serviceHealthAutoSweep === true ? "Auto" : "Paused";
    const svcNoData = svcRows.filter((s) => s.severity === "NO_DATA").length;
    $("obs-kpi-services-sub").textContent = `${svcTargetsCount} picked · ${svcRows.length} row(s)${
      svcNoData > 0 ? ` · ${svcNoData} no data` : ""
    } · ${svcModeLabel}`;
  }
  if ($("nav-obs-services-badge")) {
    $("nav-obs-services-badge").textContent = String(svcDegraded);
  }
  if ($("nav-obs-kube-badge")) {
    $("nav-obs-kube-badge").textContent = String(kube.length);
  }
  if ($("nav-obs-pubsub-badge")) {
    $("nav-obs-pubsub-badge").textContent = String(risingCount);
  }
  if ($("nav-obs-sqlredis-badge")) {
    $("nav-obs-sqlredis-badge").textContent = String(warnCount);
  }
  if ($("nav-obs-watchlist-badge")) {
    $("nav-obs-watchlist-badge").textContent = String(obsState.watchlist.length);
  }
}

function formatSinceCell(isoStr) {
  if (!isoStr) return '<span class="helper-text">-</span>';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return '<span class="helper-text">-</span>';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  let age = "<1m ago";
  if (diffMin >= 60 * 24 * 30) {
    age = `${Math.floor(diffMin / (60 * 24 * 30))}mo ago`;
  } else if (diffMin >= 60 * 24) {
    age = `${Math.floor(diffMin / (60 * 24))}d ago`;
  } else if (diffMin >= 60) {
    age = `${Math.floor(diffMin / 60)}h ago`;
  } else if (diffMin >= 1) {
    age = `${diffMin}m ago`;
  }
  return `<div class="mono" title="${escapeHtml(isoStr)}">${escapeHtml(
    stamp
  )}</div><div class="helper-text">${escapeHtml(age)}</div>`;
}

function renderRulesTable() {
  const lastEl = $("obs-rules-last-sweep");
  if (lastEl) {
    lastEl.textContent = obsState.lastSweepAt
      ? `Last sweep: ${new Date(obsState.lastSweepAt).toLocaleTimeString()}`
      : "Last sweep: never";
  }
  const tbody = $("obs-tbody-rules");
  if (!tbody) return;
  const scoped = obsState.rules.filter(passesWatchlistFilter);
  const isQuiet = (/** @type {any} */ r) => r.state === "OK" || r.state === "NO_DATA";
  const okCount = scoped.filter(isQuiet).length;
  const okLabelEl = $("obs-show-ok-label");
  if (okLabelEl) okLabelEl.textContent = `Show OK & no data (${okCount})`;
  const rows = obsState.showOkRules
    ? scoped
    : scoped.filter((r) => !isQuiet(r));
  if (rows.length === 0) {
    const emptyMsg =
      scoped.length > 0
        ? "All scoped rules are OK."
        : "No rule states recorded yet. Configure scope and run Sweep Now.";
    tbody.innerHTML = `<tr><td colspan="7" class="helper-text">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows
    .map((r) => {
      const muteLabel = r.state === "MUTED" ? "Unmute" : "Mute 1h";
      const muteAction = r.state === "MUTED" ? "unmute" : "mute";
      const chatBtn = r.lastSessionId
        ? `<button type="button" class="btn btn-secondary btn-sm" data-obs-action="view-chat" data-session-id="${escapeHtml(
            r.lastSessionId
          )}">View Chat</button>`
        : "";
      return `<tr>
        <td>
          <span class="${ruleStateBadgeClass(r.state)}" title="${escapeHtml(r.dataNote || "")}">${escapeHtml(
            r.state === "NO_DATA" ? "NO DATA" : r.state
          )}</span>${
            r.state !== "NO_DATA" && (r.dataStatus === "NO_DATA" || r.dataStatus === "PARTIAL")
              ? ` <span class="badge badge-neutral" title="${escapeHtml(r.dataNote || "")}">${
                  r.dataStatus === "NO_DATA" ? "no data" : "partial"
                }</span>`
              : ""
          }
        </td>
        <td>${formatSinceCell(r.firingSince)}</td>
        <td>
          <div class="mono"><strong>${escapeHtml(r.service)}</strong></div>
          <div class="helper-text">${escapeHtml(r.ruleText)}</div>
          ${ruleTagsHtml(r)}
        </td>
        <td class="mono">${escapeHtml(r.source)}</td>
        <td class="mono">${escapeHtml(r.trendText || "-")}</td>
        <td>
          <div>${escapeHtml(r.persistence || "-")}</div>
          <div class="helper-text">${escapeHtml(r.cooldownNote || "")}</div>
        </td>
        <td class="obs-right">
          <div class="obs-actions">
            <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-rule-id="${escapeHtml(
              r.id
            )}" data-service="${r.kind === "alert" ? "" : escapeHtml(r.service)}" data-symptom="${escapeHtml(
        ruleSymptom(r)
      )}">Investigate</button>
            ${chatBtn}
            <button type="button" class="btn btn-secondary btn-sm" data-obs-action="${muteAction}" data-rule-id="${escapeHtml(
        r.id
      )}">${muteLabel}</button>
            <button type="button" class="btn btn-secondary btn-sm" data-obs-action="resolve" data-rule-id="${escapeHtml(
              r.id
            )}">Resolve</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

function renderSqlRedisTables() {
  const sqlBody = $("obs-tbody-sql");
  if (sqlBody) {
    const sqlRows = obsState.sql.filter(passesWatchlistFilter);
    sqlBody.innerHTML =
      sqlRows.length === 0
        ? '<tr><td colspan="6" class="helper-text">No Cloud SQL instances in scope.</td></tr>'
        : sqlRows
            .map((s) => `<tr>
              <td class="mono"><strong>${escapeHtml(s.name)}</strong></td>
              <td class="mono">${escapeHtml(s.project)}</td>
              <td>${escapeHtml(s.state || "-")} · <span class="helper-text">${escapeHtml(
                s.tier || "-"
              )}</span></td>
              <td class="obs-right mono num">${
                typeof s.cpuPct === "number" ? `${s.cpuPct}%` : "-"
              }</td>
              <td class="obs-right mono num">${
                typeof s.connections === "number" ? s.connections : "-"
              }</td>
              <td class="obs-right">
                <div class="obs-actions">
                  ${watchButtonHtml(s.name, "sql", s.project)}
                  <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
                    s.name
                  )}" data-symptom="${escapeHtml(
              `Cloud SQL ${s.name} (${s.project}): state=${s.state}, cpu=${s.cpuPct ?? "-"}%, connections=${s.connections ?? "-"}`
            )}">Investigate</button>
                </div>
              </td>
            </tr>`)
            .join("");
  }

  const redisBody = $("obs-tbody-redis");
  if (redisBody) {
    const redisRows = obsState.redis.filter(passesWatchlistFilter);
    redisBody.innerHTML =
      redisRows.length === 0
        ? '<tr><td colspan="5" class="helper-text">No Redis instances in scope.</td></tr>'
        : redisRows
            .map((r) => `<tr>
              <td class="mono"><strong>${escapeHtml(r.name)}</strong></td>
              <td class="mono">${escapeHtml(r.namespace || "-")}</td>
              <td class="obs-right mono num">${
                typeof r.memoryPct === "number" ? `${r.memoryPct}%` : "-"
              }</td>
              <td class="obs-right mono num">${Number(r.evictions5m || 0)}</td>
              <td class="obs-right">
                <div class="obs-actions">
                  ${watchButtonHtml(r.name, "redis", r.namespace)}
                  <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
                    r.name
                  )}" data-symptom="${escapeHtml(
              `Redis ${r.name} (${r.namespace}): memory=${r.memoryPct ?? "-"}%, evictions5m=${r.evictions5m ?? 0}`
            )}">Investigate</button>
                </div>
              </td>
            </tr>`)
            .join("");
  }
}

function formatLatencyMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "-";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatMemPair(usedBytes, limitBytes) {
  if (
    typeof usedBytes !== "number" ||
    typeof limitBytes !== "number" ||
    !Number.isFinite(usedBytes) ||
    !Number.isFinite(limitBytes) ||
    limitBytes <= 0
  ) {
    return "";
  }
  const gib = 1024 * 1024 * 1024;
  if (limitBytes >= gib) {
    return `${(usedBytes / gib).toFixed(2)}/${(limitBytes / gib).toFixed(1)} GiB`;
  }
  return `${Math.round(usedBytes / (1024 * 1024))}/${Math.round(limitBytes / (1024 * 1024))} MiB`;
}

function renderServiceHealthInspector(row) {
  const wrap = $("obs-svc-inspector");
  const queriesEl = $("obs-svc-inspector-queries");
  const badgeEl = $("obs-svc-inspector-badge");
  if (!wrap || !queriesEl) return;
  if (!row) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const svc = row.service;
  const ns = row.namespace && row.namespace !== "-" ? row.namespace : "<namespace>";
  const env = row.environment || "<environment>";
  const win = obsState.scope.serviceHealthWindow || "5m";
  if (badgeEl) badgeEl.textContent = `${ns} / ${svc} (${win})`;
  const http = normalizeHttpMetrics(obsState.scope.httpMetrics);
  const httpQueries = buildHttpQueries(http, {
    serviceMatcher: `="${svc}"`,
    joinMatcher: httpJoinMatcher(http, { environments: [env], namespaces: [ns] }),
    window: win,
  });
  const httpTitles = { httpRq: "# Requests per second by status", httpP95: "# Latency p95 (ms)", httpP99: "# Latency p99 (ms)" };
  const envoyQ =
    httpQueries.length > 0
      ? httpQueries.map((q) => `${httpTitles[q.key]}\n${q.query}`).join("\n\n")
      : "# HTTP metrics are turned off in Edit Scope.";
  const kubeQ = `# CPU %, Memory %, 24h OOM Projection, Throttle % & Restarts\nmax(rate(container_cpu_usage_seconds_total{container="${svc}", namespace="${ns}"}[${win}]))\n  / max(kube_pod_container_resource_limits{container="${svc}", namespace="${ns}", resource="cpu"}) * 100\n\nmax(predict_linear(container_memory_working_set_bytes{container="${svc}", namespace="${ns}"}[6h], 86400))\n  / max(kube_pod_container_resource_limits{container="${svc}", namespace="${ns}", resource="memory"}) * 100\n\n# Triggers (2/2 sweeps): 5xx>=5% (rps>=0.5) | Mem>=85% | 24h Mem Proj>=100% | CPU>=85% | Throttle>=25% | p95>=2000ms`;
  queriesEl.innerHTML = `<pre class="obs-query-box">${escapeHtml(envoyQ)}</pre><pre class="obs-query-box">${escapeHtml(kubeQ)}</pre>`;
}

function renderServiceHealthTable() {
  const pickedEl = $("obs-svc-picked-count");
  if (pickedEl) pickedEl.textContent = String((obsState.scope.serviceHealthServices || []).length);
  const winSel = /** @type {HTMLSelectElement | null} */ ($("obs-svc-window"));
  if (winSel) winSel.value = obsState.scope.serviceHealthWindow || "5m";

  const tbody = $("obs-tbody-services");
  if (!tbody) return;
  const q = obsState.svcSearch.trim().toLowerCase();
  const list = obsState.serviceHealth.filter((s) => {
    if (obsState.svcIssuesOnly && s.severity === "OK") return false;
    if (q && !`${s.service} ${s.namespace}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const sevRank = { CRITICAL: 4, WARN: 3, NO_DATA: 2, OK: 1 };
  const sortBy = obsState.svcSort;
  list.sort((a, b) => {
    if (sortBy === "err5xx") return Number(b.err5xxPct || 0) - Number(a.err5xxPct || 0);
    if (sortBy === "latency") return Number(b.p95Ms || 0) - Number(a.p95Ms || 0);
    if (sortBy === "cpu") return Number(b.cpuPct || 0) - Number(a.cpuPct || 0);
    if (sortBy === "mem") return Number(b.memPct || 0) - Number(a.memPct || 0);
    if (sortBy === "throttle") return Number(b.throttlePct || 0) - Number(a.throttlePct || 0);
    if (sortBy === "restarts") return Number(b.restarts6h || 0) - Number(a.restarts6h || 0);
    if (sortBy === "rps") return Number(b.rps || 0) - Number(a.rps || 0);
    return (
      (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0) ||
      Number(b.err5xxPct || 0) - Number(a.err5xxPct || 0) ||
      Number(b.memPct || 0) - Number(a.memPct || 0)
    );
  });

  if (list.length === 0) {
    const emptyMsg =
      obsState.serviceHealth.length > 0
        ? "No picked services match the current filter."
        : 'No services monitored yet. Click "Pick Services" above, select the services to track, and click Save & Sweep Now.';
    tbody.innerHTML = `<tr><td colspan="8" class="helper-text">${escapeHtml(emptyMsg)}</td></tr>`;
    renderServiceHealthInspector(null);
    return;
  }

  const meterHtml = (pct, subText, warnAt, errAt, extraHtml = "") => {
    if (typeof pct !== "number" || !Number.isFinite(pct)) {
      return '<span class="helper-text">-</span>';
    }
    const fillCls = pct >= errAt ? "is-err" : pct >= warnAt ? "is-warn" : "";
    const width = Math.max(0, Math.min(100, pct));
    const valCls = pct >= errAt ? "obs-val-err" : pct >= warnAt ? "obs-val-warn" : "";
    return `<div class="obs-meter num">
      <div class="obs-meter-val ${valCls}">${pct.toFixed(1)}%</div>
      <div class="obs-meter-track"><div class="obs-meter-fill ${fillCls}" style="width:${width}%"></div></div>
      ${subText ? `<div class="obs-meter-sub mono">${escapeHtml(subText)}</div>` : ""}
      ${extraHtml}
    </div>`;
  };

  let activeRow = null;
  tbody.innerHTML = list
    .map((s) => {
      const rowKey = `${s.namespace}:${s.service}`;
      if (rowKey === obsState.selectedSvcKey) activeRow = s;
      const sev = s.severity || "OK";
      const sevCls =
        sev === "CRITICAL"
          ? "badge badge-err"
          : sev === "WARN"
          ? "badge badge-warn"
          : sev === "NO_DATA"
          ? "badge badge-neutral"
          : "badge badge-ok";
      const sevShort = sev === "CRITICAL" ? "CRIT" : sev === "NO_DATA" ? "NO DATA" : sev;
      const gapKeys = [...(s.dataGaps?.failed || []), ...(s.dataGaps?.partial || [])];
      const sevTitle =
        sev === "NO_DATA"
          ? gapKeys.length > 0
            ? `No data: these queries failed or were partial: ${gapKeys.join(", ")}`
            : "No data: no series for this container in any query. Check the service name."
          : sev;
      const partialTag =
        sev !== "NO_DATA" && s.dataStatus === "PARTIAL"
          ? `<span class="badge badge-neutral" title="${escapeHtml(
              `Some queries failed or were partial, so values may be missing: ${gapKeys.join(", ")}`
            )}">partial</span>`
          : "";
      const restarts = Number(s.restarts6h || 0);
      const restartCls =
        restarts >= 3 ? "obs-val-err" : restarts > 0 ? "obs-val-warn" : "helper-text";
      const err5Cls = s.err5xxPct >= 5 ? "obs-val-err" : s.err5xxPct >= 1 ? "obs-val-warn" : "";
      const err4Cls = s.err4xxPct >= 10 ? "obs-val-warn" : "";
      const latCls =
        typeof s.p95Ms === "number" && s.p95Ms >= 2000
          ? "obs-val-warn"
          : typeof s.p95Ms === "number" && s.p95Ms >= 1000
          ? "obs-val-warn"
          : "";
      const cpuSub =
        typeof s.cpuCores === "number" && typeof s.cpuLimitCores === "number"
          ? `${Number(s.cpuCores.toFixed(2))}/${Number(s.cpuLimitCores.toFixed(2))}c`
          : "";
      const memSub = formatMemPair(s.memBytes, s.memLimitBytes);
      const hasOomEta =
        typeof s.memPct === "number" &&
        s.memPct >= 60 &&
        typeof s.memHoursToLimit === "number" &&
        s.memHoursToLimit > 0;
      const memTrendHtml = hasOomEta
        ? `<div class="obs-meter-sub mono ${
            s.memHoursToLimit <= 6 ? "obs-val-err" : "obs-val-warn"
          }" title="${escapeHtml(
            `24h linear projection: ${s.memProjected24hPct ?? "-"}%`
          )}">100% in ~${Number(s.memHoursToLimit).toFixed(1)}h${
            typeof s.memGrowthMbPerHour === "number" && s.memGrowthMbPerHour > 0
              ? ` (+${s.memGrowthMbPerHour} MiB/h)`
              : ""
          }</div>`
        : "";
      const hasHttp = s.hasHttpMetrics !== false || Number(s.rps || 0) > 0;
      const rpsCell = hasHttp
        ? `<div><strong>${Number(s.rps || 0).toFixed(2)} rps</strong></div>`
        : `<div class="helper-text">No HTTP metrics</div>`;
      const errCell = hasHttp
        ? `<div class="${err5Cls}">5xx: ${Number(s.err5xxPct || 0).toFixed(2)}% <span class="helper-text">(${Number(s.err5xxRps || 0).toFixed(2)})</span></div><div class="${err4Cls}">4xx: ${Number(s.err4xxPct || 0).toFixed(2)}% <span class="helper-text">(${Number(s.err4xxRps || 0).toFixed(2)})</span></div>`
        : `<span class="helper-text">-</span>`;
      const trendSymptom = hasOomEta
        ? `, mem24hProj=${s.memProjected24hPct ?? "-"}% (~${s.memHoursToLimit}h to 100%)`
        : "";
      const symptom = `${s.service} (${s.namespace}): 5xx=${s.err5xxPct}%, rps=${s.rps}, cpu=${s.cpuPct ?? "-"}%, mem=${s.memPct ?? "-"}%${trendSymptom}, throttle=${s.throttlePct ?? "-"}%, p95=${formatLatencyMs(s.p95Ms)}, restarts6h=${restarts}`;
      return `<tr class="obs-svc-row${rowKey === obsState.selectedSvcKey ? " is-selected" : ""}" data-svc-key="${escapeHtml(rowKey)}">
        <td>
          <div class="obs-svc-head">
            <span class="${sevCls}" title="${escapeHtml(sevTitle)}">${escapeHtml(sevShort)}</span>
            <strong class="mono">${escapeHtml(s.service)}</strong>
            ${partialTag}
          </div>
          <div class="helper-text mono">${escapeHtml(s.namespace || "-")}</div>
        </td>
        <td class="mono num obs-nowrap">
          ${rpsCell}
          <div class="${restartCls}">${restarts} restart(s) 6h</div>
        </td>
        <td class="mono num obs-nowrap">${errCell}</td>
        <td>${meterHtml(s.cpuPct, cpuSub, 75, 85)}</td>
        <td>${meterHtml(s.memPct, memSub, 80, 90, memTrendHtml)}</td>
        <td>${meterHtml(s.throttlePct, "", 15, 25)}</td>
        <td class="mono num obs-nowrap"><div class="${latCls}">p95: ${formatLatencyMs(s.p95Ms)}</div><div class="helper-text">p99: ${formatLatencyMs(s.p99Ms)}</div></td>
        <td class="obs-right">
          <div class="obs-actions">
            ${watchButtonHtml(s.service, "k8s", s.namespace)}
            <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
              s.service
            )}" data-symptom="${escapeHtml(symptom)}">Investigate</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
  renderServiceHealthInspector(activeRow);
}

function renderWatchlistTable() {
  const tbody = $("obs-tbody-watchlist");
  if (!tbody) return;
  if (obsState.watchlist.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="6" class="helper-text">Watchlist is empty. Add a service above or click "+ Watch" on any telemetry row.</td></tr>';
    return;
  }
  tbody.innerHTML = obsState.watchlist
    .map(
      (w) => `<tr>
        <td class="mono"><strong>${escapeHtml(w.name)}</strong></td>
        <td><span class="badge badge-neutral">${escapeHtml(w.kind)}</span></td>
        <td class="mono">${escapeHtml(w.scope || "-")}</td>
        <td class="mono">${escapeHtml(w.repo || "-")}</td>
        <td class="helper-text">${escapeHtml(w.origin || "manual")}</td>
        <td class="obs-right">
          <button type="button" class="btn btn-secondary btn-sm" data-obs-action="remove-watch" data-watch-id="${escapeHtml(
            w.id
          )}">Remove</button>
        </td>
      </tr>`
    )
    .join("");
}

function renderAll() {
  renderScopeAndHeader();
  renderKpisAndBadges();
  renderRulesTable();
  renderServiceHealthTable();
  renderSqlRedisTables();
  renderWatchlistTable();
}

function summarizeSweepErrors(errors) {
  const seenRoots = new Set();
  const distinct = [];
  for (const raw of errors) {
    const msg = String(raw || "").trim();
    if (!msg) continue;
    const colonIdx = msg.indexOf(": ");
    const root = colonIdx >= 0 ? msg.slice(colonIdx + 2) : msg;
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    distinct.push(msg);
  }
  if (distinct.length <= 2) return distinct.join(" | ");
  return `${distinct.slice(0, 2).join(" | ")} (+${distinct.length - 2} more)`;
}

function applySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  obsState.sweepNumber = Number(snapshot.sweepNumber || 0);
  obsState.lastSweepAt = snapshot.lastSweepAt || null;
  obsState.serviceSweepNumber = Number(snapshot.serviceSweepNumber || 0);
  obsState.lastServiceSweepAt = snapshot.lastServiceSweepAt || null;
  if (snapshot.scope) obsState.scope = snapshot.scope;
  if (Array.isArray(snapshot.watchlist)) obsState.watchlist = snapshot.watchlist;
  if (Array.isArray(snapshot.rules)) obsState.rules = snapshot.rules;
  if (Array.isArray(snapshot.serviceHealth)) obsState.serviceHealth = snapshot.serviceHealth;
  if (Array.isArray(snapshot.kubeEvents)) obsState.kubeEvents = snapshot.kubeEvents;
  if (Array.isArray(snapshot.pubsub)) obsState.pubsub = snapshot.pubsub;
  if (Array.isArray(snapshot.sql)) obsState.sql = snapshot.sql;
  if (Array.isArray(snapshot.redis)) obsState.redis = snapshot.redis;
  if (Array.isArray(snapshot.errors)) obsState.errors = snapshot.errors;
  if (Array.isArray(snapshot.gaps)) obsState.gaps = snapshot.gaps;
  if (Array.isArray(snapshot.noDataNamespaces)) obsState.noDataNamespaces = snapshot.noDataNamespaces;
  renderAll();
  const notes = [];
  if (obsState.errors.length > 0) notes.push(summarizeSweepErrors(obsState.errors));
  const partial = obsState.gaps.filter((g) => g.status === "partial");
  if (partial.length > 0) {
    const sources = Array.from(new Set(partial.map((g) => g.source)));
    notes.push(
      `Thanos returned partial data for ${sources.join(", ")} (${partial[0].detail}). Rules read from them keep their last state.`
    );
  }
  if (obsState.noDataNamespaces.length > 0) {
    const shown = obsState.noDataNamespaces.slice(0, 5).join(", ");
    const more = obsState.noDataNamespaces.length > 5 ? ` (+${obsState.noDataNamespaces.length - 5} more)` : "";
    notes.push(`No pods found in ${shown}${more}. Check the names in Edit Scope; nothing there can raise a Kubernetes rule.`);
  }
  if (notes.length > 0) {
    showObsBanner("warn", notes.join(" · "));
  } else {
    showObsBanner("info", "");
  }
}

async function drainSseQuietly(res) {
  const reader = res.body?.getReader();
  if (!reader) return;
  while (true) {
    const { done } = await reader.read();
    if (done) break;
  }
}

function resolveWorkspaceForService(service) {
  const watch = obsState.watchlist.find(
    (w) => String(w.name || "").toLowerCase() === String(service || "").toLowerCase()
  );
  if (watch?.repo) {
    const target = watch.repo.toLowerCase();
    const matched = (state.projects || []).find((p) => {
      const pName = String(p?.name || "").toLowerCase();
      const pPath = String(p?.path || "").toLowerCase();
      return pName === target || pPath.endsWith(`/${target}`);
    });
    if (matched?.path) return matched.path;
  }
  return getPrimaryProjectDir() || undefined;
}

async function handleAutoTriggers(eligibleRules) {
  if (!obsState.scope.autoTriggerAi || !Array.isArray(eligibleRules)) return;
  const now = Date.now();
  obsState.autoTriggerTimestamps = obsState.autoTriggerTimestamps.filter(
    (t) => now - t < 60 * 60 * 1000
  );
  const preset = pickPostDeployPreset(state.presets);
  if (!preset) return;

  for (const rule of eligibleRules) {
    if (obsState.scope.watchlistOnly && !isWatchedName(rule.service)) continue;
    if (obsState.autoTriggerTimestamps.length >= 2) break;
    obsState.autoTriggerTimestamps.push(now);

    try {
      const workspaceDir = resolveWorkspaceForService(rule.service);
      const created = await apiJson("/api/chat/sessions", {
        method: "POST",
        body: JSON.stringify({
          title: `Auto-Watch: ${rule.service}`,
          presetId: preset.id,
          workspaceDir,
        }),
      });
      await apiJson(
        `/api/observability/rules/${encodeURIComponent(rule.id)}/action`,
        {
          method: "POST",
          body: JSON.stringify({ action: "link-session", sessionId: created.id }),
        }
      );

      const prompt = buildInvestigatePrompt({
        service: rule.kind === "k8s" ? rule.service : undefined,
        org: obsState.scope.org || undefined,
        since: "2h",
        symptom: ruleSymptom(rule),
      });

      fetch(`/api/chat/sessions/${encodeURIComponent(created.id)}/turn`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CSRF_HEADER },
        body: JSON.stringify({
          prompt,
          presetId: preset.id,
          role: "investigator",
          mode: "auto",
          workspaceDir: created.workspaceDir,
        }),
      })
        .then(drainSseQuietly)
        .then(() => loadChatSessions())
        .catch(() => {});

      showObsBanner("info", `Auto-triggered AI investigation for ${rule.service}.`);
    } catch (err) {
      showObsBanner("err", `Auto-trigger failed for ${rule.service}: ${err.message}`);
    }
  }
}

export async function triggerObservabilitySweep() {
  if (obsState.sweeping) return;
  obsState.sweeping = true;
  renderScopeAndHeader();
  try {
    const snapshot = await apiJson("/api/observability/sweep", {
      method: "POST",
      body: "{}",
    });
    applySnapshot(snapshot);
    obsState.countdownSec = currentIntervalSec();
    await handleAutoTriggers(snapshot.newlyEligibleRules);
  } catch (err) {
    showObsBanner("err", err.message);
  } finally {
    obsState.sweeping = false;
    obsState.countdownSec = currentIntervalSec();
    renderScopeAndHeader();
  }
}

export async function triggerServiceHealthSweep() {
  if (obsState.serviceSweeping) return;
  obsState.serviceSweeping = true;
  renderScopeAndHeader();
  try {
    const snapshot = await apiJson("/api/observability/sweep-services", {
      method: "POST",
      body: "{}",
    });
    applySnapshot(snapshot);
    obsState.serviceCountdownSec = currentIntervalSec();
    await handleAutoTriggers(snapshot.newlyEligibleRules);
  } catch (err) {
    showObsBanner("err", err.message);
  } finally {
    obsState.serviceSweeping = false;
    obsState.serviceCountdownSec = currentIntervalSec();
    renderScopeAndHeader();
  }
}

export async function loadObservabilityState() {
  try {
    const snapshot = await apiJson("/api/observability/state");
    applySnapshot(snapshot);
    obsState.countdownSec = currentIntervalSec();
    obsState.serviceCountdownSec = currentIntervalSec();
    renderScopeAndHeader();
  } catch {
    // Keep empty state on initial boot if route is unavailable.
  }
}

function renderScopeModalChecklists() {
  const nsQuery = obsState.modalNsFilter.trim().toLowerCase();
  const nsSet = new Set([
    ...obsState.discoveredNamespaces,
    ...obsState.scope.namespaces,
  ]);
  const nsList = Array.from(nsSet)
    .filter((ns) => !nsQuery || ns.toLowerCase().includes(nsQuery))
    .sort((a, b) => a.localeCompare(b));
  const nsEl = $("obs-scope-ns-list");
  if (nsEl) {
    nsEl.innerHTML =
      nsList.length === 0
        ? `<span class="helper-text">${
            nsSet.size === 0
              ? "Click Discover or add manually below."
              : "No namespaces match filter."
          }</span>`
        : nsList
            .map(
              (ns) => `<label title="${escapeHtml(ns)}">
                <input type="checkbox" data-obs-ns="${escapeHtml(ns)}" ${
                obsState.modalSelectedNs.has(ns) ? "checked" : ""
              } />
                <span class="mono">${escapeHtml(ns)}</span>
              </label>`
            )
            .join("");
  }

  const projQuery = obsState.modalProjFilter.trim().toLowerCase();
  const projMap = new Map();
  for (const p of obsState.discoveredProjects) {
    if (p?.projectId) projMap.set(p.projectId, p.name || p.projectId);
  }
  for (const pid of obsState.scope.gcpProjects) {
    if (!projMap.has(pid)) projMap.set(pid, pid);
  }
  const projList = Array.from(projMap.keys())
    .filter((pid) => {
      if (!projQuery) return true;
      const pName = String(projMap.get(pid) || "");
      return (
        pid.toLowerCase().includes(projQuery) ||
        pName.toLowerCase().includes(projQuery)
      );
    })
    .sort((a, b) => a.localeCompare(b));
  const projEl = $("obs-scope-proj-list");
  if (projEl) {
    projEl.innerHTML =
      projList.length === 0
        ? `<span class="helper-text">${
            projMap.size === 0
              ? "Click Discover or add manually below."
              : "No GCP projects match filter."
          }</span>`
        : projList
            .map(
              (pid) => `<label title="${escapeHtml(pid)}">
                <input type="checkbox" data-obs-proj="${escapeHtml(pid)}" ${
                obsState.modalSelectedProj.has(pid) ? "checked" : ""
              } />
                <span class="mono">${escapeHtml(pid)}</span>
              </label>`
            )
            .join("");
  }
}

function renderSvcPickerChecklist() {
  const q = obsState.modalSvcFilter.trim().toLowerCase();
  const byName = new Map();
  for (const item of obsState.discoveredServices) {
    if (!item?.name) continue;
    if (!byName.has(item.name)) byName.set(item.name, new Set());
    if (item.namespace) byName.get(item.name).add(item.namespace);
  }
  for (const name of obsState.scope.serviceHealthServices || []) {
    if (!byName.has(name)) byName.set(name, new Set());
  }
  for (const name of obsState.modalSelectedServices) {
    if (!byName.has(name)) byName.set(name, new Set());
  }

  const items = Array.from(byName.entries())
    .map(([name, nsSet]) => ({
      name,
      namespaces: Array.from(nsSet).sort().join(", "),
    }))
    .filter((entry) => {
      if (!q) return true;
      return `${entry.name} ${entry.namespaces}`.toLowerCase().includes(q);
    })
    .sort((a, b) => {
      const ac = obsState.modalSelectedServices.has(a.name) ? 0 : 1;
      const bc = obsState.modalSelectedServices.has(b.name) ? 0 : 1;
      return ac - bc || a.name.localeCompare(b.name);
    });

  const listEl = $("obs-svc-picker-list");
  if (listEl) {
    listEl.innerHTML =
      items.length === 0
        ? '<span class="helper-text">Click "Refresh Services from Thanos" or add service names below.</span>'
        : items
            .map(
              (entry) => `<label title="${escapeHtml(entry.namespaces || entry.name)}">
                <input type="checkbox" data-obs-pick-svc="${escapeHtml(entry.name)}" ${
                obsState.modalSelectedServices.has(entry.name) ? "checked" : ""
              } />
                <span class="mono"><strong>${escapeHtml(entry.name)}</strong>${
                entry.namespaces
                  ? ` <span class="helper-text">(${escapeHtml(entry.namespaces)})</span>`
                  : ""
              }</span>
              </label>`
            )
            .join("");
  }
  const countEl = $("obs-svc-picker-count");
  if (countEl) {
    countEl.textContent = `${obsState.modalSelectedServices.size} service(s) selected`;
  }
}

async function runServiceDiscovery() {
  const statusEl = $("obs-svc-discover-status");
  if (statusEl) statusEl.textContent = "Discovering services from Thanos...";
  try {
    const org = obsState.scope.org || "";
    const qs = org ? `?org=${encodeURIComponent(org)}` : "";
    const data = await apiJson(`/api/observability/discover-services${qs}`);
    obsState.discoveredServices = Array.isArray(data.services) ? data.services : [];
    renderSvcPickerChecklist();
    if (statusEl) {
      const errNote =
        Array.isArray(data.errors) && data.errors.length > 0
          ? ` (${data.errors.join("; ")})`
          : "";
      statusEl.textContent = `Found ${obsState.discoveredServices.length} service entry(s)${errNote}.`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  }
}

async function runScopeDiscovery() {
  const statusEl = $("obs-discover-status");
  const orgInput = /** @type {HTMLInputElement | null} */ ($("obs-scope-org"));
  const org = orgInput?.value.trim() || "";
  if (statusEl) statusEl.textContent = "Discovering Grafana namespaces & GCP projects...";
  try {
    const qs = org ? `?org=${encodeURIComponent(org)}` : "";
    const data = await apiJson(`/api/observability/discover${qs}`);
    obsState.discoveredNamespaces = Array.isArray(data.namespaces)
      ? data.namespaces
      : [];
    obsState.discoveredProjects = Array.isArray(data.gcpProjects)
      ? data.gcpProjects
      : [];
    renderScopeModalChecklists();
    if (statusEl) {
      const errNote =
        Array.isArray(data.errors) && data.errors.length > 0
          ? ` (${data.errors.join("; ")})`
          : "";
      statusEl.textContent = `Found ${obsState.discoveredNamespaces.length} namespaces, ${obsState.discoveredProjects.length} GCP projects${errNote}.`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  }
}

function startCountdownLoop() {
  if (obsState.timerId !== null) return;
  obsState.timerId = window.setInterval(() => {
    const countdownEl = $("obs-sweep-countdown");
    if (!obsState.paused && !obsState.sweeping && hasActiveScope()) {
      obsState.countdownSec -= 1;
      if (obsState.countdownSec <= 0) {
        triggerObservabilitySweep();
      } else if (countdownEl && !isServiceHealthTabActive()) {
        countdownEl.textContent = formatCountdown(obsState.countdownSec);
      }
    }
    if (
      obsState.scope.serviceHealthAutoSweep === true &&
      !obsState.serviceSweeping &&
      hasServiceTargets()
    ) {
      obsState.serviceCountdownSec -= 1;
      if (obsState.serviceCountdownSec <= 0) {
        triggerServiceHealthSweep();
      } else if (countdownEl && isServiceHealthTabActive()) {
        countdownEl.textContent = formatCountdown(obsState.serviceCountdownSec);
      }
    }
  }, 1000);
}

export function initObservability() {
  const selectedTab = document.querySelector('[role="tab"][aria-selected="true"]');
  syncChromeVisibility(selectedTab?.id || "");
  renderAll();
  startCountdownLoop();
}

export function wireObservabilityEvents() {
  window.addEventListener("xtack:tab-changed", (ev) => {
    const detail = /** @type {CustomEvent} */ (ev).detail || {};
    syncChromeVisibility(detail.tabId || "");
  });

  $("btn-obs-sweep-now")?.addEventListener("click", () => {
    if (isServiceHealthTabActive()) {
      triggerServiceHealthSweep();
    } else {
      triggerObservabilitySweep();
    }
  });

  $("btn-obs-pause")?.addEventListener("click", async () => {
    if (isServiceHealthTabActive()) {
      const nextAuto = !(obsState.scope.serviceHealthAutoSweep === true);
      try {
        const res = await apiJson("/api/observability/config", {
          method: "PUT",
          body: JSON.stringify({ serviceHealthAutoSweep: nextAuto }),
        });
        obsState.scope = res.scope;
        obsState.serviceCountdownSec = currentIntervalSec();
        renderScopeAndHeader();
        renderKpisAndBadges();
      } catch (err) {
        showObsBanner("err", err.message);
      }
      return;
    }
    obsState.paused = !obsState.paused;
    renderScopeAndHeader();
    renderKpisAndBadges();
  });

  $("btn-obs-toggle-scope")?.addEventListener("click", toggleScopeCollapsed);
  $("obs-scope-summary-pill")?.addEventListener("click", toggleScopeCollapsed);

  $("obs-toggle-auto-ai")?.addEventListener("change", async (ev) => {
    const checked = /** @type {HTMLInputElement} */ (ev.target).checked;
    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({ autoTriggerAi: checked }),
      });
      obsState.scope = res.scope;
      renderAll();
    } catch (err) {
      showObsBanner("err", err.message);
    }
  });

  $("obs-toggle-watchlist-only")?.addEventListener("change", async (ev) => {
    const checked = /** @type {HTMLInputElement} */ (ev.target).checked;
    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({ watchlistOnly: checked }),
      });
      obsState.scope = res.scope;
      renderAll();
    } catch (err) {
      showObsBanner("err", err.message);
    }
  });


  $("obs-toggle-show-ok")?.addEventListener("change", (ev) => {
    obsState.showOkRules = /** @type {HTMLInputElement} */ (ev.target).checked;
    renderRulesTable();
  });

  $("obs-svc-issues-only")?.addEventListener("change", (ev) => {
    obsState.svcIssuesOnly = /** @type {HTMLInputElement} */ (ev.target).checked;
    renderServiceHealthTable();
  });

  $("obs-svc-search")?.addEventListener("input", (ev) => {
    obsState.svcSearch = /** @type {HTMLInputElement} */ (ev.target).value;
    renderServiceHealthTable();
  });

  $("obs-svc-sort")?.addEventListener("change", (ev) => {
    obsState.svcSort = /** @type {HTMLSelectElement} */ (ev.target).value;
    renderServiceHealthTable();
  });

  $("obs-svc-window")?.addEventListener("change", async (ev) => {
    const nextWin = /** @type {HTMLSelectElement} */ (ev.target).value || "5m";
    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({ serviceHealthWindow: nextWin }),
      });
      obsState.scope = res.scope;
      renderAll();
      if (hasServiceTargets()) {
        await triggerServiceHealthSweep();
      }
    } catch (err) {
      showObsBanner("err", err.message);
    }
  });

  $("obs-tbody-services")?.addEventListener("click", (ev) => {
    const target = /** @type {HTMLElement | null} */ (ev.target);
    if (target?.closest("[data-obs-action]")) return;
    const tr = /** @type {HTMLElement | null} */ (target?.closest("tr[data-svc-key]"));
    if (!tr) return;
    const key = tr.dataset.svcKey || "";
    obsState.selectedSvcKey = obsState.selectedSvcKey === key ? "" : key;
    renderServiceHealthTable();
  });

  $("btn-obs-pick-services")?.addEventListener("click", () => {
    obsState.modalSelectedServices = new Set(obsState.scope.serviceHealthServices || []);
    obsState.modalSvcFilter = "";
    const filterEl = /** @type {HTMLInputElement | null} */ ($("obs-svc-picker-filter"));
    const manualEl = /** @type {HTMLInputElement | null} */ ($("obs-svc-picker-manual"));
    if (filterEl) filterEl.value = "";
    if (manualEl) manualEl.value = "";
    renderSvcPickerChecklist();
    const modal = $("obs-svc-picker-modal");
    if (modal) modal.hidden = false;
    if (obsState.discoveredServices.length === 0) {
      runServiceDiscovery();
    }
  });

  $("btn-obs-close-svc-picker")?.addEventListener("click", () => {
    const modal = $("obs-svc-picker-modal");
    if (modal) modal.hidden = true;
  });

  $("btn-obs-discover-services")?.addEventListener("click", () => {
    runServiceDiscovery();
  });

  $("obs-svc-picker-filter")?.addEventListener("input", (ev) => {
    obsState.modalSvcFilter = /** @type {HTMLInputElement} */ (ev.target).value;
    renderSvcPickerChecklist();
  });

  $("obs-svc-picker-list")?.addEventListener("change", (ev) => {
    const input = /** @type {HTMLInputElement | null} */ (ev.target);
    const svc = input?.dataset?.obsPickSvc;
    if (!svc) return;
    if (input.checked) obsState.modalSelectedServices.add(svc);
    else obsState.modalSelectedServices.delete(svc);
    const countEl = $("obs-svc-picker-count");
    if (countEl) {
      countEl.textContent = `${obsState.modalSelectedServices.size} service(s) selected`;
    }
  });

  $("btn-obs-clear-svc-picker")?.addEventListener("click", () => {
    obsState.modalSelectedServices.clear();
    renderSvcPickerChecklist();
  });

  $("btn-obs-save-services")?.addEventListener("click", async () => {
    const manualEl = /** @type {HTMLInputElement | null} */ ($("obs-svc-picker-manual"));
    const services = Array.from(obsState.modalSelectedServices);
    if (manualEl?.value.trim()) {
      for (const part of manualEl.value.split(",")) {
        if (part.trim()) services.push(part.trim());
      }
    }
    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({ serviceHealthServices: services }),
      });
      obsState.scope = res.scope;
      const modal = $("obs-svc-picker-modal");
      if (modal) modal.hidden = true;
      renderAll();
      if (hasServiceTargets()) {
        await triggerServiceHealthSweep();
      }
    } catch (err) {
      showObsBanner("err", err.message);
    }
  });

  for (const card of document.querySelectorAll("[data-obs-goto]")) {
    card.addEventListener("click", () => {
      const tabId = /** @type {HTMLElement} */ (card).dataset.obsGoto;
      if (tabId && typeof state.activateTab === "function") {
        state.activateTab(tabId);
      }
    });
  }

  $("form-obs-add-watch")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const nameEl = /** @type {HTMLInputElement | null} */ ($("obs-watch-name"));
    const kindEl = /** @type {HTMLSelectElement | null} */ ($("obs-watch-kind"));
    const scopeEl = /** @type {HTMLInputElement | null} */ ($("obs-watch-scope"));
    const repoEl = /** @type {HTMLInputElement | null} */ ($("obs-watch-repo"));
    const name = nameEl?.value.trim() || "";
    if (!name) return;
    try {
      const res = await apiJson("/api/observability/watchlist", {
        method: "PUT",
        body: JSON.stringify({
          name,
          kind: kindEl?.value || "k8s",
          scope: scopeEl?.value.trim() || "",
          repo: repoEl?.value.trim() || "",
          origin: "manual",
        }),
      });
      obsState.watchlist = res.watchlist || [];
      if (nameEl) nameEl.value = "";
      renderAll();
      showObsBanner("ok", `Added "${name}" to Watchlist Services.`);
    } catch (err) {
      showObsBanner("err", err.message);
    }
  });

  $("btn-obs-open-scope")?.addEventListener("click", () => {
    const orgInput = /** @type {HTMLInputElement | null} */ ($("obs-scope-org"));
    const intervalSel = /** @type {HTMLSelectElement | null} */ ($("obs-scope-interval"));
    const adaptiveEl = /** @type {HTMLInputElement | null} */ ($("obs-scope-adaptive"));
    const nsFilter = /** @type {HTMLInputElement | null} */ ($("obs-scope-ns-filter"));
    const projFilter = /** @type {HTMLInputElement | null} */ ($("obs-scope-proj-filter"));
    if (orgInput) orgInput.value = obsState.scope.org || "";
    if (intervalSel) intervalSel.value = String(obsState.scope.intervalSec || 300);
    if (adaptiveEl) adaptiveEl.checked = obsState.scope.adaptiveOnFiring === true;
    obsState.modalSelectedNs = new Set(obsState.scope.namespaces);
    obsState.modalSelectedProj = new Set(obsState.scope.gcpProjects);
    obsState.modalNsFilter = "";
    obsState.modalProjFilter = "";
    if (nsFilter) nsFilter.value = "";
    if (projFilter) projFilter.value = "";
    renderScopeModalChecklists();
    const envsEl = /** @type {HTMLTextAreaElement | null} */ ($("obs-scope-envs"));
    if (envsEl) envsEl.value = formatEnvRules(obsState.scope.environments);
    const envsStatus = $("obs-scope-envs-status");
    if (envsStatus) envsStatus.textContent = "";
    fillHttpFields(normalizeHttpMetrics(obsState.scope.httpMetrics));
    const httpStatus = $("obs-http-status");
    if (httpStatus) httpStatus.textContent = "";
    const modal = $("obs-scope-modal");
    if (modal) modal.hidden = false;
  });

  const presetEl = /** @type {HTMLSelectElement | null} */ ($("obs-http-preset"));
  if (presetEl) {
    for (const [key, preset] of Object.entries(HTTP_METRIC_PRESETS)) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = preset.label;
      presetEl.append(opt);
    }
    presetEl.addEventListener("change", () => {
      const preset = HTTP_METRIC_PRESETS[/** @type {keyof typeof HTTP_METRIC_PRESETS} */ (presetEl.value)];
      if (!preset) return;
      fillHttpFields(preset);
      const httpStatus = $("obs-http-status");
      if (httpStatus) httpStatus.textContent = `Filled from "${preset.label}"; check the names against your metrics, then save.`;
      presetEl.value = "";
    });
  }
  $("obs-http-joinBy")?.addEventListener("change", syncHttpJoinLabel);

  $("btn-obs-env-defaults")?.addEventListener("click", async () => {
    const envsEl = /** @type {HTMLTextAreaElement | null} */ ($("obs-scope-envs"));
    const envsStatus = $("obs-scope-envs-status");
    try {
      const res = await apiJson("/api/observability/config");
      if (envsEl) envsEl.value = formatEnvRules(res.defaultEnvironments);
      if (envsStatus) envsStatus.textContent = "Filled in; edit them to match your namespaces, then save.";
    } catch (err) {
      if (envsStatus) envsStatus.textContent = err.message;
    }
  });

  $("obs-scope-ns-filter")?.addEventListener("input", (ev) => {
    obsState.modalNsFilter = /** @type {HTMLInputElement} */ (ev.target).value;
    renderScopeModalChecklists();
  });

  $("obs-scope-proj-filter")?.addEventListener("input", (ev) => {
    obsState.modalProjFilter = /** @type {HTMLInputElement} */ (ev.target).value;
    renderScopeModalChecklists();
  });

  $("obs-scope-ns-list")?.addEventListener("change", (ev) => {
    const input = /** @type {HTMLInputElement | null} */ (ev.target);
    const ns = input?.dataset?.obsNs;
    if (!ns) return;
    if (input.checked) obsState.modalSelectedNs.add(ns);
    else obsState.modalSelectedNs.delete(ns);
  });

  $("obs-scope-proj-list")?.addEventListener("change", (ev) => {
    const input = /** @type {HTMLInputElement | null} */ (ev.target);
    const pid = input?.dataset?.obsProj;
    if (!pid) return;
    if (input.checked) obsState.modalSelectedProj.add(pid);
    else obsState.modalSelectedProj.delete(pid);
  });

  $("btn-obs-close-scope")?.addEventListener("click", () => {
    const modal = $("obs-scope-modal");
    if (modal) modal.hidden = true;
  });

  $("btn-obs-discover")?.addEventListener("click", () => {
    runScopeDiscovery();
  });

  $("btn-obs-save-scope")?.addEventListener("click", async () => {
    const orgInput = /** @type {HTMLInputElement | null} */ ($("obs-scope-org"));
    const intervalSel = /** @type {HTMLSelectElement | null} */ ($("obs-scope-interval"));
    const adaptiveEl = /** @type {HTMLInputElement | null} */ ($("obs-scope-adaptive"));
    const nsManual = /** @type {HTMLInputElement | null} */ ($("obs-scope-ns-manual"));
    const projManual = /** @type {HTMLInputElement | null} */ ($("obs-scope-proj-manual"));

    const namespaces = Array.from(obsState.modalSelectedNs);
    if (nsManual?.value.trim()) {
      for (const part of nsManual.value.split(",")) {
        if (part.trim()) namespaces.push(part.trim());
      }
    }

    const gcpProjects = Array.from(obsState.modalSelectedProj);
    if (projManual?.value.trim()) {
      for (const part of projManual.value.split(",")) {
        if (part.trim()) gcpProjects.push(part.trim());
      }
    }

    const envsEl = /** @type {HTMLTextAreaElement | null} */ ($("obs-scope-envs"));
    const envsStatus = $("obs-scope-envs-status");
    const parsedEnvs = parseEnvRules(envsEl?.value || "");
    if (parsedEnvs.errors.length > 0) {
      if (envsStatus) envsStatus.textContent = parsedEnvs.errors.join(" ");
      return;
    }
    const httpMetrics = readHttpFields();
    const httpErrors = validateHttpMetrics(httpMetrics);
    const httpStatus = $("obs-http-status");
    if (httpErrors.length > 0) {
      if (httpStatus) httpStatus.textContent = httpErrors.map((e) => e.message).join(" ");
      $(`obs-http-${httpErrors[0].field}`)?.focus();
      return;
    }

    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({
          org: orgInput?.value.trim() || "",
          intervalSec: Number(intervalSel?.value || 300),
          adaptiveOnFiring: adaptiveEl?.checked === true,
          namespaces,
          gcpProjects,
          environments: parsedEnvs.rules,
          httpMetrics,
        }),
      });
      obsState.scope = res.scope;
      window.dispatchEvent(new CustomEvent("xtack:obs-scope-changed", { detail: { scope: res.scope } }));
      if (nsManual) nsManual.value = "";
      if (projManual) projManual.value = "";
      const modal = $("obs-scope-modal");
      if (modal) modal.hidden = true;
      renderAll();
      await triggerObservabilitySweep();
    } catch (err) {
      const statusEl = $("obs-discover-status");
      if (statusEl) statusEl.textContent = err.message;
    }
  });

  document.body.addEventListener("click", async (ev) => {
    const target = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (ev.target)?.closest?.("[data-obs-action]")
    );
    if (!target) return;
    const action = target.dataset.obsAction;
    if (!action) return;

    if (action === "investigate") {
      prefillInvestigateForm({
        service: target.dataset.service || "",
        org: obsState.scope.org || "",
        symptom: target.dataset.symptom || "",
      });
      return;
    }

    if (action === "view-chat" && target.dataset.sessionId) {
      await loadChatSessions().catch(() => {});
      await selectChatSession(target.dataset.sessionId);
      if (typeof state.activateTab === "function") {
        state.activateTab("tab-chat");
      }
      return;
    }

    if (action === "watch") {
      const name = target.dataset.watchName || "";
      const kind = target.dataset.watchKind || "k8s";
      const scope = target.dataset.watchScope || "";
      if (!name) return;
      try {
        if (isWatchedName(name)) {
          const item = obsState.watchlist.find(
            (w) => String(w.name || "").toLowerCase() === name.toLowerCase()
          );
          const id = item?.id || `${kind}:${name}`.toLowerCase();
          const res = await apiJson(
            `/api/observability/watchlist/${encodeURIComponent(id)}`,
            { method: "DELETE" }
          );
          obsState.watchlist = res.watchlist || [];
        } else {
          const res = await apiJson("/api/observability/watchlist", {
            method: "PUT",
            body: JSON.stringify({ name, kind, scope, origin: "row toggle" }),
          });
          obsState.watchlist = res.watchlist || [];
        }
        renderAll();
      } catch (err) {
        showObsBanner("err", err.message);
      }
      return;
    }

    if (action === "remove-watch") {
      const id = target.dataset.watchId || "";
      if (!id) return;
      try {
        const res = await apiJson(
          `/api/observability/watchlist/${encodeURIComponent(id)}`,
          { method: "DELETE" }
        );
        obsState.watchlist = res.watchlist || [];
        renderAll();
      } catch (err) {
        showObsBanner("err", err.message);
      }
      return;
    }

    if (action === "mute" || action === "unmute" || action === "resolve") {
      const ruleId = target.dataset.ruleId || "";
      if (!ruleId) return;
      try {
        const snapshot = await apiJson(
          `/api/observability/rules/${encodeURIComponent(ruleId)}/action`,
          {
            method: "POST",
            body: JSON.stringify({ action }),
          }
        );
        applySnapshot(snapshot);
      } catch (err) {
        showObsBanner("err", err.message);
      }
    }
  });
}
