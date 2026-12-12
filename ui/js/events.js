// @ts-check
import { EM_PRESET, state } from "./state.js";
import { $, confirmDiscardChanges, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { loadGrafanaInspect, loadStatus, renderStatus } from "./setup.js";
import { selectRole } from "./roles.js";
import { closeNewPlaybookBar, createCustomPlaybook, deleteSelectedPlaybook, openDeletePlaybookConfirm, openNewPlaybookBar, runSelectedPlaybookInChat, saveSelectedPlaybook } from "./playbooks.js";
import { deleteSelectedTicket, loadTickets, openSelectedTicketInChat } from "./tickets.js";
import { addressReviewComments, deleteCurrentReview, loadReviews, openPublishConfirm, postReview, renderFindings, saveCurrentReview, setVisibleFindingsSelected } from "./reviews.js";
import { createNewPreset, deleteSelectedPreset, loadCliModels, openDeletePresetConfirm, saveSelectedPreset, selectPreset, switchDraftEngine } from "./presets.js";
import { clearProjectsRoot, handleProjectChecklistChange, pickProjectsRoot, renderProjectChecklist, toggleProjectPopover } from "./projects.js";
import { applySelectedPostDeployProfile, deleteSelectedPostDeployProfile, openPostDeployInChat, runPostDeployCheck, savePostDeployProfile, setObservabilityMode, stopPostDeployCheck } from "./post-deploy.js";
import { wireObservabilityEvents } from "./observability.js";
import { wireKubeTimelineEvents } from "./kube-timeline.js";
import { wirePubsubInventoryEvents } from "./pubsub-inventory.js";
import { compactWorkspaceMemory, loadWorkspaceMemory, saveWorkspaceMemory } from "./memory.js";
import { closeSaveSummaryPanel, createNewChatSession, deleteCurrentChatSession, executePruneChats, openChatRenameBar, openSaveSummaryPanel, queueChatAttachments, refreshPrunePreview, renderChatHeader, saveChatRename, saveSummaryToMemory, saveSummaryToTicket, sendChatTurn, syncChatPresetOptions, togglePruneBar } from "./chat.js";

export function wireEvents() {
  const appShell = document.querySelector(".app-shell");
  const setNavCollapsed = (collapsed) => {
    appShell?.classList.toggle("is-nav-collapsed", collapsed);
    if ($("btn-expand-nav")) $("btn-expand-nav").hidden = !collapsed;
    try {
      localStorage.setItem("xtack-nav-collapsed", collapsed ? "1" : "0");
    } catch {
      // Ignore storage errors in private mode.
    }
  };
  try {
    if (localStorage.getItem("xtack-nav-collapsed") === "1") {
      setNavCollapsed(true);
    }
  } catch {
    // Ignore storage errors.
  }
  $("btn-collapse-nav")?.addEventListener("click", () => setNavCollapsed(true));
  $("btn-expand-nav")?.addEventListener("click", () => setNavCollapsed(false));

  const chatLayout = $("chat-layout");
  const setSessionsCollapsed = (collapsed) => {
    chatLayout?.classList.toggle("is-sessions-collapsed", collapsed);
    try {
      localStorage.setItem("xtack-sessions-collapsed", collapsed ? "1" : "0");
    } catch {
      // Ignore storage errors.
    }
  };
  try {
    if (localStorage.getItem("xtack-sessions-collapsed") === "1") {
      setSessionsCollapsed(true);
    }
  } catch {
    // Ignore storage errors.
  }
  $("btn-toggle-sessions")?.addEventListener("click", () => {
    setSessionsCollapsed(!chatLayout?.classList.contains("is-sessions-collapsed"));
  });
  $("btn-hide-sessions")?.addEventListener("click", () => setSessionsCollapsed(true));

  const reviewsLayout = $("reviews-layout");
  const setReviewsCollapsed = (collapsed) => {
    reviewsLayout?.classList.toggle("is-reviews-collapsed", collapsed);
    try {
      localStorage.setItem("xtack-reviews-collapsed", collapsed ? "1" : "0");
    } catch {
      // Ignore storage errors.
    }
  };
  try {
    if (localStorage.getItem("xtack-reviews-collapsed") === "1") {
      setReviewsCollapsed(true);
    }
  } catch {
    // Ignore storage errors.
  }
  $("btn-toggle-reviews")?.addEventListener("click", () => {
    setReviewsCollapsed(!reviewsLayout?.classList.contains("is-reviews-collapsed"));
  });
  $("btn-hide-reviews")?.addEventListener("click", () => setReviewsCollapsed(true));

  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
      event.preventDefault();
      setNavCollapsed(!appShell?.classList.contains("is-nav-collapsed"));
    } else if (event.key === "Escape") {
      toggleProjectPopover(false);
    }
  });

  $("btn-chat-info")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const pop = $("chat-info-popover");
    if (!pop) return;
    const nextOpen = pop.hidden;
    pop.hidden = !nextOpen;
    $("btn-chat-info")?.setAttribute("aria-expanded", String(nextOpen));
    if ($("chat-more-menu")) $("chat-more-menu").hidden = true;
  });

  $("btn-chat-more")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("chat-more-menu");
    if (!menu) return;
    const nextOpen = menu.hidden;
    menu.hidden = !nextOpen;
    $("btn-chat-more")?.setAttribute("aria-expanded", String(nextOpen));
    if ($("chat-info-popover")) $("chat-info-popover").hidden = true;
  });

  document.addEventListener("click", (event) => {
    const target = /** @type {Node | null} */ (event.target);
    const infoPop = $("chat-info-popover");
    if (infoPop && !infoPop.hidden && !infoPop.contains(target) && event.target !== $("btn-chat-info")) {
      infoPop.hidden = true;
      $("btn-chat-info")?.setAttribute("aria-expanded", "false");
    }
    const moreMenu = $("chat-more-menu");
    if (moreMenu && !moreMenu.hidden && !moreMenu.contains(target) && event.target !== $("btn-chat-more")) {
      moreMenu.hidden = true;
      $("btn-chat-more")?.setAttribute("aria-expanded", "false");
    }
    const projPicker = $("chat-project-picker");
    const projPop = $("chat-project-popover");
    if (projPop && !projPop.hidden && projPicker && !projPicker.contains(target)) {
      toggleProjectPopover(false);
    }
  });

  $("btn-ticket-open-chat")?.addEventListener("click", openSelectedTicketInChat);
  $("btn-delete-ticket")?.addEventListener("click", () => {
    if (!state.selectedTicket) return;
    if ($("ticket-delete-summary")) {
      $("ticket-delete-summary").textContent = `Delete ${state.selectedTicket} from ${state.selectedTicketDir}?`;
    }
    if ($("ticket-delete-confirm")) $("ticket-delete-confirm").hidden = false;
  });
  $("btn-cancel-delete-ticket")?.addEventListener("click", () => {
    if ($("ticket-delete-confirm")) $("ticket-delete-confirm").hidden = true;
  });
  $("btn-confirm-delete-ticket")?.addEventListener("click", () => {
    deleteSelectedTicket().catch(() => {});
  });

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

  $("grafana-config-form").addEventListener("input", () => {
    state.dirtyGrafanaConfig = true;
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
      state.dirtyGrafanaConfig = false;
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

  $("btn-refresh-tickets")?.addEventListener("click", loadTickets);

  $("grafana-inspect-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadGrafanaInspect();
  });

  $("btn-refresh-reviews").addEventListener("click", () => {
    loadReviews();
  });

  for (const cb of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll(".level-filter"))) {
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
      state.dirtyReview = true;
    }
  });

  $("btn-save-review").addEventListener("click", saveCurrentReview);
  $("btn-address-review").addEventListener("click", () => {
    addressReviewComments().catch((err) =>
      setResultBox($("review-post-result"), "err", err.message)
    );
  });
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

  $("btn-refresh-cli-models").addEventListener("click", () => loadCliModels(true));
  $("btn-new-preset").addEventListener("click", createNewPreset);
  // Every control in the preset editor edits the draft (selects fire "change").
  for (const evName of ["input", "change"]) {
    $("preset-detail").addEventListener(evName, () => {
      if (state.presetDraft) state.dirtyPreset = true;
    });
  }
  $("preset-name").addEventListener("input", () => {
    if (state.presetDraft) {
      state.presetDraft.name = $("preset-name").value;
      $("preset-editor-title").textContent = state.presetDraft.name || "Untitled Preset";
    }
  });
  $("preset-desc").addEventListener("input", () => {
    if (state.presetDraft) {
      state.presetDraft.description = $("preset-desc").value;
    }
  });
  $("preset-engine").addEventListener("change", () => {
    if (!state.presetDraft) return;
    switchDraftEngine($("preset-engine").value);
  });
  $("preset-diff-mode")?.addEventListener("change", () => {
    if (!state.presetDraft) return;
    state.presetDraft.diffMode =
      $("preset-diff-mode").value === "summary" ? "summary" : "full";
  });
  $("btn-save-preset").addEventListener("click", saveSelectedPreset);
  $("btn-delete-preset").addEventListener("click", openDeletePresetConfirm);
  $("btn-cancel-delete-preset").addEventListener("click", () => {
    $("preset-delete-confirm").hidden = true;
  });
  $("btn-confirm-delete-preset").addEventListener("click", deleteSelectedPreset);
  $("btn-use-preset-chat").addEventListener("click", () => {
    const id = state.selectedPresetId || state.presets[0]?.id;
    if (id && state.currentSession) {
      state.currentSession.presetId = id;
    }
    syncChatPresetOptions();
    renderChatHeader();
    state.activateTab?.("tab-chat");
  });

  $("btn-new-chat").addEventListener("click", createNewChatSession);
  $("btn-empty-new-chat").addEventListener("click", createNewChatSession);
  $("btn-empty-edit-presets").addEventListener("click", () => state.activateTab?.("tab-presets"));
  $("btn-goto-presets").addEventListener("click", () => {
    const chosenId = $("chat-preset-select").value;
    if (chosenId && chosenId !== state.selectedPresetId && confirmDiscardChanges(state.dirtyPreset, "preset edits")) {
      selectPreset(chosenId);
    }
    state.activateTab?.("tab-presets");
  });
  $("btn-rename-chat").addEventListener("click", () => {
    if ($("chat-more-menu")) $("chat-more-menu").hidden = true;
    openChatRenameBar();
  });
  $("btn-cancel-rename-chat").addEventListener("click", () => {
    $("chat-rename-bar").hidden = true;
  });
  $("chat-rename-bar").addEventListener("submit", async (event) => {
    event.preventDefault();
    await saveChatRename();
  });
  $("chat-rename-input").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      $("chat-rename-bar").hidden = true;
    }
  });
  $("btn-delete-chat").addEventListener("click", () => {
    if ($("chat-more-menu")) $("chat-more-menu").hidden = true;
    if (!state.currentSession) return;
    $("chat-delete-summary").textContent =
      `Delete session "${state.currentSession.title || "New Chat"}" and its saved turns?`;
    $("chat-delete-confirm").hidden = false;
  });
  $("btn-cancel-delete-chat").addEventListener("click", () => {
    $("chat-delete-confirm").hidden = true;
  });
  $("btn-confirm-delete-chat").addEventListener("click", () => {
    $("chat-delete-confirm").hidden = true;
    deleteCurrentChatSession().catch((err) =>
      setResultBox($("chat-banner"), "err", err.message)
    );
  });
  $("btn-save-chat-summary").addEventListener("click", openSaveSummaryPanel);
  $("btn-summary-cancel").addEventListener("click", closeSaveSummaryPanel);
  $("btn-summary-save-memory").addEventListener("click", saveSummaryToMemory);
  $("btn-summary-save-ticket").addEventListener("click", saveSummaryToTicket);
  $("btn-goto-memory").addEventListener("click", () => {
    state.activateTab?.("tab-workspace");
    loadWorkspaceMemory().catch(() => {});
    $("workspace-memory-panel")?.scrollIntoView({ block: "start" });
  });
  $("btn-prune-chats").addEventListener("click", togglePruneBar);
  $("chat-prune-rule").addEventListener("change", refreshPrunePreview);
  $("btn-confirm-prune-chats").addEventListener("click", executePruneChats);
  $("btn-cancel-prune-chats").addEventListener("click", () => {
    $("chat-prune-bar").hidden = true;
  });
  $("btn-reload-memory").addEventListener("click", () => {
    if (!confirmDiscardChanges(state.dirtyMemory, "memory edits")) return;
    loadWorkspaceMemory({ force: true }).catch((err) =>
      setResultBox($("memory-save-result"), "err", err.message)
    );
  });
  $("btn-compact-memory").addEventListener("click", compactWorkspaceMemory);
  $("btn-save-memory").addEventListener("click", saveWorkspaceMemory);
  $("memory-editor").addEventListener("input", () => {
    state.dirtyMemory = true;
    $("memory-save-result").hidden = true;
  });
  $("btn-pick-projects-root").addEventListener("click", pickProjectsRoot);
  $("btn-clear-projects-root").addEventListener("click", clearProjectsRoot);
  $("btn-chat-projects")?.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleProjectPopover();
  });
  $("chat-project-filter")?.addEventListener("input", renderProjectChecklist);
  $("chat-project-checklist")?.addEventListener("change", (event) => {
    handleProjectChecklistChange(event.target);
  });
  $("chat-preset-select").addEventListener("change", () => {
    if (state.currentSession) {
      state.currentSession.presetId = $("chat-preset-select").value;
    }
    renderChatHeader();
  });
  $("chat-mode-select").addEventListener("change", renderChatHeader);

  $("chat-prompt").addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      $("chat-composer").requestSubmit();
    }
  });

  $("btn-attach-chat").addEventListener("click", () => {
    $("chat-file-input").click();
  });

  $("chat-file-input").addEventListener("change", (event) => {
    const files = Array.from(event.target.files || []);
    if (files.length > 0) queueChatAttachments(files);
    event.target.value = "";
  });

  $("chat-prompt").addEventListener("paste", (event) => {
    const items = Array.from(event.clipboardData?.items || []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      event.preventDefault();
      queueChatAttachments(files);
    }
  });

  const composerEl = $("chat-composer");
  composerEl.addEventListener("dragover", (event) => {
    event.preventDefault();
    composerEl.classList.add("is-dragover");
  });
  composerEl.addEventListener("dragleave", (event) => {
    if (!composerEl.contains(event.relatedTarget)) {
      composerEl.classList.remove("is-dragover");
    }
  });
  composerEl.addEventListener("drop", (event) => {
    event.preventDefault();
    composerEl.classList.remove("is-dragover");
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length > 0) queueChatAttachments(files);
  });

  $("chat-composer").addEventListener("submit", (event) => {
    event.preventDefault();
    sendChatTurn();
  });

  $("btn-stop-chat").addEventListener("click", async () => {
    // A post-deploy run shares the busy state but streams its own session.
    if (!state.chatAbort) {
      await stopPostDeployCheck();
      return;
    }
    const id = state.currentSession?.id;
    if (id) {
      try {
        await apiJson(`/api/chat/sessions/${encodeURIComponent(id)}/stop`, {
          method: "POST",
        });
      } catch {
        // Fall through to local stream abort if stop request fails.
      }
    }
    state.chatAbort?.abort();
  });

  $("post-deploy-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    runPostDeployCheck();
  });
  $("btn-pd-mode-deploy")?.addEventListener("click", () => setObservabilityMode("deploy"));
  $("btn-pd-mode-investigate")?.addEventListener("click", () => setObservabilityMode("investigate"));
  $("pd-profile-select")?.addEventListener("change", applySelectedPostDeployProfile);
  $("btn-save-pd-profile")?.addEventListener("click", () => savePostDeployProfile());
  $("btn-delete-pd-profile")?.addEventListener("click", deleteSelectedPostDeployProfile);
  $("btn-stop-post-deploy")?.addEventListener("click", stopPostDeployCheck);
  $("btn-post-deploy-open-chat")?.addEventListener("click", openPostDeployInChat);
  wireObservabilityEvents();
  wireKubeTimelineEvents();
  wirePubsubInventoryEvents();

  $("playbook-editor")?.addEventListener("input", () => {
    state.dirtyPlaybook = true;
    $("playbook-dirty-badge").hidden = false;
    $("playbook-save-result").hidden = true;
  });
  $("btn-save-playbook")?.addEventListener("click", saveSelectedPlaybook);
  $("btn-delete-playbook")?.addEventListener("click", openDeletePlaybookConfirm);
  $("btn-cancel-delete-playbook")?.addEventListener("click", () => {
    $("playbook-delete-confirm").hidden = true;
  });
  $("btn-confirm-delete-playbook")?.addEventListener("click", deleteSelectedPlaybook);
  $("btn-run-playbook-chat")?.addEventListener("click", runSelectedPlaybookInChat);
  $("btn-new-playbook")?.addEventListener("click", openNewPlaybookBar);
  $("btn-cancel-new-playbook")?.addEventListener("click", closeNewPlaybookBar);
  $("btn-create-playbook")?.addEventListener("click", createCustomPlaybook);
  $("playbook-new-name")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      createCustomPlaybook();
    }
  });
}
