// @ts-check
import { $, setResultBox } from "./util.js";
import { initTabs, initTheme, loadStatus } from "./setup.js";
import { loadRoles } from "./roles.js";
import { loadPlaybooks } from "./playbooks.js";
import { loadTickets } from "./tickets.js";
import { loadReviews } from "./reviews.js";
import { loadCliModels, loadPresets } from "./presets.js";
import { loadProjects } from "./projects.js";
import { loadWorkspaceMemory } from "./memory.js";
import { loadChatSessions } from "./chat.js";
import { loadPostDeployProfiles, syncPostDeployDefaults } from "./post-deploy.js";
import { initObservability, loadObservabilityState } from "./observability.js";
import { wireEvents } from "./events.js";

async function boot() {
  initTheme();
  initTabs();
  initObservability();
  wireEvents();
  try {
    await Promise.all([
      loadStatus().then(syncPostDeployDefaults),
      loadRoles(),
      loadPlaybooks(),
      loadTickets(),
      loadReviews(),
      loadWorkspaceMemory(),
      loadProjects(),
      loadPostDeployProfiles(),
      loadObservabilityState(),
    ]);
  } catch (err) {
    setResultBox($("grafana-test-result"), "err", err.message);
  }
  loadCliModels()
    .then(() => Promise.all([loadPresets(), loadChatSessions()]))
    .catch((err) => {
      $("cli-catalog-summary").textContent = err.message;
    });
}

boot();
