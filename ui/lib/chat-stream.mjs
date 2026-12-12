// @ts-check
// Parsing of CLI output (agy/claude stream-json lines, `agy models`) and SSE writing.

/** Max characters of one Claude tool result kept on its tool row (session JSON + context file). */
export const CLAUDE_TOOL_OUTPUT_MAX_CHARS = 8000;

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
      const stepType = String(su.step_type || "");
      const isSubagentStep =
        Boolean(su.subagent_info) ||
        (/subagent|delegate/i.test(stepType) && stepType !== "agent_response");
      if (stepType === "tool" || isSubagentStep || su.tool_name || su.tool_info?.name) {
        const rawErr = su.error ?? su.tool_info?.error ?? su.error_message;
        const errText =
          typeof rawErr === "string" && rawErr.trim() ? rawErr.trim() : null;
        return [
          {
            type: "tool",
            stepIndex: su.step_index,
            state: su.state || "ACTIVE",
            name:
              su.tool_name ||
              su.tool_info?.name ||
              (isSubagentStep ? "invoke_subagent" : stepType || "tool"),
            parameters: su.tool_info?.parameters || su.subagent_info || null,
            output: typeof su.tool_info?.output === "string" ? su.tool_info.output : null,
            error: errText,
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
  // Tool results come back as `user` messages; keep their text (capped) on the matching tool row
  // so the session context file can hand Claude-fetched data to other engines and subagents.
  if (parsed.type === "user" && Array.isArray(parsed.message?.content)) {
    const out = [];
    for (const block of parsed.message.content) {
      if (block?.type !== "tool_result" || !block.tool_use_id) continue;
      const text =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
          ? block.content
              .filter((c) => c?.type === "text" && typeof c.text === "string")
              .map((c) => c.text)
              .join("\n")
          : "";
      if (!text.trim()) continue;
      const capped =
        text.length > CLAUDE_TOOL_OUTPUT_MAX_CHARS
          ? `${text.slice(0, CLAUDE_TOOL_OUTPUT_MAX_CHARS)}\n... [truncated]`
          : text;
      out.push({
        type: "tool",
        stepIndex: block.tool_use_id,
        output: block.is_error ? `[tool error] ${capped}` : capped,
      });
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

export function sendSse(res, eventName, payload) {
  if (res.writableEnded) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}
