const EM_PRESET = `# Reviewer Persona (Engineering Manager)

- **Voice**: pragmatic Engineering Manager focused on delivery risk, scope discipline, operational readiness, and mentoring.
- **Style**: direct and constructive; flag scope creep, missing rollout or monitoring plans, and ownership gaps while keeping technical blockers sharp.
- **Priority**: safe delivery, clear maintainability, and actionable feedback teammates can resolve quickly.
`;

const state = {
  status: null,
  roles: [],
  selectedRole: null,
  dirtyPersona: false,
  tickets: [],
  selectedTicket: null,
  reviews: [],
  currentReview: null,
  visibleLevels: new Set(["high", "medium", "low"]),
  expandedFindings: new Set(),
  drawerInitialized: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderSafeMarkdown(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  const html = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      html.push(`<h${level}>${escapeHtml(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = trimmed.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${formatInline(bullet[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${formatInline(trimmed)}</p>`);
  }
  closeList();
  return html.join("\n");
}

function formatInline(text) {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || `Request failed with HTTP ${res.status}`);
  }
  return data;
}

function setResultBox(el, kind, message) {
  el.hidden = false;
  el.className = `result-box ${kind}`;
  el.textContent = message;
}

function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  const btn = $("theme-toggle");
  btn.textContent = isDark ? "Light mode" : "Dark mode";
  btn.setAttribute("aria-pressed", String(isDark));
}

function initTheme() {
  const saved = localStorage.getItem("xtack-ui-theme");
  const prefersDark =
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));

  $("theme-toggle").addEventListener("click", () => {
    const next =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    localStorage.setItem("xtack-ui-theme", next);
    applyTheme(next);
  });
}

function initTabs() {
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const activate = (targetTab, focusTab = false) => {
    for (const tab of tabs) {
      const active = tab === targetTab;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = $(tab.getAttribute("aria-controls"));
      panel.hidden = !active;
    }
    if (focusTab) targetTab.focus();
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
}

function formatDuration(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "-";
  if (minutes <= 0) return `Expired ${Math.abs(minutes)}m ago`;
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hrs > 0 ? `${hrs}h ${mins}m remaining` : `${mins}m remaining`;
}

function renderKvRows(el, rows) {
  el.innerHTML = rows
    .map(([k, v]) => {
      const valStr = String(v ?? "");
      const wide =
        k === "Detail" || k === "Credential File" || valStr.length > 52;
      return `<div class="${wide ? "kv-cell kv-cell-wide" : "kv-cell"}"><dt>${escapeHtml(
        k
      )}</dt><dd class="mono">${escapeHtml(valStr)}</dd></div>`;
    })
    .join("");
}

function renderStatus(data) {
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
  $("cfg-url").value = g.url || "";
  $("cfg-cert").value = g.certPath || "";
  $("cfg-key").value = g.keyPath || "";
  $("cfg-ca").value = g.caPath || "";
  $("cfg-org").value = g.defaultOrg || "";
  $("exports-preview").textContent =
    g.exportsText || "# Save or configure Grafana settings to generate exports.";

  if (!$("workspace-dir").value) {
    $("workspace-dir").value = data.defaultWorkspaceDir || data.repoDir;
  }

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

const SKILL_USAGE_HINTS = {
  "xtack-god-mode": {
    usage: "/xtack-god-mode <request | Txxxx | #N>",
    example: "/xtack-god-mode T12345 or /xtack-god-mode fix webhook timeout org=payments",
  },
  "xtack-investigate": {
    usage: "/xtack-investigate <symptom | Txxxx | ticket.md> [org=] [since=]",
    example: "/xtack-investigate checkout 500 org=payments since=2h",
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

function renderSkillsBar(skills) {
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

function renderRolesList() {
  const list = $("roles-list");
  $("roles-count-badge").textContent = String(state.roles.length);
  if (state.roles.length === 0) {
    list.innerHTML = `<p class="state-msg">No roles found in agents/.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const role of state.roles) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    const isSelected = state.selectedRole === role.name;
    btn.setAttribute("aria-selected", String(isSelected));
    btn.innerHTML = `<span>${escapeHtml(role.name)}</span><span class="badge ${
      role.hasOverride ? "badge-warn" : "badge-neutral"
    }">${role.hasOverride ? "Override" : "Default"}</span>`;
    btn.addEventListener("click", () => selectRole(role.name));
    list.appendChild(btn);
  }
}

function selectRole(roleName) {
  const role = state.roles.find((r) => r.name === roleName);
  if (!role) return;
  state.selectedRole = role.name;
  state.dirtyPersona = false;
  $("persona-dirty-badge").hidden = true;
  $("persona-save-result").hidden = true;

  $("role-title").textContent = role.name;
  $("role-desc").textContent = role.description;
  $("role-contract").textContent = role.contract;

  const sourceBadge = $("role-source-badge");
  sourceBadge.className = `badge ${role.hasOverride ? "badge-warn" : "badge-neutral"}`;
  sourceBadge.textContent = role.hasOverride ? "LOCAL OVERRIDE" : "DEFAULT";

  $("persona-editor").value = role.hasOverride
    ? role.localPersona
    : role.defaultPersona;
  $("btn-reset-persona").disabled = !role.hasOverride;
  $("btn-em-preset").hidden = role.name !== "reviewer";
  renderRolesList();
}

async function loadStatus() {
  const data = await apiJson("/api/status");
  renderStatus(data);
  return data;
}

async function loadRoles() {
  const data = await apiJson("/api/roles");
  state.roles = data.roles || [];
  renderRolesList();
  if (state.roles.length > 0) {
    const keep =
      state.selectedRole &&
      state.roles.some((r) => r.name === state.selectedRole)
        ? state.selectedRole
        : state.roles[0].name;
    selectRole(keep);
  }
}

async function loadTickets() {
  const dir = $("workspace-dir").value.trim();
  const list = $("tickets-list");
  list.innerHTML = `<p class="state-msg">Scanning workspace...</p>`;
  try {
    const data = await apiJson(
      `/api/tickets?dir=${encodeURIComponent(dir)}`
    );
    state.tickets = data.tickets || [];
    $("nav-tickets-badge").textContent = String(state.tickets.length);
    if (state.tickets.length === 0) {
      list.innerHTML = `<p class="state-msg">No ticket-*.md or ticket_*.md files in ${escapeHtml(
        data.dir
      )}. Run /xtack-god-mode or /xtack-create-ticket in your repo to create one.</p>`;
      $("ticket-preview-wrap").hidden = true;
      return;
    }
    list.innerHTML = "";
    for (const item of state.tickets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "list-row list-row-btn";
      btn.setAttribute(
        "aria-current",
        String(state.selectedTicket === item.name)
      );
      btn.innerHTML = `<div class="list-row-main"><div class="list-row-title mono">${escapeHtml(
        item.name
      )}</div><div class="list-row-sub">${escapeHtml(item.mtimeIso)}</div></div><span class="badge badge-neutral">${item.size} B</span>`;
      btn.addEventListener("click", () => loadTicketFile(data.dir, item.name));
      list.appendChild(btn);
    }
  } catch (err) {
    list.innerHTML = `<p class="state-msg">${escapeHtml(err.message)}</p>`;
  }
}

async function loadTicketFile(dir, name) {
  state.selectedTicket = name;
  const data = await apiJson(
    `/api/tickets/file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(
      name
    )}`
  );
  $("ticket-preview-wrap").hidden = false;
  $("ticket-preview-title").textContent = data.name;
  $("ticket-preview-meta").textContent = data.mtimeIso;
  $("ticket-preview-body").innerHTML = renderSafeMarkdown(data.content);
  await loadTickets();
}

async function loadGrafanaInspect() {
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

function wireEvents() {
  $("btn-refresh-status").addEventListener("click", () => {
    loadStatus().catch((err) =>
      setResultBox($("grafana-test-result"), "err", err.message)
    );
  });

  $("btn-test-grafana").addEventListener("click", async () => {
    const box = $("grafana-test-result");
    setResultBox(box, "info", "Testing Grafana connection...");
    try {
      const payload = {
        GRAFANA_URL: $("cfg-url").value.trim(),
        GRAFANA_CERT_PATH: $("cfg-cert").value.trim(),
        GRAFANA_KEY_PATH: $("cfg-key").value.trim(),
        GRAFANA_CA_PATH: $("cfg-ca").value.trim(),
        GRAFANA_TOKEN: $("cfg-token").value.trim(),
        GRAFANA_ORG: $("cfg-org").value.trim(),
      };
      const res = await apiJson("/api/test/grafana", {
        method: "POST",
        body: JSON.stringify(payload.GRAFANA_URL ? payload : {}),
      });
      if (!res.ok) {
        setResultBox(box, "err", res.error || "Grafana connection failed.");
        return;
      }
      const summary = (res.orgs || [])
        .map((o) => `${o.name} (${o.orgId}): ${o.datasourceCount} datasources`)
        .join("; ");
      setResultBox(box, "ok", `Connected. Orgs: ${summary || "none"}`);
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-test-phab").addEventListener("click", async () => {
    const box = $("phab-test-result");
    setResultBox(box, "info", "Testing Phabricator Conduit connection...");
    try {
      const res = await apiJson("/api/test/phabricator", {
        method: "POST",
        body: "{}",
      });
      if (!res.ok) {
        setResultBox(
          box,
          "err",
          `Connection failed (check VPN if required): ${res.error}`
        );
        return;
      }
      setResultBox(
        box,
        "ok",
        `Connected as ${res.user?.userName || "user"} (${res.apiUrl})`
      );
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-test-gh").addEventListener("click", async () => {
    const box = $("gh-test-result");
    setResultBox(box, "info", "Testing GitHub CLI connection...");
    try {
      const res = await apiJson("/api/test/github", {
        method: "POST",
        body: "{}",
      });
      if (!res.ok) {
        setResultBox(box, "err", res.error || "GitHub connection failed.");
        return;
      }
      const login = res.user?.login || "user";
      const displayName = res.user?.name ? ` (${res.user.name})` : "";
      setResultBox(box, "ok", `Connected as @${login}${displayName}`);
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-test-gcp").addEventListener("click", async () => {
    const box = $("gcp-test-result");
    setResultBox(box, "info", "Testing Google Cloud ADC connection...");
    try {
      const res = await apiJson("/api/test/gcp", {
        method: "POST",
        body: "{}",
      });
      if (!res.ok) {
        setResultBox(box, "err", res.error || "GCP connection failed.");
        return;
      }
      const names = (res.projects || []).map((p) => p.projectId).filter(Boolean);
      setResultBox(
        box,
        "ok",
        `Connected. Projects (${names.length}): ${names.join(", ") || "none returned"}`
      );
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  async function copyCommand(command, box) {
    try {
      await navigator.clipboard.writeText(command);
      setResultBox(box, "ok", `Copied to clipboard: ${command}`);
    } catch {
      setResultBox(box, "info", `Run in terminal: ${command}`);
    }
  }

  $("btn-copy-gh-login").addEventListener("click", () =>
    copyCommand("gh auth login", $("gh-test-result"))
  );

  $("btn-copy-gcp-login").addEventListener("click", () =>
    copyCommand("gcloud auth application-default login", $("gcp-test-result"))
  );

  async function runPluginSync(skipBuild) {
    const box = $("plugin-sync-result");
    const logEl = $("plugin-sync-log");
    const btnFull = $("btn-sync-plugin");
    const btnFast = $("btn-sync-plugin-fast");
    btnFull.disabled = true;
    btnFast.disabled = true;
    logEl.hidden = true;
    setResultBox(
      box,
      "info",
      skipBuild
        ? "Running install-antigravity.sh (--skip-build)..."
        : "Building MCP servers and syncing plugin..."
    );
    try {
      const res = await apiJson("/api/plugin/sync", {
        method: "POST",
        body: JSON.stringify({ skipBuild }),
      });
      if (res.status) {
        renderStatus(res.status);
      }
      if (res.output) {
        logEl.textContent = res.output;
        logEl.hidden = false;
      }
      if (!res.ok) {
        setResultBox(box, "err", res.error || "Plugin sync failed.");
        return;
      }
      setResultBox(box, "ok", "Plugin links and mcp_config.json synced.");
    } catch (err) {
      setResultBox(box, "err", err.message);
    } finally {
      btnFull.disabled = false;
      btnFast.disabled = false;
    }
  }

  $("btn-sync-plugin").addEventListener("click", () => runPluginSync(false));
  $("btn-sync-plugin-fast").addEventListener("click", () => runPluginSync(true));

  $("grafana-config-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const box = $("grafana-save-result");
    try {
      const data = await apiJson("/api/config/grafana", {
        method: "POST",
        body: JSON.stringify({
          GRAFANA_URL: $("cfg-url").value.trim(),
          GRAFANA_CERT_PATH: $("cfg-cert").value.trim(),
          GRAFANA_KEY_PATH: $("cfg-key").value.trim(),
          GRAFANA_CA_PATH: $("cfg-ca").value.trim(),
          GRAFANA_TOKEN: $("cfg-token").value.trim(),
          GRAFANA_ORG: $("cfg-org").value.trim(),
        }),
      });
      renderStatus(data);
      $("cfg-token").value = "";
      setResultBox(box, "ok", `Saved to ${data.grafana.mcpConfigPath}`);
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-copy-exports").addEventListener("click", async () => {
    const text = $("exports-preview").textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      $("btn-copy-exports").textContent = "Copied";
      setTimeout(() => {
        $("btn-copy-exports").textContent = "Copy Exports";
      }, 1500);
    } catch {
      $("btn-copy-exports").textContent = "Copy manually";
    }
  });

  $("persona-editor").addEventListener("input", () => {
    state.dirtyPersona = true;
    $("persona-dirty-badge").hidden = false;
  });

  $("btn-save-persona").addEventListener("click", async () => {
    if (!state.selectedRole) return;
    const box = $("persona-save-result");
    try {
      const data = await apiJson(
        `/api/personas/${encodeURIComponent(state.selectedRole)}`,
        {
          method: "PUT",
          body: JSON.stringify({ content: $("persona-editor").value }),
        }
      );
      state.roles = data.roles;
      selectRole(state.selectedRole);
      setResultBox(
        box,
        "ok",
        `Saved override to personas.local/${state.selectedRole}.md`
      );
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-reset-persona").addEventListener("click", async () => {
    if (!state.selectedRole) return;
    const box = $("persona-save-result");
    try {
      const data = await apiJson(
        `/api/personas/${encodeURIComponent(state.selectedRole)}`,
        { method: "DELETE" }
      );
      state.roles = data.roles;
      selectRole(state.selectedRole);
      setResultBox(
        box,
        "ok",
        `Removed override; reverted ${state.selectedRole} to default persona.`
      );
    } catch (err) {
      setResultBox(box, "err", err.message);
    }
  });

  $("btn-em-preset").addEventListener("click", () => {
    $("persona-editor").value = EM_PRESET;
    state.dirtyPersona = true;
    $("persona-dirty-badge").hidden = false;
  });

  $("tickets-scan-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadTickets();
  });

  $("grafana-inspect-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadGrafanaInspect();
  });

  $("btn-refresh-reviews").addEventListener("click", () => {
    loadReviews();
  });

  for (const cb of document.querySelectorAll(".level-filter")) {
    cb.addEventListener("change", () => {
      if (cb.checked) {
        state.visibleLevels.add(cb.value);
      } else {
        state.visibleLevels.delete(cb.value);
      }
      renderFindings();
    });
  }

  $("btn-select-visible").addEventListener("click", () => {
    setVisibleFindingsSelected(true);
  });

  $("btn-clear-visible").addEventListener("click", () => {
    setVisibleFindingsSelected(false);
  });

  $("review-overview").addEventListener("input", () => {
    if (state.currentReview) {
      state.currentReview.overview = $("review-overview").value;
    }
  });

  $("btn-save-review").addEventListener("click", saveCurrentReview);
  $("btn-delete-review").addEventListener("click", () => {
    if (!state.currentReview) return;
    $("review-delete-summary").textContent =
      `Delete local review file for ${state.currentReview.revisionId}?`;
    $("review-delete-confirm").hidden = false;
  });
  $("btn-cancel-delete-review").addEventListener("click", () => {
    $("review-delete-confirm").hidden = true;
  });
  $("btn-confirm-delete-review").addEventListener("click", () => {
    $("review-delete-confirm").hidden = true;
    deleteCurrentReview();
  });
  $("btn-post-drafts").addEventListener("click", () => postReview("draft"));
  $("btn-post-publish").addEventListener("click", openPublishConfirm);
  $("btn-cancel-publish").addEventListener("click", () => {
    $("review-publish-confirm").hidden = true;
  });
  $("btn-confirm-publish").addEventListener("click", () => {
    $("review-publish-confirm").hidden = true;
    postReview("publish");
  });
  $("btn-copy-general").addEventListener("click", async () => {
    const text = $("review-general-text").textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      $("btn-copy-general").textContent = "Copied";
      setTimeout(() => {
        $("btn-copy-general").textContent = "Copy General Text";
      }, 1500);
    } catch {
      $("btn-copy-general").textContent = "Copy manually";
    }
  });
}

function levelBadgeClass(level) {
  if (level === "high") return "badge-err";
  if (level === "medium") return "badge-warn";
  return "badge-neutral";
}

function levelLabel(level) {
  if (level === "high") return "HIGH (BLOCKING)";
  if (level === "medium") return "MEDIUM (DESIGN)";
  return "LOW (NIT)";
}

function renderReviewsList() {
  const list = $("reviews-list");
  $("nav-reviews-badge").textContent = String(state.reviews.length);
  if (state.reviews.length === 0) {
    list.innerHTML = `<p class="state-msg">No saved reviews yet.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const item of state.reviews) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    btn.setAttribute(
      "aria-selected",
      String(state.currentReview?.revisionId === item.revisionId)
    );
    const counts = item.counts || { high: 0, medium: 0, low: 0 };
    const sourceTag = item.provider === "github" ? "GH" : "PHAB";
    const subLabel =
      item.provider === "github" && item.repo && item.prNumber
        ? `${item.repo} #${item.prNumber}${item.title ? `: ${item.title}` : ""}`
        : item.title || "Untitled revision";
    btn.innerHTML = `<div class="list-row-main"><div class="list-row-title mono">${escapeHtml(
      `[${sourceTag}] ${item.revisionId}`
    )}</div><div class="list-row-sub">${escapeHtml(
      subLabel
    )}</div></div><span class="badge badge-neutral mono">H:${counts.high} M:${counts.medium} L:${counts.low}</span>`;
    btn.addEventListener("click", () => selectReview(item.revisionId));
    list.appendChild(btn);
  }
}

function updateSelectedCount() {
  const findings = state.currentReview?.findings || [];
  const count = findings.filter((f) => f.selected).length;
  $("review-selected-count").textContent = `${count} of ${findings.length} selected`;
}

function setVisibleFindingsSelected(selected) {
  if (!state.currentReview) return;
  for (const f of state.currentReview.findings) {
    if (state.visibleLevels.has(f.level)) {
      f.selected = selected;
    }
  }
  renderFindings();
}

function findingLocationLabel(f) {
  if (!f.filePath) return "General comment";
  return f.lineNumber ? `${f.filePath}:${f.lineNumber}` : f.filePath;
}

function findingSnippetText(content) {
  const clean = String(content || "").replace(/\s+/g, " ").trim();
  if (!clean) return "Empty comment.";
  return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
}

function renderFindings() {
  const container = $("review-findings");
  const rev = state.currentReview;
  if (!rev) {
    container.innerHTML = "";
    return;
  }
  const visible = rev.findings.filter((f) => state.visibleLevels.has(f.level));
  if (visible.length === 0) {
    container.innerHTML = `<div class="pad-box"><p class="state-msg">No findings match the checked severity levels.</p></div>`;
    updateSelectedCount();
    return;
  }

  container.innerHTML = "";
  for (const f of visible) {
    const row = document.createElement("article");
    row.className = "finding-row";
    const isInline = Boolean(f.filePath && f.lineNumber);
    const isExpanded = state.expandedFindings.has(f.id);
    const chkId = `chk-${f.id}`;
    const kindId = `kind-${f.id}`;
    const locId = `loc-${f.id}`;
    const toggleId = `toggle-${f.id}`;
    const snippetId = `snippet-${f.id}`;
    const editorId = `editor-${f.id}`;
    const fileId = `file-${f.id}`;
    const lineId = `line-${f.id}`;
    const sideId = `side-${f.id}`;
    const bodyId = `body-${f.id}`;

    row.innerHTML = `
      <div class="finding-bar">
        <label class="check-label" for="${escapeHtml(chkId)}">
          <input type="checkbox" id="${escapeHtml(chkId)}" ${f.selected ? "checked" : ""} />
          <span>${escapeHtml(f.title || f.id)}</span>
        </label>
        <div class="badge-group">
          <span class="badge ${levelBadgeClass(f.level)}">${levelLabel(f.level)}</span>
          <span class="badge badge-neutral" id="${escapeHtml(kindId)}">${isInline ? "INLINE" : "GENERAL"}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="${escapeHtml(toggleId)}" aria-expanded="${String(isExpanded)}">${isExpanded ? "Done" : "Edit"}</button>
        </div>
      </div>
      <div class="finding-loc mono" id="${escapeHtml(locId)}">${escapeHtml(findingLocationLabel(f))}</div>
      <p class="finding-snippet" id="${escapeHtml(snippetId)}" ${isExpanded ? "hidden" : ""}>${escapeHtml(findingSnippetText(f.content))}</p>
      <div class="finding-editor" id="${escapeHtml(editorId)}" ${isExpanded ? "" : "hidden"}>
        <div class="finding-coords">
          <div class="field">
            <label for="${escapeHtml(fileId)}">File Path (blank for general comment)</label>
            <input id="${escapeHtml(fileId)}" type="text" class="mono" value="${escapeHtml(f.filePath || "")}" />
          </div>
          <div class="field">
            <label for="${escapeHtml(lineId)}">Line</label>
            <input id="${escapeHtml(lineId)}" type="number" min="1" class="mono" value="${f.lineNumber ?? ""}" />
          </div>
          <div class="field">
            <label for="${escapeHtml(sideId)}">Diff Side</label>
            <select id="${escapeHtml(sideId)}">
              <option value="new" ${f.side !== "LEFT" ? "selected" : ""}>New file (RIGHT)</option>
              <option value="old" ${f.side === "LEFT" ? "selected" : ""}>Old file (LEFT)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="${escapeHtml(bodyId)}">Comment Text</label>
          <textarea id="${escapeHtml(bodyId)}" rows="3">${escapeHtml(f.content)}</textarea>
        </div>
      </div>
    `;

    const kindBadge = row.querySelector(`#${CSS.escape(kindId)}`);
    const locBadge = row.querySelector(`#${CSS.escape(locId)}`);
    const snippetEl = row.querySelector(`#${CSS.escape(snippetId)}`);
    const editorEl = row.querySelector(`#${CSS.escape(editorId)}`);
    const toggleBtn = row.querySelector(`#${CSS.escape(toggleId)}`);

    const syncLocationBadges = () => {
      const inlineNow = Boolean(f.filePath && f.lineNumber);
      kindBadge.textContent = inlineNow ? "INLINE" : "GENERAL";
      locBadge.textContent = findingLocationLabel(f);
    };

    toggleBtn.addEventListener("click", () => {
      const nextExpanded = editorEl.hidden;
      if (nextExpanded) {
        state.expandedFindings.add(f.id);
      } else {
        state.expandedFindings.delete(f.id);
      }
      editorEl.hidden = !nextExpanded;
      snippetEl.hidden = nextExpanded;
      toggleBtn.textContent = nextExpanded ? "Done" : "Edit";
      toggleBtn.setAttribute("aria-expanded", String(nextExpanded));
    });

    row.querySelector(`#${CSS.escape(chkId)}`).addEventListener("change", (e) => {
      f.selected = e.target.checked;
      updateSelectedCount();
    });
    row.querySelector(`#${CSS.escape(fileId)}`).addEventListener("input", (e) => {
      f.filePath = e.target.value.trim() || null;
      syncLocationBadges();
    });
    row.querySelector(`#${CSS.escape(lineId)}`).addEventListener("input", (e) => {
      const n = Number(e.target.value);
      f.lineNumber = Number.isInteger(n) && n > 0 ? n : null;
      syncLocationBadges();
    });
    row.querySelector(`#${CSS.escape(sideId)}`).addEventListener("change", (e) => {
      f.isNewFile = e.target.value !== "old";
      f.side = f.isNewFile ? "RIGHT" : "LEFT";
    });
    row.querySelector(`#${CSS.escape(bodyId)}`).addEventListener("input", (e) => {
      f.content = e.target.value;
      snippetEl.textContent = findingSnippetText(f.content);
    });

    container.appendChild(row);
  }
  updateSelectedCount();
}

function renderReviewDetail() {
  const rev = state.currentReview;
  if (!rev) {
    $("review-empty-card").hidden = false;
    $("review-detail").hidden = true;
    return;
  }
  $("review-empty-card").hidden = true;
  $("review-detail").hidden = false;

  const isGithub = rev.provider === "github";
  const headerPrefix =
    isGithub && rev.repo && rev.prNumber
      ? `${rev.repo} #${rev.prNumber}`
      : rev.revisionId;
  $("review-title").textContent = `${headerPrefix}${rev.title ? `: ${rev.title}` : ""}`;
  const last = rev.lastPosted
    ? ` | Last ${rev.lastPosted.mode} at ${rev.lastPosted.at} (${rev.lastPosted.inlineCount} inline)`
    : "";
  $("review-meta").textContent = `Created ${rev.createdAt}${last}`;
  $("review-diff-badge").textContent = isGithub
    ? rev.commitId
      ? `SHA ${rev.commitId.slice(0, 7)}`
      : "GitHub PR"
    : rev.diffId
      ? `Diff ${rev.diffId}`
      : "Diff unknown";
  const link = $("review-uri-link");
  if (rev.uri) {
    link.href = rev.uri;
    link.textContent = isGithub ? "Open in GitHub" : "Open in Phabricator";
    link.hidden = false;
  } else {
    link.hidden = true;
  }
  $("review-post-heading").textContent = isGithub
    ? "Post to GitHub PR"
    : "Post to Phabricator";
  $("review-post-help").textContent = isGithub
    ? "Pending Review saves a private draft review on GitHub (requires no existing pending review on this PR). Publish submits the review publicly via gh CLI."
    : "Inline Drafts attach comments to code lines privately on Phabricator so you can verify placement before submitting. Publish sends inline comments and attaches them publicly.";
  $("review-gh-event-wrap").hidden = !isGithub;
  $("btn-post-drafts").textContent = isGithub
    ? "Save as GitHub Pending Review"
    : "Save as Phabricator Inline Drafts";
  $("btn-post-publish").textContent = isGithub
    ? "Post & Publish to GitHub"
    : "Post & Publish to Phabricator";
  $("review-overview").value = rev.overview || "";
  $("review-delete-confirm").hidden = true;
  $("review-publish-confirm").hidden = true;
  $("review-post-result").hidden = true;
  $("review-general-wrap").hidden = true;

  renderFindings();
}

async function loadReviews() {
  const data = await apiJson("/api/reviews");
  state.reviews = data.reviews || [];
  renderReviewsList();
  if (state.reviews.length > 0 && !state.currentReview) {
    await selectReview(state.reviews[0].revisionId, { keepBanner: true });
  } else if (state.reviews.length === 0) {
    state.currentReview = null;
    renderReviewDetail();
  }
}

async function selectReview(revisionId, opts = {}) {
  if (!opts.keepBanner) {
    $("reviews-banner").hidden = true;
  }
  const prevId = state.currentReview?.revisionId;
  if (prevId !== revisionId) {
    state.expandedFindings.clear();
  }
  const data = await apiJson(`/api/reviews/${encodeURIComponent(revisionId)}`);
  state.currentReview = data;
  renderReviewsList();
  renderReviewDetail();
}

async function deleteCurrentReview() {
  if (!state.currentReview) return;
  const revId = state.currentReview.revisionId;
  const banner = $("reviews-banner");
  try {
    await apiJson(`/api/reviews/${encodeURIComponent(revId)}`, {
      method: "DELETE",
    });
    state.currentReview = null;
    await loadReviews();
    setResultBox(banner, "ok", `Deleted local review file for ${revId}.`);
  } catch (err) {
    setResultBox($("review-post-result"), "err", err.message);
  }
}

async function saveCurrentReview() {
  if (!state.currentReview) return;
  $("reviews-banner").hidden = true;
  const box = $("review-post-result");
  try {
    const updated = await apiJson(
      `/api/reviews/${encodeURIComponent(state.currentReview.revisionId)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          overview: $("review-overview").value,
          findings: state.currentReview.findings,
        }),
      }
    );
    state.currentReview = updated;
    await loadReviews();
    renderReviewDetail();
    setResultBox(box, "ok", `Saved edits for ${updated.revisionId}.`);
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

function openPublishConfirm() {
  if (!state.currentReview) return;
  const rev = state.currentReview;
  const selected = rev.findings.filter((f) => f.selected);
  const inlineCount = selected.filter((f) => f.filePath && f.lineNumber).length;
  const generalCount = selected.length - inlineCount;
  const withOv = $("review-include-overview").checked ? " + Overview" : "";
  const targetLabel =
    rev.provider === "github" && rev.repo && rev.prNumber
      ? `${rev.repo}#${rev.prNumber} (${$("review-gh-event").value})`
      : rev.revisionId;
  $("review-publish-summary").textContent =
    `Publish ${inlineCount} inline comment(s) and ${generalCount} general note(s)${withOv} to ${targetLabel}? Local file will be removed once published.`;
  $("review-publish-confirm").hidden = false;
}

async function postReview(mode) {
  if (!state.currentReview) return;
  const rev = state.currentReview;
  const revId = rev.revisionId;
  const isGithub = rev.provider === "github";
  const targetLabel = isGithub ? "GitHub" : "Phabricator";
  const banner = $("reviews-banner");
  banner.hidden = true;
  const box = $("review-post-result");
  const generalWrap = $("review-general-wrap");
  generalWrap.hidden = true;
  setResultBox(
    box,
    "info",
    mode === "draft"
      ? `Saving draft review to ${targetLabel}...`
      : `Publishing review to ${targetLabel}...`
  );

  try {
    const payload = {
      mode,
      overview: $("review-overview").value,
      includeOverview: $("review-include-overview").checked,
      findings: rev.findings,
    };
    if (isGithub && mode === "publish") {
      payload.event = $("review-gh-event").value;
    }

    const res = await apiJson(
      `/api/reviews/${encodeURIComponent(revId)}/post`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );

    if (!res.ok) {
      if (res.review) {
        state.currentReview = res.review;
        await loadReviews();
      }
      const failedDesc = (res.inlineFailed || [])
        .map((x) => `${x.filePath}:${x.lineNumber} (${x.error})`)
        .join("; ");
      setResultBox(
        box,
        "err",
        `${res.error || "Failed to post some comments."} ${failedDesc}`
      );
      return;
    }

    if (res.deleted) {
      state.currentReview = null;
      await loadReviews();
      setResultBox(
        banner,
        "ok",
        `Published ${res.inlinePosted.length} inline comment(s) and general review to ${revId}, and removed the local review file.`
      );
      return;
    }

    if (res.review) {
      state.currentReview = res.review;
      await loadReviews();
    }

    setResultBox(
      box,
      "ok",
      isGithub
        ? `Saved GitHub pending review with ${res.inlinePosted.length} inline comment(s). Open GitHub to verify and submit.`
        : `Saved ${res.inlinePosted.length} inline draft(s) to ${revId}. Open Phabricator to review line placement and submit.`
    );
    if (res.generalText) {
      $("review-general-text").textContent = res.generalText;
      generalWrap.hidden = false;
    }
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

async function boot() {
  initTheme();
  initTabs();
  wireEvents();
  try {
    await loadStatus();
    await loadRoles();
    await loadTickets();
    await loadReviews();
  } catch (err) {
    setResultBox($("grafana-test-result"), "err", err.message);
  }
}

boot();
