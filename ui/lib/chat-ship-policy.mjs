// @ts-check
// AGY command permission policy: read-only git/gh/arc allow rules and confirmed ship actions.
import { HYBRID_FOLLOWUP_ACK_RE } from "./chat-routing.mjs";

// Shell-safe argument grammar for AGY `command(regex:...)` allow rules. One argument is a run of
// unquoted characters without shell metacharacters, double-quoted text without `$`, backtick,
// backslash, or `"`, or single-quoted text. Arguments are separated by spaces/tabs only (never
// newlines) and every rule is anchored, so chaining (`;`, `&&`, `|`), command substitution,
// redirection, and globbing never match. Lookarounds are avoided so RE2-style engines accept it.
const AGY_SAFE_ARG = "(?:[A-Za-z0-9_./:=@%,~^+-]|\"[^\"\\\\$`]*\"|'[^']*')+";
const AGY_SAFE_ARGS = `(?:[ \\t]+${AGY_SAFE_ARG})*`;
const AGY_CD_PREFIX = `(?:cd[ \\t]+${AGY_SAFE_ARG}[ \\t]+&&[ \\t]+)?`;
const AGY_GIT_C_DIR = `(?:[ \\t]+-C[ \\t]+${AGY_SAFE_ARG})?`;
// `git push [-u] [<remote> [<src>[:<dst>]]]` only: no flags such as --force/--delete/--tags,
// and no `+ref` (forced update) or `:ref` (remote branch delete) refspecs.
const AGY_GIT_REMOTE = "[A-Za-z0-9_][A-Za-z0-9_.-]*";
const AGY_GIT_REF = "[A-Za-z0-9_][A-Za-z0-9_./-]*";

/** Read-only `git`/`gh`/`arc` command allow rules granted to every AGY turn. */
export const AGY_READ_ONLY_COMMAND_ALLOW_RULES = [
  `command(regex:^git${AGY_GIT_C_DIR}[ \\t]+(?:(?:status|log|diff|show|rev-parse|ls-files)${AGY_SAFE_ARGS}|branch(?:[ \\t]+(?:--show-current|--list|-a|--all|-r|--remotes|-v|-vv|--verbose|--no-color))*)$)`,
  // `gh auth status` takes no extra flags so `--show-token` can never print the token.
  `command(regex:^gh[ \\t]+(?:(?:pr[ \\t]+(?:view|diff|list|checks|status)|issue[ \\t]+(?:view|list)|repo[ \\t]+view|search[ \\t]+(?:prs|issues))${AGY_SAFE_ARGS}|auth[ \\t]+status)$)`,
  // Bare `arc branch` lists branches; with arguments it creates or switches them.
  `command(regex:^${AGY_CD_PREFIX}arc[ \\t]+(?:(?:list|which|version)${AGY_SAFE_ARGS}|branch)$)`,
];

const AGY_CONFIRMED_SHIP_RULES = [
  {
    proposalRe: /\barc\s+diff\b/i,
    allowRule: `command(regex:^${AGY_CD_PREFIX}arc[ \\t]+diff${AGY_SAFE_ARGS}$)`,
  },
  {
    proposalRe: /\bgh\s+pr\s+create\b/i,
    allowRule: `command(regex:^${AGY_CD_PREFIX}gh[ \\t]+pr[ \\t]+create${AGY_SAFE_ARGS}$)`,
  },
  {
    proposalRe: /\bgit\s+push\b/i,
    allowRule: `command(regex:^${AGY_CD_PREFIX}git${AGY_GIT_C_DIR}[ \\t]+push(?:[ \\t]+(?:-u|--set-upstream))?(?:[ \\t]+${AGY_GIT_REMOTE}(?:[ \\t]+${AGY_GIT_REF}(?::${AGY_GIT_REF})?)?)?$)`,
  },
];

/**
 * Grant narrow command allow rules for confirmed external ship actions (`arc diff`,
 * `gh pr create`, `git push`) only after the previous turn proposed them and the user
 * replied with explicit confirmation in non-plan mode.
 * Accepts either the last assistant text or full `priorTurns` (skipping stopped/errored retries).
 * @param {string} prompt
 * @param {string | Array<Record<string, any>>} assistantOrTurns
 * @param {string} mode
 * @returns {string[]}
 */
export function buildAgyConfirmedShipAllowRules(prompt, assistantOrTurns, mode) {
  if (mode === "plan") return [];
  const cur = String(prompt || "").trim();
  const prevTexts = Array.isArray(assistantOrTurns)
    ? assistantOrTurns
        .slice(-8)
        .filter(
          (t) =>
            t?.who === "assistant" &&
            t.status !== "ERROR" &&
            t.status !== "STOPPED" &&
            String(t.text || "").trim()
        )
        .map((t) => String(t.text))
    : [String(assistantOrTurns || "")].filter(Boolean);
  if (!cur || prevTexts.length === 0) return [];
  // Ignore CLI flags like `--no-ansi` when checking for natural-language negation words.
  if (/(?:^|\s)(?:jangan|don'?t|do\s+not|stop|cancel|batal|tidak|no|skip)(?:\s|$|[.,!?])/i.test(cur)) {
    return [];
  }
  const shortAck = HYBRID_FOLLOWUP_ACK_RE.test(cur);
  const explicitAck =
    shortAck || /\b(?:ya|yes|ok|oke|confirm|proceed|go|lanjut|boleh|jalankan|run)\b/i.test(cur);
  if (!explicitAck) return [];
  const prevCombined = prevTexts.join("\n");
  const rules = [];
  for (const entry of AGY_CONFIRMED_SHIP_RULES) {
    if (entry.proposalRe.test(prevCombined) && (shortAck || entry.proposalRe.test(cur))) {
      rules.push(entry.allowRule);
    }
  }
  return rules;
}
