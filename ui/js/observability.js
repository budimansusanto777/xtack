// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, setResultBox } from "./util.js";
import { CSRF_HEADER, apiJson } from "./api.js";
import { getPrimaryProjectDir } from "./projects.js";
import { loadChatSessions, selectChatSession } from "./chat.js";
import {
  buildInvestigatePrompt,
  pickPostDeployPreset,
  prefillInvestigateForm,
} from "./post-deploy.js";

const OBS_LIVE_TABS = new Set([
  "tab-obs-rules",
  "tab-obs-kube",
  "tab-obs-pubsub",
  "tab-obs-sqlredis",
  "tab-obs-watchlist",
]);

const OBS_TITLES = {
  "tab-obs-rules": "Rule Triggers",
  "tab-obs-kube": "Kube Events",
  "tab-obs-pubsub": "Pub/Sub",
  "tab-obs-sqlredis": "SQL & Redis",
  "tab-obs-watchlist": "Watchlist Services",
};

const obsState = {
  sweepNumber: 0,
  lastSweepAt: /** @type {string | null} */ (null),
  scope: {
    org: "",
    namespaces: /** @type {string[]} */ ([]),
    gcpProjects: /** @type {string[]} */ ([]),
    watchlistOnly: false,
    intervalSec: 300,
    adaptiveOnFiring: false,
    autoTriggerAi: false,
  },
  watchlist: /** @type {any[]} */ ([]),
  rules: /** @type {any[]} */ ([]),
  kubeEvents: /** @type {any[]} */ ([]),
  pubsub: /** @type {any[]} */ ([]),
  sql: /** @type {any[]} */ ([]),
  redis: /** @type {any[]} */ ([]),
  errors: /** @type {string[]} */ ([]),
  discoveredNamespaces: /** @type {string[]} */ ([]),
  discoveredProjects: /** @type {any[]} */ ([]),
  modalSelectedNs: new Set(),
  modalSelectedProj: new Set(),
  modalNsFilter: "",
  modalProjFilter: "",
  paused: false,
  sweeping: false,
  countdownSec: 300,
  kubeFilter: "ALL",
  kubeSearch: "",
  pubsubAlertOnly: false,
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

function syncChromeVisibility(tabId) {
  const chrome = $("obs-shared-chrome");
  if (!chrome) return;
  const visible = OBS_LIVE_TABS.has(tabId);
  chrome.hidden = !visible;
  if (visible && $("obs-page-title")) {
    $("obs-page-title").textContent = OBS_TITLES[tabId] || "Observability";
  }
}

function formatCountdown(sec) {
  const clamped = Math.max(0, Math.trunc(sec));
  const mm = String(Math.floor(clamped / 60)).padStart(2, "0");
  const ss = String(clamped % 60).padStart(2, "0");
  return `Next in ${mm}:${ss}`;
}

function renderScopeAndHeader() {
  const counterEl = $("obs-sweep-counter");
  if (counterEl) counterEl.textContent = `Sweep #${obsState.sweepNumber}`;

  const countdownEl = $("obs-sweep-countdown");
  if (countdownEl) {
    countdownEl.textContent = !hasActiveScope()
      ? "No scope"
      : obsState.paused
      ? "Paused"
      : obsState.sweeping
      ? "Sweeping..."
      : formatCountdown(obsState.countdownSec);
  }

  const pauseBtn = $("btn-obs-pause");
  if (pauseBtn) pauseBtn.textContent = obsState.paused ? "Resume" : "Pause";

  const sweepBtn = /** @type {HTMLButtonElement | null} */ ($("btn-obs-sweep-now"));
  if (sweepBtn) sweepBtn.disabled = obsState.sweeping;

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
    $("obs-kpi-rules-sub").textContent = `${invCount} investigating · ${mutedCount} muted`;
  }

  const modeEl = $("obs-sweep-mode");
  if (modeEl) {
    if (obsState.paused) {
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
  const okCount = scoped.filter((r) => r.state === "OK").length;
  const okLabelEl = $("obs-show-ok-label");
  if (okLabelEl) okLabelEl.textContent = `Show OK (${okCount})`;
  const rows = obsState.showOkRules
    ? scoped
    : scoped.filter((r) => r.state !== "OK");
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
        <td><span class="${ruleStateBadgeClass(r.state)}">${escapeHtml(r.state)}</span></td>
        <td>${formatSinceCell(r.firingSince)}</td>
        <td>
          <div class="mono"><strong>${escapeHtml(r.service)}</strong></div>
          <div class="helper-text">${escapeHtml(r.ruleText)}</div>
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
        r.symptom || r.ruleText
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

function renderKubeTable() {
  for (const pill of document.querySelectorAll("#obs-kube-pills .obs-pill")) {
    const active = /** @type {HTMLElement} */ (pill).dataset.kubeFilter === obsState.kubeFilter;
    pill.classList.toggle("is-active", active);
  }
  const tbody = $("obs-tbody-kube");
  if (!tbody) return;
  const q = obsState.kubeSearch.trim().toLowerCase();
  const rows = obsState.kubeEvents.filter((k) => {
    if (!passesWatchlistFilter(k)) return false;
    if (obsState.kubeFilter !== "ALL" && k.kind !== obsState.kubeFilter) return false;
    if (
      q &&
      !`${k.namespace} ${k.workload} ${k.pod} ${k.details}`.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  if (rows.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="helper-text">No Kubernetes events match current filter or scope.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((k) => {
      const exploreLink = k.exploreUrl
        ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(
            k.exploreUrl
          )}" target="_blank" rel="noopener noreferrer">Explore</a>`
        : "";
      return `<tr>
        <td class="obs-nowrap">${formatSinceCell(k.eventTime)}</td>
        <td><span class="${ruleStateBadgeClass(k.kind)}">${escapeHtml(k.kind)}</span></td>
        <td class="mono">${escapeHtml(k.namespace)}</td>
        <td class="mono"><strong>${escapeHtml(k.workload)}</strong></td>
        <td class="mono">${escapeHtml(k.pod || "-")}</td>
        <td>${escapeHtml(k.details)}</td>
        <td class="obs-right">
          <div class="obs-actions">
            ${watchButtonHtml(k.workload, "k8s", k.namespace)}
            ${exploreLink}
            <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
              k.workload
            )}" data-symptom="${escapeHtml(k.details)}">Investigate</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

function renderPubsubTable() {
  const tbody = $("obs-tbody-pubsub");
  if (!tbody) return;
  const rows = obsState.pubsub.filter((s) => {
    if (!passesWatchlistFilter(s)) return false;
    if (
      obsState.pubsubAlertOnly &&
      s.status !== "RISING" &&
      Number(s.undelivered || 0) < 5000
    ) {
      return false;
    }
    return true;
  });

  if (rows.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="helper-text">No Pub/Sub subscriptions match current filter or scope.</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map((s) => {
      const trendStr = Array.isArray(s.trend) && s.trend.length > 0
        ? s.trend.map((n) => Number(n).toLocaleString()).join(" -> ")
        : "-";
      return `<tr>
        <td class="mono"><strong>${escapeHtml(s.subscription)}</strong></td>
        <td class="mono">${escapeHtml(s.project)}</td>
        <td class="obs-right mono num">${Number(s.undelivered || 0).toLocaleString()}</td>
        <td class="mono">${escapeHtml(trendStr)}</td>
        <td class="mono num">${Number(s.oldestUnackedSec || 0)}s</td>
        <td><span class="${ruleStateBadgeClass(s.status)}">${escapeHtml(s.status || "OK")}</span></td>
        <td class="obs-right">
          <div class="obs-actions">
            ${watchButtonHtml(s.subscription, "pubsub", s.project)}
            <button type="button" class="btn btn-primary btn-sm" data-obs-action="investigate" data-service="${escapeHtml(
              s.subscription
            )}" data-symptom="${escapeHtml(
        `Pub/Sub ${s.subscription} in ${s.project}: ${s.undelivered} undelivered, oldest ${s.oldestUnackedSec}s (${s.status})`
      )}">Investigate</button>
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
  renderKubeTable();
  renderPubsubTable();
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
  if (snapshot.scope) obsState.scope = snapshot.scope;
  if (Array.isArray(snapshot.watchlist)) obsState.watchlist = snapshot.watchlist;
  if (Array.isArray(snapshot.rules)) obsState.rules = snapshot.rules;
  if (Array.isArray(snapshot.kubeEvents)) obsState.kubeEvents = snapshot.kubeEvents;
  if (Array.isArray(snapshot.pubsub)) obsState.pubsub = snapshot.pubsub;
  if (Array.isArray(snapshot.sql)) obsState.sql = snapshot.sql;
  if (Array.isArray(snapshot.redis)) obsState.redis = snapshot.redis;
  if (Array.isArray(snapshot.errors)) obsState.errors = snapshot.errors;
  renderAll();
  if (obsState.errors.length > 0) {
    showObsBanner("warn", summarizeSweepErrors(obsState.errors));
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
        symptom: rule.symptom || rule.ruleText,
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

export async function loadObservabilityState() {
  try {
    const snapshot = await apiJson("/api/observability/state");
    applySnapshot(snapshot);
    obsState.countdownSec = currentIntervalSec();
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
    if (obsState.paused || obsState.sweeping || !hasActiveScope()) return;
    obsState.countdownSec -= 1;
    if (obsState.countdownSec <= 0) {
      triggerObservabilitySweep();
    } else {
      const countdownEl = $("obs-sweep-countdown");
      if (countdownEl) countdownEl.textContent = formatCountdown(obsState.countdownSec);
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
    triggerObservabilitySweep();
  });

  $("btn-obs-pause")?.addEventListener("click", () => {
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

  $("obs-toggle-pubsub-alert")?.addEventListener("change", (ev) => {
    obsState.pubsubAlertOnly = /** @type {HTMLInputElement} */ (ev.target).checked;
    renderPubsubTable();
  });

  $("obs-toggle-show-ok")?.addEventListener("change", (ev) => {
    obsState.showOkRules = /** @type {HTMLInputElement} */ (ev.target).checked;
    renderRulesTable();
  });

  $("obs-kube-search")?.addEventListener("input", (ev) => {
    obsState.kubeSearch = /** @type {HTMLInputElement} */ (ev.target).value;
    renderKubeTable();
  });

  for (const pill of document.querySelectorAll("#obs-kube-pills .obs-pill")) {
    pill.addEventListener("click", () => {
      obsState.kubeFilter =
        /** @type {HTMLElement} */ (pill).dataset.kubeFilter || "ALL";
      renderKubeTable();
    });
  }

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
    const modal = $("obs-scope-modal");
    if (modal) modal.hidden = false;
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

    try {
      const res = await apiJson("/api/observability/config", {
        method: "PUT",
        body: JSON.stringify({
          org: orgInput?.value.trim() || "",
          intervalSec: Number(intervalSel?.value || 300),
          adaptiveOnFiring: adaptiveEl?.checked === true,
          namespaces,
          gcpProjects,
        }),
      });
      obsState.scope = res.scope;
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
