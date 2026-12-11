// @ts-check
import { CHAT_ROLES, state } from "./state.js";
import { $, confirmDiscardChanges, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { syncChatPresetOptions } from "./chat.js";
import { syncPostDeployPresetOptions } from "./post-deploy.js";

export async function loadCliModels(refresh = false) {
  const url = refresh ? "/api/chat/models?refresh=1" : "/api/chat/models";
  if (refresh) {
    $("cli-catalog-summary").textContent = "Syncing live models via agy models and claude auth status...";
  }
  const data = await apiJson(url);
  state.cliCatalog = data;
  renderCliCatalog();
  if (state.presetDraft) {
    renderPresetRoleRows();
  }
  syncChatPresetOptions();
  syncPostDeployPresetOptions();
}

export function renderCliCatalog() {
  const agy = state.cliCatalog.agy || { installed: false, models: [] };
  const claude = state.cliCatalog.claude || { installed: false, loggedIn: false, aliases: [] };
  const agyBadge = $("cli-agy-badge");
  agyBadge.className = `badge ${agy.installed && agy.models?.length ? "badge-ok" : "badge-warn"}`;
  agyBadge.textContent = agy.installed
    ? `agy ${agy.version || ""}: ${agy.models?.length || 0} models`.trim()
    : "agy: not installed";

  const claudeBadge = $("cli-claude-badge");
  claudeBadge.className = `badge ${claude.loggedIn ? "badge-ok" : "badge-neutral"}`;
  claudeBadge.textContent = !claude.installed
    ? "claude: not found"
    : claude.loggedIn
    ? `claude ${claude.version || ""}: logged in`.trim()
    : `claude ${claude.version || ""}: not logged in`.trim();

  $("cli-models-count").textContent = `${agy.models?.length || 0} agy + ${
    claude.aliases?.length || 0
  } claude aliases`;

  const lines = [];
  if (agy.models?.length) {
    lines.push("# Antigravity models (from agy models)");
    for (const m of agy.models) {
      lines.push(`${m.id.padEnd(32)} ${m.label}`);
    }
  } else {
    lines.push(`# Antigravity: ${agy.error || "No models discovered."}`);
  }
  lines.push("");
  lines.push("# Claude CLI tier aliases (auto-tracks latest subscription model)");
  for (const a of claude.aliases || []) {
    lines.push(`${a.id.padEnd(32)} ${a.label}`);
  }
  $("cli-models-preview").textContent = lines.join("\n");
  $("cli-catalog-summary").textContent = agy.installed
    ? `Synced ${agy.models?.length || 0} model(s) from agy CLI.${
        claude.loggedIn ? " Claude CLI authenticated." : " Claude CLI optional (not logged in)."
      }`
    : agy.error || "Install agy CLI to sync Antigravity models.";
}

export async function loadPresets() {
  const data = await apiJson("/api/presets");
  state.presets = data.presets || [];
  $("nav-presets-badge").textContent = String(state.presets.length);
  if (state.presets.length > 0) {
    const keep =
      state.selectedPresetId && state.presets.some((p) => p.id === state.selectedPresetId)
        ? state.selectedPresetId
        : state.presets[0].id;
    selectPreset(keep);
  }
  renderPresetsList();
  syncChatPresetOptions();
  syncPostDeployPresetOptions();
}

export function renderPresetsList() {
  const list = $("presets-list");
  $("nav-presets-badge").textContent = String(state.presets.length);
  if (state.presets.length === 0) {
    list.innerHTML = `<p class="state-msg pad-msg">No presets saved.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const p of state.presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(p.id === state.selectedPresetId));
    const agyCount =
      p.engine === "hybrid"
        ? CHAT_ROLES.filter((r) => p.roleEngines?.[r] === "agy").length
        : 0;
    const claudeCount = p.engine === "hybrid" ? CHAT_ROLES.length - agyCount : 0;
    btn.innerHTML = `<div class="list-row-main"><div class="list-row-title">${escapeHtml(
      p.name
    )}</div><div class="list-row-sub mono">${escapeHtml(
      p.engine === "hybrid"
        ? `claude:${claudeCount} · agy:${agyCount}`
        : p.models?.chief || "-"
    )}</div></div><span class="badge badge-neutral">${escapeHtml(
      p.engine === "claude" ? "CLAUDE" : p.engine === "hybrid" ? "HYBRID" : "AGY"
    )}</span>`;
    btn.addEventListener("click", () => {
      if (!confirmDiscardChanges(state.dirtyPreset, "preset edits")) return;
      selectPreset(p.id);
    });
    list.appendChild(btn);
  }
}

const HYBRID_DEFAULT_ROLE_ENGINES = {
  chief: "claude",
  explorer: "agy",
  investigator: "agy",
  architect: "claude",
  challenger: "claude",
  developer: "claude",
  verifier: "claude",
  reviewer: "agy",
};

export function selectPreset(id) {
  const found = state.presets.find((p) => p.id === id);
  if (!found) return;
  state.selectedPresetId = found.id;
  state.presetDraft = {
    ...found,
    models: { ...(found.models || {}) },
    ...(found.roleEngines ? { roleEngines: { ...found.roleEngines } } : {}),
  };
  state.dirtyPreset = false;
  $("preset-save-result").hidden = true;
  $("preset-delete-confirm").hidden = true;
  renderPresetsList();
  renderPresetDetail();
}

export function modelOptionsForEngine(engine) {
  if (engine === "claude") {
    return (state.cliCatalog.claude?.aliases || []).map((a) => ({
      id: a.id,
      label: `${a.label} (${a.id})`,
    }));
  }
  const agyModels = state.cliCatalog.agy?.models || [];
  if (agyModels.length > 0) {
    return agyModels.map((m) => ({
      id: m.id,
      label: m.label || m.id,
    }));
  }
  return [
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen Low" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen Medium" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon High" },
  ];
}

export function defaultModelForRole(engine, role) {
  if (engine === "claude") {
    if (role === "explorer") return "haiku";
    if (role === "architect" || role === "challenger" || role === "reviewer") return "opus";
    return "sonnet";
  }
  const agyOpts = modelOptionsForEngine("agy");
  const findOpt = (re) => agyOpts.find((o) => re.test(o.id))?.id;
  if (role === "explorer") {
    return (
      findOpt(/gemini-4-hydrogen-low|low$/i) ||
      agyOpts[0]?.id ||
      "gemini-4-hydrogen-low"
    );
  }
  return (
    findOpt(/gemini-4-neon-high|gemini-4-carbon-high|high$/i) ||
    agyOpts[0]?.id ||
    "gemini-4-neon-high"
  );
}

export function switchDraftEngine(nextEngine) {
  const p = state.presetDraft;
  if (!p) return;
  p.engine = nextEngine;
  if (nextEngine === "hybrid") {
    p.roleEngines = { ...HYBRID_DEFAULT_ROLE_ENGINES };
  } else {
    delete p.roleEngines;
  }
  for (const role of CHAT_ROLES) {
    const roleEng = nextEngine === "hybrid" ? p.roleEngines[role] : nextEngine;
    const validIds = new Set(modelOptionsForEngine(roleEng).map((o) => o.id));
    if (!validIds.has(p.models?.[role])) {
      p.models[role] = defaultModelForRole(roleEng, role);
    }
  }
  renderPresetDetail();
}

export function renderPresetDetail() {
  const p = state.presetDraft;
  if (!p) return;
  $("preset-editor-title").textContent = p.name;
  $("preset-engine-badge").textContent =
    p.engine === "claude"
      ? "CLAUDE CLI"
      : p.engine === "hybrid"
      ? "HYBRID (CLAUDE + AGY)"
      : "AGY CLI";
  $("preset-name").value = p.name;
  $("preset-engine").value = p.engine;
  $("preset-desc").value = p.description || "";
  if ($("preset-diff-mode")) {
    $("preset-diff-mode").value = p.diffMode === "summary" ? "summary" : "full";
  }
  if (p.engine === "hybrid" && !p.roleEngines) {
    p.roleEngines = { ...HYBRID_DEFAULT_ROLE_ENGINES };
  }
  renderPresetRoleRows();
}

export function renderPresetRoleRows() {
  const p = state.presetDraft;
  const container = $("preset-role-rows");
  if (!p) {
    container.innerHTML = "";
    return;
  }
  const isHybrid = p.engine === "hybrid";
  if (isHybrid && !p.roleEngines) {
    p.roleEngines = { ...HYBRID_DEFAULT_ROLE_ENGINES };
  }
  container.innerHTML = "";

  for (const role of CHAT_ROLES) {
    const roleInfo = state.roles.find((r) => r.name === role);
    const roleEngine = isHybrid
      ? p.roleEngines[role] || HYBRID_DEFAULT_ROLE_ENGINES[role] || "claude"
      : p.engine;
    const opts = modelOptionsForEngine(roleEngine);
    const optIds = new Set(opts.map((o) => o.id));
    let currentVal = p.models?.[role] || opts[0]?.id || "";
    const isCustom = Boolean(currentVal && !optIds.has(currentVal));

    const row = document.createElement("div");
    row.className = "preset-role-row";

    const engineId = `preset-role-engine-${role}`;
    const selectId = `preset-model-${role}`;
    const customId = `preset-custom-${role}`;
    const engineSelectHtml = isHybrid
      ? `<select id="${escapeHtml(engineId)}" class="preset-role-engine-select" aria-label="Engine for ${escapeHtml(role)}">
          <option value="claude" ${roleEngine === "claude" ? "selected" : ""}>Claude</option>
          <option value="agy" ${roleEngine === "agy" ? "selected" : ""}>AGY (MCP)</option>
        </select>`
      : "";
    row.innerHTML = `
      <span class="preset-role-name">${escapeHtml(role)}</span>
      <span class="preset-role-desc">${escapeHtml(
        roleInfo?.description || "Specialized workflow role."
      )}</span>
      <div class="preset-model-col">
        <div class="preset-model-row">
          ${engineSelectHtml}
          <select id="${escapeHtml(selectId)}" aria-label="Model for ${escapeHtml(role)}">
            ${opts
              .map(
                (o) =>
                  `<option value="${escapeHtml(o.id)}" ${
                    o.id === currentVal ? "selected" : ""
                  }>${escapeHtml(o.label)}</option>`
              )
              .join("")}
            <option value="__custom__" ${isCustom ? "selected" : ""}>Custom model ID...</option>
          </select>
        </div>
        <input id="${escapeHtml(customId)}" type="text" value="${escapeHtml(
          isCustom ? currentVal : ""
        )}" placeholder="Enter model ID or alias" ${isCustom ? "" : "hidden"} />
      </div>
    `;

    if (isHybrid) {
      const engSel = /** @type {HTMLSelectElement} */ (
        row.querySelector(`#${CSS.escape(engineId)}`)
      );
      engSel.addEventListener("change", () => {
        const nextEng = engSel.value === "agy" ? "agy" : "claude";
        p.roleEngines[role] = nextEng;
        p.models[role] = defaultModelForRole(nextEng, role);
        renderPresetRoleRows();
      });
    }

    const sel = /** @type {HTMLSelectElement} */ (row.querySelector(`#${CSS.escape(selectId)}`));
    const customInput = /** @type {HTMLInputElement} */ (row.querySelector(`#${CSS.escape(customId)}`));
    sel.addEventListener("change", () => {
      if (sel.value === "__custom__") {
        customInput.hidden = false;
        customInput.focus();
        p.models[role] = customInput.value.trim() || opts[0]?.id || "";
      } else {
        customInput.hidden = true;
        p.models[role] = sel.value;
      }
    });
    customInput.addEventListener("input", () => {
      p.models[role] = customInput.value.trim();
    });

    container.appendChild(row);
  }
}

export function createNewPreset() {
  if (!confirmDiscardChanges(state.dirtyPreset, "preset edits")) return;
  const id = `custom-${Date.now().toString(36)}`;
  const agyOpts = modelOptionsForEngine("agy");
  const fallback = agyOpts[0]?.id || "gemini-4-hydrogen-medium";
  const draft = {
    id,
    name: `Custom Preset ${state.presets.length + 1}`,
    engine: "agy",
    diffMode: "full",
    description: "Custom role-to-model routing preset.",
    models: Object.fromEntries(CHAT_ROLES.map((r) => [r, fallback])),
    builtIn: false,
  };
  state.selectedPresetId = id;
  state.presetDraft = draft;
  state.dirtyPreset = false;
  $("preset-save-result").hidden = true;
  $("preset-delete-confirm").hidden = true;
  renderPresetsList();
  renderPresetDetail();
}

export async function saveSelectedPreset() {
  if (!state.presetDraft) return;
  const box = $("preset-save-result");
  try {
    const res = await apiJson(
      `/api/presets/${encodeURIComponent(state.presetDraft.id)}`,
      {
        method: "PUT",
        body: JSON.stringify(state.presetDraft),
      }
    );
    state.presets = res.presets || [];
    selectPreset(res.preset.id);
    syncChatPresetOptions();
    syncPostDeployPresetOptions();
    setResultBox(box, "ok", `Saved preset "${res.preset.name}".`);
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

/** Show the inline confirm bar before deleting the selected preset. */
export function openDeletePresetConfirm() {
  if (!state.selectedPresetId) return;
  const saved = state.presets.find((p) => p.id === state.selectedPresetId);
  const name = saved?.name || state.presetDraft?.name || state.selectedPresetId;
  $("preset-delete-summary").textContent = `Delete preset "${name}" from presets.local.json?`;
  $("preset-delete-confirm").hidden = false;
}

export async function deleteSelectedPreset() {
  if (!state.selectedPresetId) return;
  const box = $("preset-save-result");
  $("preset-delete-confirm").hidden = true;
  try {
    const res = await apiJson(
      `/api/presets/${encodeURIComponent(state.selectedPresetId)}`,
      { method: "DELETE" }
    );
    state.presets = res.presets || [];
    state.selectedPresetId = state.presets[0]?.id || null;
    state.dirtyPreset = false;
    if (state.selectedPresetId) selectPreset(state.selectedPresetId);
    renderPresetsList();
    syncChatPresetOptions();
    syncPostDeployPresetOptions();
    setResultBox(box, "ok", "Preset deleted.");
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}
