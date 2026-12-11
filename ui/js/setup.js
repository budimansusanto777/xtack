// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, formatDuration, renderKvRows, setResultBox } from "./util.js";
import { apiJson } from "./api.js";

export function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  const btn = $("theme-toggle");
  if (!btn) return;
  const label = isDark ? "Switch to light mode" : "Switch to dark mode";
  btn.setAttribute("aria-pressed", String(isDark));
  btn.setAttribute("aria-label", label);
  btn.title = label;
}

export function initTheme() {
  const saved = localStorage.getItem("xtack-ui-theme");
  const prefersDark =
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));

  $("theme-toggle")?.addEventListener("click", () => {
    const next =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    localStorage.setItem("xtack-ui-theme", next);

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const docAny = /** @type {any} */ (document);
    if (!reduced && typeof docAny.startViewTransition === "function") {
      docAny.startViewTransition(() => applyTheme(next));
    } else if (!reduced) {
      document.documentElement.classList.add("theme-transitioning");
      applyTheme(next);
      window.setTimeout(() => {
        document.documentElement.classList.remove("theme-transitioning");
      }, 240);
    } else {
      applyTheme(next);
    }
  });
}

export function initTabs() {
  const tabs = /** @type {HTMLElement[]} */ (Array.from(document.querySelectorAll('[role="tab"]')));
  const findTabById = (id) => (id ? tabs.find((t) => t.id === id) || null : null);

  const activate = (targetTab, focusTab = false, persist = true) => {
    for (const tab of tabs) {
      const active = tab === targetTab;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = $(tab.getAttribute("aria-controls"));
      panel.hidden = !active;
    }
    if (persist) {
      try {
        localStorage.setItem("xtack-active-tab", targetTab.id);
      } catch {
        // Ignore storage errors in private mode.
      }
      if (typeof history !== "undefined" && typeof history.replaceState === "function") {
        try {
          const nextHash = `#${targetTab.id}`;
          if (window.location.hash !== nextHash) {
            history.replaceState(null, "", nextHash);
          }
        } catch {
          // Ignore URL update errors.
        }
      }
    }
    window.dispatchEvent(
      new CustomEvent("xtack:tab-changed", {
        detail: {
          tabId: targetTab.id,
          panelId: targetTab.getAttribute("aria-controls"),
        },
      })
    );
    if (focusTab) targetTab.focus();
  };

  state.activateTab = (tabId) => {
    const target = $(tabId);
    if (target) activate(target, false);
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => activate(tab, false));
    tab.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(tab);
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        activate(tabs[(idx + 1) % tabs.length], true);
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        activate(tabs[(idx - 1 + tabs.length) % tabs.length], true);
      }
    });
  }

  let savedTabId = "";
  try {
    savedTabId = localStorage.getItem("xtack-active-tab") || "";
  } catch {
    // Ignore storage errors.
  }
  const hashTab = findTabById(window.location.hash.replace(/^#/, ""));
  const initialTab = hashTab || findTabById(savedTabId);
  if (initialTab) {
    activate(initialTab, false, !hashTab);
  }

  window.addEventListener("hashchange", () => {
    const nextTab = findTabById(window.location.hash.replace(/^#/, ""));
    if (nextTab) activate(nextTab, false, true);
  });
}

export function renderStatus(data) {
  state.status = data;
  const g = data.grafana;
  const cert = g.cert;

  const badgeMap = {
    valid: ["badge-ok", "VALID"],
    expiring: ["badge-warn", "EXPIRING SOON"],
    expired: ["badge-err", "EXPIRED"],
    missing: ["badge-err", "MISSING"],
    error: ["badge-err", "ERROR"],
  };
  const [certCls, certLabel] = badgeMap[cert.state] || [
    "badge-neutral",
    "UNKNOWN",
  ];
  const certBadge = $("cert-badge");
  certBadge.className = `badge ${certCls}`;
  certBadge.textContent = certLabel;

  const certRows = [
    ["URL", g.url || "Not configured"],
    ["Valid Until", cert.validTo ? `${cert.validTo} (${formatDuration(cert.remainingMinutes)})` : cert.error || "-"],
    ["Subject", cert.subject || "-"],
    ["Certificate", cert.certPath || "Not set"],
    ["Private Key", g.keyPath ? `${g.keyPath} (${g.keyExists ? "present" : "missing"})` : "Not set"],
  ];
  renderKvRows($("cert-details"), certRows);

  const phab = data.phabricator;
  const phabBadge = $("phab-badge");
  phabBadge.className = `badge ${phab.configured ? "badge-ok" : "badge-err"}`;
  phabBadge.textContent = phab.configured ? "CONFIGURED" : "NOT CONFIGURED";
  const phabRows = [
    ["API URL", phab.apiUrl || "-"],
    ["Token", phab.tokenPrefix ? `${phab.tokenPrefix}...` : phab.error || "Missing"],
  ];
  if (phab.certPath) {
    const c = phab.cert;
    const certSummary =
      c && c.validTo
        ? `${c.state.toUpperCase()} until ${c.validTo} (${formatDuration(c.remainingMinutes)})`
        : `${c ? c.state.toUpperCase() : "UNKNOWN"}: ${c?.error || phab.certPath}`;
    phabRows.push(["Client Cert", certSummary]);
  }
  renderKvRows($("phab-details"), phabRows);

  const gh = data.github || {
    installed: false,
    authenticated: false,
    host: null,
    account: null,
    protocol: null,
    scopes: [],
    error: "Status unavailable.",
  };
  const ghBadge = $("gh-badge");
  ghBadge.className = `badge ${gh.authenticated ? "badge-ok" : "badge-err"}`;
  ghBadge.textContent = !gh.installed
    ? "MISSING CLI"
    : gh.authenticated
    ? "AUTHENTICATED"
    : "NOT LOGGED IN";
  const ghRows = [
    ["CLI", gh.installed ? "gh available in PATH" : "Not found in PATH"],
    [
      "Account",
      gh.authenticated
        ? gh.account || "Active"
        : "Not logged in (run gh auth login)",
    ],
  ];
  if (gh.authenticated) {
    ghRows.push(["Host", gh.host || "github.com"]);
    ghRows.push(["Protocol", gh.protocol || "-"]);
    ghRows.push([
      "Scopes",
      Array.isArray(gh.scopes) && gh.scopes.length > 0
        ? gh.scopes.join(", ")
        : "-",
    ]);
  } else if (gh.error) {
    ghRows.push(["Detail", gh.error]);
  }
  renderKvRows($("gh-details"), ghRows);

  const gcp = data.gcp || {
    configured: false,
    source: null,
    credentialPath: null,
    account: null,
    projectId: null,
    error: "Status unavailable.",
  };
  const gcpBadge = $("gcp-badge");
  gcpBadge.className = `badge ${gcp.configured ? "badge-ok" : "badge-err"}`;
  gcpBadge.textContent = gcp.configured ? "CONFIGURED" : "NOT CONFIGURED";
  const gcpRows = [
    ["Source", gcp.source || "Missing ADC / Service Account"],
    ["Account", gcp.account || "-"],
    ["Default Project", gcp.projectId || "-"],
  ];
  if (gcp.credentialPath) {
    gcpRows.push(["Credential File", gcp.credentialPath]);
  }
  if (!gcp.configured && gcp.error) {
    gcpRows.push(["Detail", gcp.error]);
  }
  renderKvRows($("gcp-details"), gcpRows);

  const plugin = data.plugin || {
    ready: false,
    installDir: "-",
    linked: [],
    missingLinks: [],
    builtPackages: [],
    missingBuilds: [],
    registeredServers: [],
    missingServers: [],
  };
  const pluginBadge = $("plugin-badge");
  pluginBadge.className = `badge ${plugin.ready ? "badge-ok" : "badge-warn"}`;
  pluginBadge.textContent = plugin.ready ? "SYNCED" : "NEEDS SYNC";
  const pluginRows = [
    ["Install Dir", plugin.installDir || "-"],
    [
      "Symlinks",
      plugin.missingLinks?.length
        ? `Missing: ${plugin.missingLinks.join(", ")}`
        : `All ${plugin.linked?.length || 0} linked`,
    ],
    [
      "MCP Builds",
      plugin.missingBuilds?.length
        ? `Missing dist: ${plugin.missingBuilds.join(", ")}`
        : `${(plugin.builtPackages || []).join(", ")} ready`,
    ],
    [
      "Registered MCPs",
      plugin.missingServers?.length
        ? `Missing: ${plugin.missingServers.join(", ")}`
        : `${(plugin.registeredServers || []).join(", ")}`,
    ],
  ];
  renderKvRows($("plugin-details"), pluginRows);

  $("mcp-config-path").textContent = g.mcpConfigPath;
  $("config-file-badge").textContent = g.mcpConfigExists ? "Local file found" : "Will create on save";
  // Refresh and Plugin Sync re-render status; keep Grafana form edits not yet saved.
  if (!state.dirtyGrafanaConfig) {
    $("cfg-url").value = g.url || "";
    $("cfg-cert").value = g.certPath || "";
    $("cfg-key").value = g.keyPath || "";
    $("cfg-ca").value = g.caPath || "";
    $("cfg-org").value = g.defaultOrg || "";
  }
  $("exports-preview").textContent =
    g.exportsText || "# Save or configure Grafana settings to generate exports.";

  const readiness = [
    {
      name: "Grafana",
      ok: cert.state === "valid" || cert.state === "expiring",
      dot:
        cert.state === "valid"
          ? "dot-ok"
          : cert.state === "expiring"
          ? "dot-warn"
          : "dot-err",
    },
    {
      name: "Phabricator",
      ok: Boolean(phab.configured),
      dot: phab.configured ? "dot-ok" : "dot-err",
    },
    {
      name: "GitHub",
      ok: Boolean(gh.authenticated),
      dot: gh.authenticated ? "dot-ok" : "dot-err",
    },
    {
      name: "GCP",
      ok: Boolean(gcp.configured),
      dot: gcp.configured ? "dot-ok" : "dot-err",
    },
    {
      name: "Plugin",
      ok: Boolean(plugin.ready),
      dot: plugin.ready ? "dot-ok" : "dot-warn",
    },
  ];
  const readyCount = readiness.filter((item) => item.ok).length;
  $("readiness-pills").innerHTML = readiness
    .map(
      (item) =>
        `<span class="service-pill"><span class="dot ${item.dot}" aria-hidden="true"></span><span>${escapeHtml(
          item.name
        )}</span></span>`
    )
    .join("");

  const healthBadge = $("nav-health-badge");
  healthBadge.textContent = `${readyCount}/5`;
  healthBadge.className = `badge ${
    readyCount === 5 ? "badge-ok" : readyCount >= 3 ? "badge-warn" : "badge-err"
  } num`;

  const overallBadge = $("setup-overall-badge");
  overallBadge.textContent = `${readyCount} OF 5 READY`;
  overallBadge.className = `badge ${
    readyCount === 5 ? "badge-ok" : readyCount >= 3 ? "badge-warn" : "badge-err"
  }`;

  const missingNames = readiness
    .filter((item) => !item.ok)
    .map((item) => item.name);
  $("sidebar-summary-title").textContent =
    readyCount === 5 ? "All integrations ready" : `${readyCount}/5 checks ready`;
  $("sidebar-summary-sub").textContent =
    missingNames.length === 0
      ? "Local config and plugin synced"
      : `Needs attention: ${missingNames.join(", ")}`;

  if (!state.drawerInitialized) {
    $("grafana-config-drawer").open = !g.configured;
    state.drawerInitialized = true;
  }

  renderSkillsBar(data.skills || []);
}

export const SKILL_USAGE_HINTS = {
  "xtack-god-mode": {
    usage: "/xtack-god-mode <request | Txxxx | #N>",
    example: "/xtack-god-mode T12345 or /xtack-god-mode fix webhook timeout org=payments",
  },
  "xtack-investigate": {
    usage: "/xtack-investigate <symptom | Txxxx | ticket.md> [org=] [since=]",
    example: "/xtack-investigate checkout 500 org=payments since=2h",
  },
  "xtack-post-deploy": {
    usage: "/xtack-post-deploy service=<name> old=<ver> new=<ver> [window=30m] [env=prod] [org=] [query=]",
    example: "/xtack-post-deploy service=orders-api old=v2.4.18 new=v2.4.19 window=30m env=prod",
  },
  "xtack-explain": {
    usage: "/xtack-explain <file, symbol, or question>",
    example: "/xtack-explain how Grafana mTLS reload works",
  },
  "xtack-review-pr": {
    usage: "/xtack-review-pr <Dxxxx | owner/repo#N | URL> [--level=high,medium,low]",
    example: "/xtack-review-pr D182539 or /xtack-review-pr owner/repo#123",
  },
  "xtack-review-tdd": {
    usage: "/xtack-review-tdd <path/to/doc.md | Txxxx>",
    example: "/xtack-review-tdd docs/rfc-billing.md",
  },
  "xtack-verify": {
    usage: "/xtack-verify [--deep]",
    example: "/xtack-verify or /xtack-verify --deep",
  },
  "xtack-ship": {
    usage: "/xtack-ship",
    example: "/xtack-ship (runs verify, drafts PR/Diff, asks confirmation)",
  },
  "xtack-create-ticket": {
    usage: "/xtack-create-ticket <context | ticket-*.md>",
    example: "/xtack-create-ticket ticket-webhook-timeout.md",
  },
  "xtack-deslop": {
    usage: "/xtack-deslop [path]",
    example: "/xtack-deslop ui/app.js or /xtack-deslop",
  },
};

export function renderSkillsBar(skills) {
  const bar = $("skills-bar");
  if (skills.length === 0) {
    bar.innerHTML = `<p class="state-msg pad-msg">No skills found.</p>`;
    return;
  }
  bar.innerHTML = "";
  for (const skill of skills) {
    const hint = SKILL_USAGE_HINTS[skill.name] || {
      usage: skill.command,
      example: skill.command,
    };
    const cleanDesc = String(skill.description || "")
      .replace(/\s*\(e\.g\.,[^)]+\)/g, "")
      .trim();

    const row = document.createElement("div");
    row.className = "skill-row";

    const cmdWrap = document.createElement("div");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "skill-cmd-btn";
    btn.title = `Click to copy ${skill.command}`;
    btn.textContent = skill.command;
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(skill.command);
        $("skills-copy-status").textContent = `Copied ${skill.command}`;
      } catch {
        $("skills-copy-status").textContent = `Command: ${skill.command}`;
      }
    });
    cmdWrap.appendChild(btn);

    const descEl = document.createElement("p");
    descEl.className = "skill-desc";
    descEl.textContent = cleanDesc || "Run this command in agent chat.";

    const usageCol = document.createElement("div");
    usageCol.className = "skill-usage-col";
    usageCol.innerHTML = `<code class="skill-usage">${escapeHtml(
      hint.usage
    )}</code><p class="skill-example">Example: <span class="mono">${escapeHtml(
      hint.example
    )}</span></p>`;

    row.append(cmdWrap, descEl, usageCol);
    bar.appendChild(row);
  }
}

export async function loadStatus() {
  const data = await apiJson("/api/status");
  renderStatus(data);
  return data;
}

export async function loadGrafanaInspect() {
  const org = $("inspect-org").value;
  const query = $("inspect-query").value.trim();
  const statusBox = $("grafana-inspect-status");
  const alertsList = $("grafana-alerts-list");
  const dashList = $("grafana-dashboards-list");

  setResultBox(statusBox, "info", "Loading Grafana organizations, alerts, and dashboards...");
  try {
    const params = new URLSearchParams();
    if (org) params.set("org", org);
    if (query) params.set("query", query);
    const data = await apiJson(`/api/grafana/inspect?${params.toString()}`);

    const select = $("inspect-org");
    const prev = select.value;
    select.innerHTML = `<option value="">Default org</option>`;
    for (const o of data.orgs || []) {
      const opt = document.createElement("option");
      opt.value = String(o.orgId);
      opt.textContent = `${o.name} (${o.orgId})`;
      select.appendChild(opt);
    }
    select.value = prev;

    const alerts = data.alerts || [];
    if (alerts.length === 0) {
      alertsList.innerHTML = `<p class="state-msg">No alerts returned for this organization.</p>`;
    } else {
      alertsList.innerHTML = alerts
        .map((a) => {
          const cls =
            a.state === "alerting"
              ? "badge-err"
              : a.state === "ok"
              ? "badge-ok"
              : "badge-neutral";
          return `<div class="list-row"><div class="list-row-main"><div class="list-row-title">${escapeHtml(
            a.name || "Unnamed alert"
          )}</div><div class="list-row-sub mono">${escapeHtml(
            a.dashboardUid || ""
          )}</div></div><span class="badge ${cls}">${escapeHtml(
            (a.state || "unknown").toUpperCase()
          )}</span></div>`;
        })
        .join("");
    }

    const baseUrl = state.status?.grafana?.url || "";
    const dashboards = data.dashboards || [];
    if (dashboards.length === 0) {
      dashList.innerHTML = `<p class="state-msg">No dashboards matched.</p>`;
    } else {
      dashList.innerHTML = dashboards
        .map((d) => {
          const href = baseUrl && d.url ? `${baseUrl}${d.url}` : null;
          const titleHtml = href
            ? `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(
                d.title || d.uid
              )}</a>`
            : escapeHtml(d.title || d.uid);
          return `<div class="list-row"><div class="list-row-main"><div class="list-row-title">${titleHtml}</div><div class="list-row-sub">${escapeHtml(
            d.folderTitle || "General"
          )}</div></div><span class="badge badge-neutral mono">${escapeHtml(
            d.uid || ""
          )}</span></div>`;
        })
        .join("");
    }
    statusBox.hidden = true;
  } catch (err) {
    setResultBox(statusBox, "err", err.message);
  }
}
