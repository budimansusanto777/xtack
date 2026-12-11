// @ts-check
export const EM_PRESET = `# Reviewer Persona (Engineering Manager)

- **Voice**: pragmatic Engineering Manager focused on delivery risk, scope discipline, operational readiness, and mentoring.
- **Style**: direct and constructive; flag scope creep, missing rollout or monitoring plans, and ownership gaps while keeping technical blockers sharp.
- **Priority**: safe delivery, clear maintainability, and actionable feedback teammates can resolve quickly.
`;

export const CHAT_ROLES = [
  "chief",
  "explorer",
  "investigator",
  "architect",
  "challenger",
  "developer",
  "verifier",
  "reviewer",
];

export const state = {
  status: null,
  roles: [],
  selectedRole: null,
  dirtyPersona: false,
  playbooks: [],
  selectedPlaybook: null,
  dirtyPlaybook: false,
  tickets: [],
  selectedTicket: null,
  selectedTicketDir: "",
  reviews: [],
  currentReview: null,
  dirtyReview: false,
  visibleLevels: new Set(["high", "medium", "low"]),
  expandedFindings: new Set(),
  drawerInitialized: false,
  activateTab: null,
  // Shape comes from GET /api/chat/models; kept loose on purpose.
  cliCatalog: /** @type {any} */ ({
    agy: { installed: false, version: null, models: [], error: null },
    claude: { installed: false, version: null, loggedIn: false, aliases: [], error: null },
  }),
  presets: [],
  selectedPresetId: null,
  presetDraft: null,
  dirtyPreset: false,
  dirtyGrafanaConfig: false,
  chatSessions: [],
  currentSession: null,
  chatStreaming: false,
  chatAbort: null,
  pendingAttachments: [],
  workspaceMemory: null,
  dirtyMemory: false,
  projects: [],
  projectsRoot: "",
  selectedProjectDirs: /** @type {string[]} */ ([]),
};
