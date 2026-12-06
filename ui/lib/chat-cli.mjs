// @ts-check
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
export const ENGINES = new Set(["agy", "claude"]);

export function stripAnsi(text) {
  return String(text || "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r/g, "\n");
}

/**
 * Parse lines printed by `agy models` into structured `{ id, label }` items.
 */
export function parseAgyModels(output) {
  const clean = stripAnsi(output);
  const models = [];
  const seen = new Set();
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^Fetching available models/i.test(line)) continue;
    // When piped (non-TTY), `agy models` uses a single tab; interactive TTY uses 2+ spaces.
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]{1,80})(?:\t+|\s{2,})(.+)$/);
    if (!match) continue;
    const [, id, label] = match;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: label.trim() });
  }
  return models;
}

/**
 * Locate a CLI executable across PATH and common user/macOS bin directories.
 */
export function resolveCliBinary(name, env = process.env, homeDir = "") {
  const dirs = [
    ...String(env.PATH || "")
      .split(path.delimiter)
      .filter(Boolean),
    homeDir ? path.join(homeDir, ".local", "bin") : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning fallback directories.
    }
  }
  return null;
}

export function buildExecEnv(env, binaryPath) {
  const binDir = binaryPath ? path.dirname(binaryPath) : "";
  const existingPath = String(env.PATH || "");
  if (!binDir || existingPath.split(path.delimiter).includes(binDir)) {
    return env;
  }
  return {
    ...env,
    PATH: existingPath ? `${binDir}${path.delimiter}${existingPath}` : binDir,
  };
}

/**
 * @param {string} binary
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 */
export function execText(binary, args, { env, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      env: buildExecEnv(env || process.env, binary),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      resolve({ ok: false, stdout, stderr, error: `${path.basename(binary)} timed out.` });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        stdout,
        stderr,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        stdout,
        stderr,
        error: code === 0 ? null : (stderr || stdout || `Exited with ${code}`).trim(),
      });
    });
  });
}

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
    throw Object.assign(new Error('Preset engine must be "agy" or "claude".'), {
      status: 400,
    });
  }
  const models = {};
  const rawModels = raw.models && typeof raw.models === "object" ? raw.models : {};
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
  return {
    id,
    name,
    engine,
    description: String(raw.description || "").trim().slice(0, 300),
    models,
    builtIn: Boolean(raw.builtIn),
  };
}

/**
 * Normalize one line from `agy --output-format stream-json` or `claude --output-format stream-json`.
 * Events are a loose union keyed by `type`.
 * @returns {Array<Record<string, any>>}
 */
export function normalizeCliStreamLine(engine, rawLine) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (engine === "agy") {
    if (parsed.event === "init") {
      return [
        {
          type: "init",
          externalConvId: parsed.conversation_id || null,
          model: parsed.init?.model || null,
          mode: parsed.init?.permission_mode || null,
        },
      ];
    }
    if (parsed.event === "step_update" && parsed.step_update) {
      const su = parsed.step_update;
      if (su.step_type === "agent_response") {
        const events = [];
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          events.push({ type: "delta", text: su.text_delta });
        }
        if (su.state === "DONE" && su.usage) {
          events.push({
            type: "usage",
            durationSeconds: su.duration_seconds ?? null,
            usage: su.usage,
          });
        }
        return events;
      }
      if (su.step_type === "tool") {
        return [
          {
            type: "tool",
            stepIndex: su.step_index,
            state: su.state || "ACTIVE",
            name: su.tool_name || su.tool_info?.name || "tool",
            parameters: su.tool_info?.parameters || null,
            output: typeof su.tool_info?.output === "string" ? su.tool_info.output : null,
            durationSeconds: su.duration_seconds ?? null,
          },
        ];
      }
    }
    if (parsed.event === "result" && parsed.result) {
      return [
        {
          type: "result",
          externalConvId: parsed.result.conversation_id || null,
          status: parsed.result.status || "SUCCESS",
          text: parsed.result.response || "",
          durationSeconds: parsed.result.duration_seconds ?? null,
          usage: parsed.result.usage || null,
        },
      ];
    }
    return [];
  }

  // Claude Code `--output-format stream-json --verbose`
  if (parsed.type === "system" && parsed.subtype === "init") {
    return [
      {
        type: "init",
        externalConvId: parsed.session_id || null,
        model: parsed.model || null,
      },
    ];
  }
  if (parsed.type === "assistant" && Array.isArray(parsed.message?.content)) {
    const out = [];
    const isSubagent = Boolean(parsed.parent_tool_use_id);
    for (const block of parsed.message.content) {
      if (block.type === "text" && block.text && !isSubagent) {
        out.push({ type: "delta", text: block.text, isBlock: true });
      } else if (block.type === "tool_use") {
        out.push({
          type: "tool",
          stepIndex: block.id || 0,
          state: "DONE",
          name: block.name || "tool",
          parameters: block.input || null,
          output: null,
        });
      }
    }
    return out;
  }
  if (parsed.type === "control_request" && parsed.request_id) {
    const req = parsed.request || {};
    if (req.subtype === "can_use_tool" && typeof req.tool_name === "string") {
      return [
        {
          type: "permission_request",
          requestId: String(parsed.request_id),
          toolName: req.tool_name,
          input: req.input && typeof req.input === "object" ? req.input : {},
          reason: typeof req.decision_reason === "string" ? req.decision_reason : "",
        },
      ];
    }
    return [];
  }
  if (parsed.type === "control_cancel_request" && parsed.request_id) {
    return [{ type: "permission_cancel", requestId: String(parsed.request_id) }];
  }
  if (parsed.type === "result") {
    return [
      {
        type: "result",
        externalConvId: parsed.session_id || null,
        status: parsed.is_error ? "ERROR" : "SUCCESS",
        text: parsed.result || "",
        durationSeconds:
          typeof parsed.duration_ms === "number" ? parsed.duration_ms / 1000 : null,
        usage: parsed.usage || null,
      },
    ];
  }
  return [];
}

export function isExistingDir(dir) {
  try {
    return Boolean(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// Empty/absent input returns "" (caller falls back); explicit bad paths are rejected.
export function resolveRequestedWorkspaceDir(raw) {
  const requested = String(raw ?? "").trim();
  if (!requested) return "";
  if (!isExistingDir(requested)) {
    throw Object.assign(
      new Error(`Workspace directory does not exist or is not a directory: ${requested}`),
      { status: 400 }
    );
  }
  return path.resolve(requested);
}

export function sendSse(res, eventName, payload) {
  if (res.writableEnded) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export function buildClaudeAgentsJson(pluginDir, preset) {
  const agentsDir = path.join(pluginDir, "agents");
  if (!fs.existsSync(agentsDir)) return null;
  const result = {};
  for (const role of CHAT_ROLES) {
    const fp = path.join(agentsDir, `${role}.md`);
    if (!fs.existsSync(fp)) continue;
    const raw = fs.readFileSync(fp, "utf8");
    let description = `xtack ${role} specialist`;
    let body = raw.trim();
    const toolFields = {};
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (fm) {
      const descLine = fm[1].match(/^description:\s*(.+)$/m);
      if (descLine) description = descLine[1].trim().replace(/^["']|["']$/g, "");
      // Carry tool restrictions (e.g. read-only roles) into the --agents JSON.
      for (const key of ["tools", "disallowedTools"]) {
        const line = fm[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
        const list = line
          ? line[1].replace(/[[\]"']/g, "").split(",").map((t) => t.trim()).filter(Boolean)
          : [];
        if (list.length > 0) toolFields[key] = list;
      }
      body = fm[2].trim();
    }
    const model = preset?.models?.[role];
    result[role] = {
      description,
      prompt: body,
      ...toolFields,
      ...(model && model !== "default" ? { model } : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : null;
}
