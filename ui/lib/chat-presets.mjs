// @ts-check
// Chat constants, ID validation, and built-in/local preset construction and sanitizing.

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

export const CLAUDE_MODEL_ALIASES = [
  { id: "default", label: "Account Default", family: "alias" },
  { id: "best", label: "Best Available Tier", family: "alias" },
  { id: "sonnet", label: "Latest Sonnet", family: "alias" },
  { id: "opus", label: "Latest Opus", family: "alias" },
  { id: "haiku", label: "Latest Haiku", family: "alias" },
  { id: "fable", label: "Latest Fable", family: "alias" },
  { id: "opusplan", label: "Opus Plan + Sonnet Execute", family: "alias" },
];

export const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const AGY_MODES = new Set(["plan", "accept-edits", "auto", "manual"]);
export const ENGINES = new Set(["agy", "claude", "hybrid"]);

export const HYBRID_DEFAULT_ROLE_ENGINES = {
  chief: "claude",
  explorer: "agy",
  investigator: "agy",
  architect: "claude",
  challenger: "claude",
  developer: "claude",
  verifier: "claude",
  reviewer: "agy",
};

export function pickPreferredModel(models, patterns, fallback) {
  for (const pat of patterns) {
    const hit = models.find((m) => pat.test(m.id));
    if (hit) return hit.id;
  }
  return models[0]?.id || fallback;
}

export function buildDefaultPresets(agyModels = []) {
  const agyFast = pickPreferredModel(
    agyModels,
    [/gemini-4-hydrogen-low/i, /gemini-4-hydrogen-medium/i, /low$/i],
    "gemini-4-hydrogen-low"
  );
  const agyMid = pickPreferredModel(
    agyModels,
    [/gemini-4-hydrogen-medium/i, /gemini-4-carbon-medium/i, /medium$/i],
    agyFast
  );
  const agyDeep = pickPreferredModel(
    agyModels,
    [/gemini-4-neon-high/i, /gemini-4-carbon-high/i, /gemini-4-hydrogen-high/i],
    agyMid
  );
  const agyOrch = pickPreferredModel(
    agyModels,
    [/gemini-pro-orchestrator/i, /gemini-4-hydrogen-medium/i],
    agyMid
  );
  const agyClaudeMid = pickPreferredModel(
    agyModels,
    [/claude-sonnet-.*medium/i, /claude-sonnet-.*high/i, /claude-sonnet/i],
    agyDeep
  );
  const agyClaudeDeep = pickPreferredModel(
    agyModels,
    [/claude-opus-.*high/i, /claude-opus-.*medium/i, /claude-opus/i],
    agyClaudeMid
  );

  return [
    {
      id: "agy-balanced",
      name: "Antigravity Balanced",
      engine: "agy",
      diffMode: "full",
      description:
        "Balanced Antigravity routing: lightweight model for scouting and deeper reasoning for architecture, coding, and audit.",
      models: {
        chief: agyOrch,
        explorer: agyFast,
        investigator: agyDeep,
        architect: agyDeep,
        challenger: agyDeep,
        developer: agyMid,
        verifier: agyDeep,
        reviewer: agyDeep,
      },
      builtIn: true,
    },
    {
      id: "agy-fast",
      name: "Antigravity Fast",
      engine: "agy",
      diffMode: "summary",
      description:
        "Low-latency, low-quota preset across all roles for /xtack-explain, quick diffs, and log lookup.",
      models: {
        chief: agyFast,
        explorer: agyFast,
        investigator: agyMid,
        architect: agyMid,
        challenger: agyMid,
        developer: agyFast,
        verifier: agyFast,
        reviewer: agyMid,
      },
      builtIn: true,
    },
    {
      id: "agy-claude",
      name: "Antigravity Claude Tier",
      engine: "agy",
      diffMode: "full",
      description:
        "Runs Claude models provisioned inside your Antigravity account via agy CLI.",
      models: {
        chief: agyClaudeMid,
        explorer: agyFast,
        investigator: agyClaudeMid,
        architect: agyClaudeDeep,
        challenger: agyClaudeDeep,
        developer: agyClaudeMid,
        verifier: agyClaudeDeep,
        reviewer: agyClaudeDeep,
      },
      builtIn: true,
    },
    {
      id: "claude-balanced",
      name: "Claude Code CLI",
      engine: "claude",
      diffMode: "full",
      description:
        "Uses Claude CLI tier aliases (sonnet, haiku, opus) that automatically track your latest active Anthropic subscription models.",
      models: {
        chief: "sonnet",
        explorer: "haiku",
        investigator: "sonnet",
        architect: "opus",
        challenger: "opus",
        developer: "sonnet",
        verifier: "sonnet",
        reviewer: "opus",
      },
      builtIn: true,
    },
    {
      id: "hybrid-balanced",
      name: "Hybrid (Claude + AGY MCP)",
      engine: "hybrid",
      diffMode: "full",
      description:
        "Assigns MCP roles (explorer, investigator, reviewer) to Antigravity CLI and planning/coding/audit roles (chief, architect, challenger, developer, verifier) to Claude Code CLI.",
      roleEngines: { ...HYBRID_DEFAULT_ROLE_ENGINES },
      models: {
        chief: "sonnet",
        explorer: agyFast,
        investigator: agyDeep,
        architect: "opus",
        challenger: "opus",
        developer: "sonnet",
        verifier: "sonnet",
        reviewer: agyDeep,
      },
      builtIn: true,
    },
  ];
}

export function validateSafeId(raw, label) {
  const val = String(raw || "").trim();
  if (!SAFE_ID_RE.test(val)) {
    throw Object.assign(new Error(`Invalid ${label}.`), { status: 400 });
  }
  return val;
}

export function sanitizePreset(raw, idOverride) {
  if (!raw || typeof raw !== "object") {
    throw Object.assign(new Error("Preset body must be a JSON object."), {
      status: 400,
    });
  }
  const id = validateSafeId(idOverride || raw.id, "preset id");
  const name = String(raw.name || id).trim().slice(0, 80);
  if (!name) {
    throw Object.assign(new Error("Preset name is required."), { status: 400 });
  }
  const engine = String(raw.engine || "agy").trim().toLowerCase();
  if (!ENGINES.has(engine)) {
    throw Object.assign(
      new Error('Preset engine must be "agy", "claude", or "hybrid".'),
      { status: 400 }
    );
  }
  const diffMode =
    String(raw.diffMode || "full").trim().toLowerCase() === "summary"
      ? "summary"
      : "full";
  /** @type {Record<string, string>} */
  const models = {};
  const rawModels = raw.models && typeof raw.models === "object" ? raw.models : {};
  /** @type {Record<string, "agy" | "claude"> | undefined} */
  let roleEngines;
  if (engine === "hybrid") {
    const rawRoleEngines =
      raw.roleEngines && typeof raw.roleEngines === "object" ? raw.roleEngines : {};
    roleEngines = {};
    for (const role of CHAT_ROLES) {
      const re = String(rawRoleEngines[role] || "").trim().toLowerCase();
      roleEngines[role] =
        re === "agy" || re === "claude"
          ? re
          : HYBRID_DEFAULT_ROLE_ENGINES[role] || "claude";
    }
    const claudeAliasIds = new Set(CLAUDE_MODEL_ALIASES.map((a) => a.id));
    const fallbackAgy =
      String(raw.mcpModel || "").trim().slice(0, 120) || "gemini-4-neon-high";
    const fallbackClaude =
      (roleEngines.chief === "claude" && String(rawModels.chief || "").trim()) || "sonnet";
    for (const role of CHAT_ROLES) {
      let val = String(rawModels[role] || "").trim().slice(0, 120);
      // Bare Claude CLI aliases (haiku/sonnet/opus) are invalid on agy CLI; replace with an AGY model.
      if (roleEngines[role] === "agy" && claudeAliasIds.has(val)) {
        val = "";
      }
      models[role] =
        val ||
        (roleEngines[role] === "agy"
          ? role === "explorer"
            ? "gemini-4-hydrogen-low"
            : fallbackAgy
          : fallbackClaude);
    }
  } else {
    for (const role of CHAT_ROLES) {
      const val = String(rawModels[role] || "").trim();
      if (val) models[role] = val.slice(0, 120);
    }
    if (!models.chief) {
      models.chief = engine === "claude" ? "sonnet" : "gemini-4-hydrogen-medium";
    }
    for (const role of CHAT_ROLES) {
      if (!models[role]) models[role] = models.chief;
    }
  }
  const clean = {
    id,
    name,
    engine,
    diffMode,
    description: String(raw.description || "").trim().slice(0, 300),
    models,
    builtIn: Boolean(raw.builtIn),
  };
  if (engine === "hybrid") {
    clean.roleEngines = roleEngines;
  }
  return clean;
}
