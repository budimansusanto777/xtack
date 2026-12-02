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
      if (event.key === "ArrowRight") {
        event.preventDefault();
        activate(tabs[(idx + 1) % tabs.length], true);
      } else if (event.key === "ArrowLeft") {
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
    ["Certificate", cert.certPath || "Not set"],
    ["Private Key", g.keyPath ? `${g.keyPath} (${g.keyExists ? "present" : "missing"})` : "Not set"],
    ["Valid Until", cert.validTo ? `${cert.validTo} (${formatDuration(cert.remainingMinutes)})` : cert.error || "-"],
    ["Subject", cert.subject || "-"],
  ];
  $("cert-details").innerHTML = certRows
    .map(
      ([k, v]) =>
        `<div class="kv-row"><dt>${escapeHtml(k)}</dt><dd class="mono">${escapeHtml(v)}</dd></div>`
    )
    .join("");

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
  $("phab-details").innerHTML = phabRows
    .map(
      ([k, v]) =>
        `<div class="kv-row"><dt>${escapeHtml(k)}</dt><dd class="mono">${escapeHtml(v)}</dd></div>`
    )
    .join("");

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

  renderSkillsBar(data.skills || []);
}

function renderSkillsBar(skills) {
  const bar = $("skills-bar");
  if (skills.length === 0) {
    bar.innerHTML = `<p class="state-msg">No skills found.</p>`;
    return;
  }
  bar.innerHTML = "";
  for (const skill of skills) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "skill-chip";
    btn.title = skill.description || skill.command;
    btn.textContent = skill.command;
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(skill.command);
        $("skills-copy-status").textContent = `Copied ${skill.command}`;
      } catch {
        $("skills-copy-status").textContent = `Command: ${skill.command}`;
      }
    });
    bar.appendChild(btn);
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
    if (state.tickets.length === 0) {
      list.innerHTML = `<p class="state-msg">No ticket_*.md files in ${escapeHtml(
        data.dir
      )}. Run /xtack-ticket &lt;Txxxx&gt; in your repo to create one.</p>`;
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
    btn.innerHTML = `<div class="list-row-main"><div class="list-row-title mono">${escapeHtml(
      item.revisionId
    )}</div><div class="list-row-sub">${escapeHtml(
      item.title || "Untitled revision"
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

function renderFindings() {
  const container = $("review-findings");
  const rev = state.currentReview;
  if (!rev) {
    container.innerHTML = "";
    return;
  }
  const visible = rev.findings.filter((f) => state.visibleLevels.has(f.level));
  if (visible.length === 0) {
    container.innerHTML = `<article class="card"><p class="state-msg">No findings match the checked severity levels.</p></article>`;
    updateSelectedCount();
    return;
  }

  container.innerHTML = "";
  for (const f of visible) {
    const card = document.createElement("article");
    card.className = "card finding-card";
    const isInline = Boolean(f.filePath && f.lineNumber);
    const chkId = `chk-${f.id}`;
    const fileId = `file-${f.id}`;
    const lineId = `line-${f.id}`;
    const sideId = `side-${f.id}`;
    const bodyId = `body-${f.id}`;

    card.innerHTML = `
      <div class="finding-head">
        <label class="check-label" for="${escapeHtml(chkId)}">
          <input type="checkbox" id="${escapeHtml(chkId)}" ${f.selected ? "checked" : ""} />
          <span>${escapeHtml(f.title || f.id)}</span>
        </label>
        <div class="badge-group">
          <span class="badge ${levelBadgeClass(f.level)}">${levelLabel(f.level)}</span>
          <span class="badge badge-neutral">${isInline ? "INLINE" : "GENERAL"}</span>
        </div>
      </div>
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
            <option value="new" ${f.isNewFile ? "selected" : ""}>New file</option>
            <option value="old" ${!f.isNewFile ? "selected" : ""}>Old file</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="${escapeHtml(bodyId)}">Comment Text</label>
        <textarea id="${escapeHtml(bodyId)}" rows="3">${escapeHtml(f.content)}</textarea>
      </div>
    `;

    card.querySelector(`#${CSS.escape(chkId)}`).addEventListener("change", (e) => {
      f.selected = e.target.checked;
      updateSelectedCount();
    });
    card.querySelector(`#${CSS.escape(fileId)}`).addEventListener("input", (e) => {
      f.filePath = e.target.value.trim() || null;
    });
    card.querySelector(`#${CSS.escape(lineId)}`).addEventListener("input", (e) => {
      const n = Number(e.target.value);
      f.lineNumber = Number.isInteger(n) && n > 0 ? n : null;
    });
    card.querySelector(`#${CSS.escape(sideId)}`).addEventListener("change", (e) => {
      f.isNewFile = e.target.value !== "old";
    });
    card.querySelector(`#${CSS.escape(bodyId)}`).addEventListener("input", (e) => {
      f.content = e.target.value;
    });

    container.appendChild(card);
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

  $("review-title").textContent = `${rev.revisionId}${rev.title ? `: ${rev.title}` : ""}`;
  const last = rev.lastPosted
    ? ` | Last ${rev.lastPosted.mode} at ${rev.lastPosted.at} (${rev.lastPosted.inlineCount} inline)`
    : "";
  $("review-meta").textContent = `Created ${rev.createdAt}${last}`;
  $("review-diff-badge").textContent = rev.diffId ? `Diff ${rev.diffId}` : "Diff unknown";
  const link = $("review-uri-link");
  if (rev.uri) {
    link.href = rev.uri;
    link.hidden = false;
  } else {
    link.hidden = true;
  }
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
  const selected = state.currentReview.findings.filter((f) => f.selected);
  const inlineCount = selected.filter((f) => f.filePath && f.lineNumber).length;
  const generalCount = selected.length - inlineCount;
  const withOv = $("review-include-overview").checked ? " + Overview" : "";
  $("review-publish-summary").textContent =
    `Publish ${inlineCount} inline comment(s) and ${generalCount} general note(s)${withOv} to ${state.currentReview.revisionId}? Local file will be removed once published.`;
  $("review-publish-confirm").hidden = false;
}

async function postReview(mode) {
  if (!state.currentReview) return;
  const revId = state.currentReview.revisionId;
  const banner = $("reviews-banner");
  banner.hidden = true;
  const box = $("review-post-result");
  const generalWrap = $("review-general-wrap");
  generalWrap.hidden = true;
  setResultBox(
    box,
    "info",
    mode === "draft"
      ? "Saving inline drafts to Phabricator..."
      : "Publishing inline and general comments to Phabricator..."
  );

  try {
    const res = await apiJson(
      `/api/reviews/${encodeURIComponent(revId)}/post`,
      {
        method: "POST",
        body: JSON.stringify({
          mode,
          overview: $("review-overview").value,
          includeOverview: $("review-include-overview").checked,
          findings: state.currentReview.findings,
        }),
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
      `Saved ${res.inlinePosted.length} inline draft(s) to ${revId}. Open Phabricator to review line placement and submit.`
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
