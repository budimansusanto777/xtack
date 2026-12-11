// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, setResultBox } from "./util.js";
import { CSRF_HEADER, apiJson } from "./api.js";
import { getPrimaryProjectDir } from "./projects.js";
import {
  consumeChatSse,
  loadChatSessions,
  mountLiveTurnCards,
  renderChatTurns,
  selectChatSession,
  setChatBusy,
} from "./chat.js";

/** @type {string | null} */
let lastSessionId = null;
/** @type {AbortController | null} */
let activeAbort = null;
/** @type {any[]} */
let savedProfiles = [];
/** @type {"deploy" | "investigate"} */
let currentMode = "deploy";

/**
 * Build the structured `/xtack-post-deploy` prompt from form fields.
 * @param {{ service: string, oldVersion: string, newVersion: string, env?: string, window?: string, org?: string, extraQuery?: string }} opts
 * @returns {string}
 */
export function buildPostDeployPrompt(opts) {
  const parts = [
    "/xtack-post-deploy",
    `service=${opts.service.trim()}`,
    `old=${opts.oldVersion.trim()}`,
    `new=${opts.newVersion.trim()}`,
    `window=${(opts.window || "30m").trim()}`,
    `env=${(opts.env || "prod").trim()}`,
  ];
  if (opts.org && opts.org.trim()) {
    parts.push(`org=${opts.org.trim()}`);
  }
  if (opts.extraQuery && opts.extraQuery.trim()) {
    parts.push(`query=${opts.extraQuery.trim()}`);
  }
  return parts.join(" ");
}

/**
 * Build the structured `/xtack-investigate` prompt reusing Saved Service Profile fields.
 * @param {{ symptom?: string, service?: string, env?: string, since?: string, org?: string, extraQuery?: string, ticketRef?: string }} opts
 * @returns {string}
 */
export function buildInvestigatePrompt(opts) {
  const parts = ["/xtack-investigate"];
  if (opts.symptom && opts.symptom.trim()) {
    parts.push(opts.symptom.trim());
  }
  if (opts.ticketRef && opts.ticketRef.trim()) {
    parts.push(opts.ticketRef.trim());
  }
  if (opts.service && opts.service.trim()) {
    parts.push(`service=${opts.service.trim()}`);
  }
  if (opts.service?.trim() || opts.extraQuery?.trim() || opts.env?.trim()) {
    parts.push(`env=${(opts.env || "prod").trim()}`);
  }
  parts.push(`since=${(opts.since || "2h").trim()}`);
  if (opts.org && opts.org.trim()) {
    parts.push(`org=${opts.org.trim()}`);
  }
  if (opts.extraQuery && opts.extraQuery.trim()) {
    parts.push(`query=${opts.extraQuery.trim()}`);
  }
  return parts.join(" ");
}

/**
 * Pick an MCP-capable preset (hybrid or agy) for Grafana post-deploy checks.
 * @param {any[]} presets
 */
export function pickPostDeployPreset(presets) {
  const list = Array.isArray(presets) ? presets : [];
  return (
    list.find((p) => p.engine === "hybrid") ||
    list.find((p) => p.engine === "agy") ||
    list[0] ||
    null
  );
}

export function syncPostDeployPresetOptions() {
  const sel = /** @type {HTMLSelectElement | null} */ ($("pd-preset"));
  if (!sel) return;
  const fallbackId = pickPostDeployPreset(state.presets)?.id || "";
  const prev = sel.value || fallbackId;
  sel.innerHTML = state.presets
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(
          p.engine === "claude" ? "claude" : p.engine === "hybrid" ? "hybrid" : "agy"
        )})</option>`
    )
    .join("");
  if (prev && state.presets.some((p) => p.id === prev)) {
    sel.value = prev;
  } else if (fallbackId && state.presets.some((p) => p.id === fallbackId)) {
    sel.value = fallbackId;
  }
}

export function syncPostDeployDefaults() {
  const orgInput = /** @type {HTMLInputElement | null} */ ($("pd-org"));
  if (!orgInput) return;
  const defaultOrg = state.status?.grafana?.defaultOrg || "";
  orgInput.placeholder = defaultOrg
    ? `Default from Setup (${defaultOrg})`
    : "Default from Setup";
}

function renderPostDeployProfiles(selectedId) {
  const sel = /** @type {HTMLSelectElement | null} */ ($("pd-profile-select"));
  const delBtn = $("btn-delete-pd-profile");
  if (!sel) return;
  const prev = selectedId !== undefined ? selectedId : sel.value;
  sel.innerHTML = [
    `<option value="">-- Select saved service --</option>`,
    ...savedProfiles.map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.service)} (${escapeHtml(
          p.env || "prod"
        )}${p.org ? ` · org ${escapeHtml(p.org)}` : ""})</option>`
    ),
  ].join("");
  if (prev && savedProfiles.some((p) => p.id === prev)) {
    sel.value = prev;
  } else {
    sel.value = "";
  }
  if (delBtn) delBtn.hidden = !sel.value;
}

export async function loadPostDeployProfiles() {
  try {
    const data = await apiJson("/api/post-deploy/profiles");
    savedProfiles = Array.isArray(data.profiles) ? data.profiles : [];
    renderPostDeployProfiles();
  } catch {
    // Keep empty profile dropdown if settings fetch fails.
  }
}

export function setObservabilityMode(mode) {
  currentMode = mode === "investigate" ? "investigate" : "deploy";
  const isInvestigate = currentMode === "investigate";

  const deployBtn = $("btn-pd-mode-deploy");
  const invBtn = $("btn-pd-mode-investigate");
  deployBtn?.classList.toggle("is-active", !isInvestigate);
  invBtn?.classList.toggle("is-active", isInvestigate);
  deployBtn?.setAttribute("aria-pressed", String(!isInvestigate));
  invBtn?.setAttribute("aria-pressed", String(isInvestigate));

  for (const el of document.querySelectorAll('#panel-post-deploy [data-mode-only="deploy"]')) {
    /** @type {HTMLElement} */ (el).hidden = isInvestigate;
  }
  for (const el of document.querySelectorAll('#panel-post-deploy [data-mode-only="investigate"]')) {
    /** @type {HTMLElement} */ (el).hidden = !isInvestigate;
  }

  const svcEl = /** @type {HTMLInputElement | null} */ ($("pd-service"));
  const oldEl = /** @type {HTMLInputElement | null} */ ($("pd-old-version"));
  const newEl = /** @type {HTMLInputElement | null} */ ($("pd-new-version"));
  const symEl = /** @type {HTMLTextAreaElement | null} */ ($("pd-symptom"));
  if (svcEl) svcEl.required = !isInvestigate;
  if (oldEl) oldEl.required = !isInvestigate;
  if (newEl) newEl.required = !isInvestigate;
  if (symEl) symEl.required = isInvestigate;

  const heading = $("post-deploy-heading");
  const subtitle = $("post-deploy-subtitle");
  const runBtn = $("btn-run-post-deploy");
  if (heading) {
    heading.textContent = isInvestigate ? "Incident Investigation" : "Post-Deploy Analysis";
  }
  if (subtitle) {
    subtitle.textContent = isInvestigate
      ? "Diagnose symptoms, logs, or tickets reusing saved service profiles"
      : "Compare old vs new production versions via Grafana MCP";
  }
  if (runBtn) {
    runBtn.textContent = isInvestigate ? "Run Investigation" : "Run Post-Deploy Check";
  }
  const resultBox = $("post-deploy-result");
  if (resultBox) resultBox.hidden = true;
}

/**
 * Switch to Observability Investigate mode and populate fields from a telemetry row.
 * @param {{ service?: string, org?: string, symptom?: string }} opts
 */
export function prefillInvestigateForm(opts = {}) {
  if (typeof state.activateTab === "function") {
    state.activateTab("tab-post-deploy");
  }
  setObservabilityMode("investigate");
  const drawer = /** @type {HTMLDetailsElement | null} */ ($("pd-params-drawer"));
  if (drawer) drawer.open = true;
  const svcEl = /** @type {HTMLInputElement | null} */ ($("pd-service"));
  const orgEl = /** @type {HTMLInputElement | null} */ ($("pd-org"));
  const symEl = /** @type {HTMLTextAreaElement | null} */ ($("pd-symptom"));
  if (svcEl && opts.service !== undefined) svcEl.value = opts.service;
  if (orgEl && opts.org !== undefined) orgEl.value = opts.org;
  if (symEl && opts.symptom !== undefined) symEl.value = opts.symptom;
  $("btn-run-post-deploy")?.focus();
}

export function applySelectedPostDeployProfile() {
  const sel = /** @type {HTMLSelectElement | null} */ ($("pd-profile-select"));
  const delBtn = $("btn-delete-pd-profile");
  if (!sel) return;
  if (delBtn) delBtn.hidden = !sel.value;
  const profile = savedProfiles.find((p) => p.id === sel.value);
  if (!profile) return;

  const svcEl = /** @type {HTMLInputElement | null} */ ($("pd-service"));
  const envEl = /** @type {HTMLInputElement | null} */ ($("pd-env"));
  const winEl = /** @type {HTMLSelectElement | null} */ ($("pd-window"));
  const orgEl = /** @type {HTMLInputElement | null} */ ($("pd-org"));
  const extraEl = /** @type {HTMLInputElement | null} */ ($("pd-extra-query"));
  const presetEl = /** @type {HTMLSelectElement | null} */ ($("pd-preset"));
  if (svcEl) svcEl.value = profile.service || "";
  if (envEl) envEl.value = profile.env || "prod";
  if (winEl && (profile.window === "15m" || profile.window === "30m")) {
    winEl.value = profile.window;
  }
  if (orgEl) orgEl.value = profile.org || "";
  if (extraEl) extraEl.value = profile.extraQuery || "";
  if (presetEl && profile.presetId) {
    const hasOpt = Array.from(presetEl.options).some((o) => o.value === profile.presetId);
    if (hasOpt) presetEl.value = profile.presetId;
  }
  const extraDetails = /** @type {HTMLDetailsElement | null} */ (
    document.querySelector(".pd-extra-details")
  );
  if (extraDetails && profile.extraQuery) {
    extraDetails.open = true;
  }
  if (currentMode === "investigate") {
    /** @type {HTMLTextAreaElement | null} */ ($("pd-symptom"))?.focus();
  } else {
    /** @type {HTMLInputElement | null} */ ($("pd-old-version"))?.focus();
  }
}

export async function savePostDeployProfile({ silent = false } = {}) {
  const resultBox = $("post-deploy-result");
  const service = /** @type {HTMLInputElement | null} */ ($("pd-service"))?.value.trim() || "";
  if (!service) {
    if (!silent) {
      setResultBox(resultBox, "err", "Enter a Service name before saving a profile.");
    }
    return;
  }
  const env = /** @type {HTMLInputElement | null} */ ($("pd-env"))?.value.trim() || "prod";
  const win = /** @type {HTMLSelectElement | null} */ ($("pd-window"))?.value || "30m";
  const org = /** @type {HTMLInputElement | null} */ ($("pd-org"))?.value.trim() || "";
  const extraQuery =
    /** @type {HTMLInputElement | null} */ ($("pd-extra-query"))?.value.trim() || "";
  const presetId = /** @type {HTMLSelectElement | null} */ ($("pd-preset"))?.value || "";

  try {
    const res = await apiJson("/api/post-deploy/profiles", {
      method: "PUT",
      body: JSON.stringify({ service, env, window: win, org, extraQuery, presetId }),
    });
    savedProfiles = Array.isArray(res.profiles) ? res.profiles : [];
    renderPostDeployProfiles(res.profile?.id || "");
    if (!silent) {
      setResultBox(
        resultBox,
        "ok",
        `Saved profile "${res.profile.service} (${res.profile.env})".`
      );
    }
  } catch (err) {
    if (!silent) setResultBox(resultBox, "err", err.message);
  }
}

export async function deleteSelectedPostDeployProfile() {
  const sel = /** @type {HTMLSelectElement | null} */ ($("pd-profile-select"));
  const resultBox = $("post-deploy-result");
  const id = sel?.value || "";
  if (!id) return;
  try {
    const res = await apiJson(`/api/post-deploy/profiles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    savedProfiles = Array.isArray(res.profiles) ? res.profiles : [];
    renderPostDeployProfiles("");
    setResultBox(resultBox, "ok", "Profile deleted.");
  } catch (err) {
    setResultBox(resultBox, "err", err.message);
  }
}

function setPostDeployBusy(busy) {
  const runBtn = /** @type {HTMLButtonElement | null} */ ($("btn-run-post-deploy"));
  const stopBtn = $("btn-stop-post-deploy");
  if (runBtn) runBtn.disabled = busy;
  if (stopBtn) stopBtn.hidden = !busy;
  setChatBusy(busy);
}

export async function stopPostDeployCheck() {
  if (lastSessionId) {
    try {
      await apiJson(`/api/chat/sessions/${encodeURIComponent(lastSessionId)}/stop`, {
        method: "POST",
      });
    } catch {
      // Fall through to local stream abort if stop request fails.
    }
  }
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
}

export async function openPostDeployInChat() {
  if (!lastSessionId) return;
  await loadChatSessions().catch(() => {});
  await selectChatSession(lastSessionId);
  if (typeof state.activateTab === "function") {
    state.activateTab("tab-chat");
  }
}

export async function runPostDeployCheck() {
  const resultBox = $("post-deploy-result");
  if (state.chatStreaming || activeAbort) {
    setResultBox(resultBox, "err", "Another turn is currently running. Stop it or wait before running.");
    return;
  }

  const service = /** @type {HTMLInputElement} */ ($("pd-service")).value.trim();
  const oldVersion = /** @type {HTMLInputElement} */ ($("pd-old-version")).value.trim();
  const newVersion = /** @type {HTMLInputElement} */ ($("pd-new-version")).value.trim();
  const env = /** @type {HTMLInputElement} */ ($("pd-env")).value.trim() || "prod";
  const win = /** @type {HTMLSelectElement} */ ($("pd-window")).value || "30m";
  const since = /** @type {HTMLSelectElement | null} */ ($("pd-since"))?.value || "2h";
  const ticketRef = /** @type {HTMLInputElement | null} */ ($("pd-ticket-ref"))?.value.trim() || "";
  const symptom = /** @type {HTMLTextAreaElement | null} */ ($("pd-symptom"))?.value.trim() || "";
  const org = /** @type {HTMLInputElement} */ ($("pd-org")).value.trim();
  const extraQuery = /** @type {HTMLInputElement} */ ($("pd-extra-query")).value.trim();

  const isInvestigate = currentMode === "investigate";
  if (isInvestigate) {
    if (!symptom && !ticketRef) {
      setResultBox(resultBox, "err", "Describe a symptom/error log or enter a Ticket/Ref.");
      return;
    }
  } else if (!service || !oldVersion || !newVersion) {
    setResultBox(resultBox, "err", "Service, Old Version, and New Version are required.");
    return;
  }

  const selectedPresetId = /** @type {HTMLSelectElement | null} */ ($("pd-preset"))?.value || "";
  const preset =
    state.presets.find((p) => p.id === selectedPresetId) || pickPostDeployPreset(state.presets);
  if (!preset) {
    setResultBox(resultBox, "err", "No AI preset configured. Add one in AI Presets first.");
    return;
  }

  if (service) {
    savePostDeployProfile({ silent: true }).catch(() => {});
  }

  const prompt = isInvestigate
    ? buildInvestigatePrompt({ symptom, service, env, since, org, extraQuery, ticketRef })
    : buildPostDeployPrompt({
        service,
        oldVersion,
        newVersion,
        env,
        window: win,
        org,
        extraQuery,
      });

  const sessionTitle = isInvestigate
    ? `Investigate: ${service || ticketRef || "Incident"} - ${(symptom || ticketRef).replace(/\s+/g, " ").slice(0, 40)}`
    : `Post-Deploy: ${service} ${oldVersion} -> ${newVersion}`;
  const summaryLine = isInvestigate
    ? `${service || ticketRef || "general"} · since=${since} · ${env}`
    : `${service} · ${oldVersion} -> ${newVersion} · ${env} · ${win}`;
  const outputTitle = isInvestigate
    ? `Investigate: ${service || ticketRef || "Incident"} (since=${since}, ${env})`
    : `${service}: ${oldVersion} -> ${newVersion} (${env}, ${win})`;

  resultBox.hidden = true;
  const outputPanel = $("post-deploy-output-panel");
  const msgContainer = $("post-deploy-messages");
  const metaEl = $("post-deploy-output-meta");
  const titleEl = $("post-deploy-output-title");
  const paramsDrawer = /** @type {HTMLDetailsElement | null} */ ($("pd-params-drawer"));
  const paramsSummary = $("pd-params-summary-text");
  if (paramsSummary) paramsSummary.textContent = summaryLine;
  if (paramsDrawer) paramsDrawer.open = false;
  if (titleEl) titleEl.textContent = outputTitle;
  if (metaEl) metaEl.textContent = "";
  if (outputPanel) outputPanel.hidden = false;

  const ctrl = new AbortController();
  activeAbort = ctrl;
  setPostDeployBusy(true);

  try {
    const created = await apiJson("/api/chat/sessions", {
      method: "POST",
      body: JSON.stringify({
        title: sessionTitle,
        presetId: preset.id,
        workspaceDir: getPrimaryProjectDir() || undefined,
      }),
    });
    // Leave state.currentSession alone: the Chat tab keeps the user's open session.
    lastSessionId = created.id;
    const openBtn = $("btn-post-deploy-open-chat");
    if (openBtn) openBtn.hidden = false;

    msgContainer.innerHTML = "";
    const initialModel = preset?.models?.investigator || preset?.models?.chief || "";
    mountLiveTurnCards(msgContainer, {
      prompt,
      presetName: preset?.name || "Running",
      modelLabel: initialModel,
      roleLabel: "Investigator",
      showUserTurn: false,
    });

    const res = await fetch(
      `/api/chat/sessions/${encodeURIComponent(created.id)}/turn`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CSRF_HEADER },
        signal: ctrl.signal,
        body: JSON.stringify({
          prompt,
          presetId: preset.id,
          role: "investigator",
          mode: "auto",
          workspaceDir: created.workspaceDir,
        }),
      }
    );
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    await consumeChatSse(res, {
      sessionId: created.id,
      container: msgContainer,
      resultBox,
      preset,
      initialModel,
      onDone: (sess) => {
        renderChatTurns(msgContainer, sess, { includeUserTurns: false });
        if (metaEl) {
          const lastAssistant = [...(sess.turns || [])]
            .reverse()
            .find((t) => t.who === "assistant");
          metaEl.textContent =
            lastAssistant?.status === "ERROR"
              ? "Failed"
              : lastAssistant?.status === "STOPPED"
              ? "Stopped"
              : "Complete";
        }
      },
    });
    await loadChatSessions().catch(() => {});
  } catch (err) {
    if (err.name === "AbortError") {
      setResultBox(resultBox, "info", "Post-deploy check stopped.");
    } else {
      setResultBox(resultBox, "err", err.message);
    }
  } finally {
    activeAbort = null;
    setPostDeployBusy(false);
  }
}
