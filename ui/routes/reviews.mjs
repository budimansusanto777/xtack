// @ts-check
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../lib/config.mjs";
import { readJsonBody, sendJson } from "../lib/http.mjs";

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_EVENTS = new Set(["COMMENT", "REQUEST_CHANGES", "APPROVE"]);

/**
 * Parse a unified diff into per-file hunk line ranges, keyed by the new (post-patch)
 * path, falling back to the old path for deletions. Best-effort only: line-range
 * containment, not an AST diff.
 * @returns {Map<string, Array<{ startLeft: number, endLeft: number, startRight: number, endRight: number }>>}
 */
export function parseUnifiedDiffRanges(diffText) {
  const ranges = new Map();
  let currentFile = null;
  for (const line of String(diffText || "").split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      currentFile = p === "/dev/null" ? null : p.replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      if (!currentFile && p !== "/dev/null") {
        // Deletion: only the old path is meaningful.
        currentFile = p.replace(/^a\//, "");
      }
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk && currentFile) {
      const startLeft = Number(hunk[1]);
      const leftLen = hunk[2] !== undefined ? Number(hunk[2]) : 1;
      const startRight = Number(hunk[3]);
      const rightLen = hunk[4] !== undefined ? Number(hunk[4]) : 1;
      const list = ranges.get(currentFile) || [];
      list.push({
        startLeft,
        endLeft: leftLen > 0 ? startLeft + leftLen - 1 : startLeft,
        startRight,
        endRight: rightLen > 0 ? startRight + rightLen - 1 : startRight,
      });
      ranges.set(currentFile, list);
    }
  }
  return ranges;
}

/**
 * Best-effort re-review comparison: for each inline finding, decide whether its
 * file:line is still touched by the current diff (needs re-check), untouched by
 * it (still present, unmodified region), or the file is no longer part of the
 * diff at all (resolved/reverted). Uncertain cases lean toward "needs_recheck"
 * rather than silently reporting "resolved".
 * @returns {{ findingStatuses: Record<string, string>, newFiles: string[] }}
 */
export function classifyFindingsAgainstDiff(findings, diffRanges) {
  /** @type {Record<string, string>} */
  const findingStatuses = {};
  const reviewedFiles = new Set();
  for (const f of findings) {
    if (!f.filePath || !f.lineNumber) continue;
    reviewedFiles.add(f.filePath);
    const ranges = diffRanges.get(f.filePath);
    if (!ranges) {
      findingStatuses[f.id] = "resolved";
      continue;
    }
    const touched = ranges.some((r) =>
      f.side === "LEFT"
        ? f.lineNumber >= r.startLeft && f.lineNumber <= r.endLeft
        : f.lineNumber >= r.startRight && f.lineNumber <= r.endRight
    );
    findingStatuses[f.id] = touched ? "needs_recheck" : "still_present";
  }
  const newFiles = Array.from(diffRanges.keys()).filter((f) => !reviewedFiles.has(f));
  return { findingStatuses, newFiles };
}

/** Saved PR reviews (Phabricator + GitHub): CRUD and posting. */
export function createReviewsRoutes(ctx) {
  const { options, repoDir, installDir, nowFn, clients } = ctx;

  const { createGitHubClient, createPhabClient } = clients;
  const primaryReviewsDir = path.resolve(
    options.reviewsDir || path.join(installDir, "reviews")
  );
  const reviewDirs = options.reviewsDir
    ? [primaryReviewsDir]
    : [primaryReviewsDir, path.join(repoDir, "reviews.local")];

  function normalizeLevel(raw) {
    const val = String(raw || "").trim().toLowerCase();
    if (val === "high" || val === "blocking") return "high";
    if (val === "low" || val === "nit") return "low";
    return "medium";
  }

  function normalizeSide(rawSide, isNewFile) {
    const val = String(rawSide || "").trim().toUpperCase();
    if (val === "LEFT") return "LEFT";
    if (val === "RIGHT") return "RIGHT";
    return isNewFile === false ? "LEFT" : "RIGHT";
  }

  function validateReviewId(rawId) {
    const trimmed = String(rawId || "").trim();
    if (!trimmed || trimmed.includes("..") || /[\\/]/.test(trimmed)) {
      throw Object.assign(new Error(`Invalid review ID: "${rawId}"`), {
        status: 400,
      });
    }
    const phabMatch = trimmed.match(/^D?(\d+)$/i);
    if (phabMatch) {
      return {
        revisionId: `D${phabMatch[1]}`,
        provider: "phabricator",
        numId: Number(phabMatch[1]),
      };
    }
    const ghMatch = trimmed.match(/^(gh-[A-Za-z0-9_.-]+-\d+)$/);
    if (ghMatch) {
      return {
        revisionId: ghMatch[1],
        provider: "github",
        numId: null,
      };
    }
    throw Object.assign(new Error(`Invalid review ID: "${rawId}"`), {
      status: 400,
    });
  }

  function parseOptionalPositiveInt(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  function normalizeFinding(item, idx) {
    const lineNumber = parseOptionalPositiveInt(item.lineNumber);
    const filePath =
      typeof item.filePath === "string" && item.filePath.trim()
        ? item.filePath.trim()
        : null;
    const side = normalizeSide(item.side, item.isNewFile);
    const rawStartLine = parseOptionalPositiveInt(item.startLine);
    const startLine =
      lineNumber && rawStartLine && rawStartLine < lineNumber ? rawStartLine : null;
    const startSide = startLine
      ? normalizeSide(item.startSide || side, side !== "LEFT")
      : null;

    return {
      id: String(item.id || `f${idx + 1}`),
      level: normalizeLevel(item.level),
      title: String(item.title || "").trim(),
      filePath,
      lineNumber,
      lineLength:
        Number.isInteger(Number(item.lineLength)) && Number(item.lineLength) > 1
          ? Number(item.lineLength)
          : 1,
      isNewFile: side !== "LEFT",
      side,
      startLine,
      startSide,
      content: String(item.content || "").trim(),
      selected: item.selected !== false,
    };
  }

  /**
   * Best-effort re-review check: compares the diff/commit reviewed when findings
   * were generated (existing.diffId / existing.commitId, already stored by
   * /xtack-review-pr) against the PR/Differential's current state. Never throws:
   * any fetch failure (offline, missing gh/phab auth) just skips the check.
   */
  async function computeReviewStatus(existing) {
    try {
      if (existing.provider === "github") {
        const repo = existing.repo;
        const prNumber = existing.prNumber;
        if (!GITHUB_REPO_RE.test(repo || "") || !prNumber) return null;
        const gh = createGitHubClient();
        const currentCommitId = await gh.getPrHeadSha(repo, prNumber);
        if (!existing.commitId || currentCommitId === existing.commitId) {
          return { stale: false, currentCommitId, findingStatuses: {}, newFiles: [] };
        }
        const diffText = await gh.getPrDiff(repo, prNumber);
        const ranges = parseUnifiedDiffRanges(diffText);
        const { findingStatuses, newFiles } = classifyFindingsAgainstDiff(
          existing.findings,
          ranges
        );
        return { stale: true, currentCommitId, findingStatuses, newFiles };
      }

      const numId = Number(String(existing.revisionId || "").replace(/^D/i, ""));
      if (!numId) return null;
      let client;
      try {
        const created = await createPhabClient();
        client = created.client;
        const queried = await client.call("differential.query", { ids: [numId] });
        const revisionInfo = Array.isArray(queried) ? queried[0] : null;
        const diffIds = (revisionInfo?.diffs || []).map(Number).filter(Number.isFinite);
        const currentDiffId = diffIds.length ? Math.max(...diffIds) : null;
        if (!currentDiffId || !existing.diffId || currentDiffId === existing.diffId) {
          return { stale: false, currentDiffId, findingStatuses: {}, newFiles: [] };
        }
        const diffText = await client.call("differential.getrawdiff", {
          diffID: currentDiffId,
        });
        const ranges = parseUnifiedDiffRanges(
          typeof diffText === "string" ? diffText : diffText?.diff || ""
        );
        const { findingStatuses, newFiles } = classifyFindingsAgainstDiff(
          existing.findings,
          ranges
        );
        return { stale: true, currentDiffId, findingStatuses, newFiles };
      } finally {
        client?.close?.();
      }
    } catch {
      // Best-effort: no network/auth, or unexpected API shape. Skip the check.
      return null;
    }
  }

  function findReviewPath(revisionId) {
    for (const dir of reviewDirs) {
      const candidate = path.join(dir, `${revisionId}.json`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  function readReviewFile(filePath, fallbackId) {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const findings = Array.isArray(raw.findings)
      ? raw.findings.map(normalizeFinding)
      : [];
    const inferredGithub =
      raw.provider === "github" ||
      (!raw.provider &&
        (String(raw.revisionId || fallbackId).startsWith("gh-") ||
          (raw.repo && raw.prNumber)));
    const provider = inferredGithub ? "github" : "phabricator";
    const prNumber = parseOptionalPositiveInt(raw.prNumber);
    return {
      schemaVersion:
        Number.isInteger(Number(raw.schemaVersion)) && Number(raw.schemaVersion) > 0
          ? Number(raw.schemaVersion)
          : 1,
      provider,
      revisionId: raw.revisionId || fallbackId,
      diffId: Number.isInteger(Number(raw.diffId)) ? Number(raw.diffId) : null,
      repo:
        typeof raw.repo === "string" && raw.repo.trim() ? raw.repo.trim() : null,
      prNumber,
      commitId:
        typeof raw.commitId === "string" && raw.commitId.trim()
          ? raw.commitId.trim()
          : null,
      title: String(raw.title || ""),
      uri: String(raw.uri || ""),
      // Phabricator inline comments already created (draft or publish), so later posts skip them.
      postedInlineKeys: Array.isArray(raw.postedInlineKeys)
        ? raw.postedInlineKeys.map(String)
        : [],
      levels: Array.isArray(raw.levels)
        ? raw.levels.map(normalizeLevel)
        : ["high", "medium", "low"],
      createdAt: String(raw.createdAt || fs.statSync(filePath).mtime.toISOString()),
      overview: String(raw.overview || ""),
      findings,
      lastPosted: raw.lastPosted || null,
    };
  }

  function writeReviewFile(filePath, review) {
    writeFileAtomic(filePath, JSON.stringify(review, null, 2) + "\n");
  }

  /**
   * Re-read the review file right before the post route writes it, so a PUT that
   * landed while the post awaited GitHub/Phabricator is not clobbered. `base` is
   * the copy read when the post started: each `posted` field (overview, findings,
   * commitId) applies only if the file still holds the `base` value; otherwise
   * the newer edit wins. `owned` holds fields only the post route sets
   * (postedInlineKeys are unioned). Returns null, and writes nothing, if the file
   * was removed meanwhile.
   */
  function savePostResult(filePath, revisionId, base, posted, owned) {
    if (!fs.existsSync(filePath)) return null;
    const fresh = readReviewFile(filePath, revisionId);
    const saved = { ...fresh, ...owned };
    for (const [key, value] of Object.entries(posted)) {
      const unchanged = JSON.stringify(fresh[key]) === JSON.stringify(base[key]);
      if (unchanged) saved[key] = value;
    }
    if (owned.postedInlineKeys) {
      saved.postedInlineKeys = Array.from(
        new Set([...fresh.postedInlineKeys, ...owned.postedInlineKeys])
      );
    }
    writeReviewFile(filePath, saved);
    return saved;
  }

  function listReviews() {
    const seen = new Set();
    const out = [];
    const filePattern = /^(?:D\d+|gh-[A-Za-z0-9_.-]+-\d+)\.json$/;
    for (const dir of reviewDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          entry.name.includes("..") ||
          !filePattern.test(entry.name)
        ) {
          continue;
        }
        const revId = entry.name.replace(/\.json$/, "");
        if (seen.has(revId)) continue;
        seen.add(revId);
        try {
          const r = readReviewFile(path.join(dir, entry.name), revId);
          const counts = { high: 0, medium: 0, low: 0 };
          for (const f of r.findings) counts[f.level] += 1;
          out.push({
            schemaVersion: r.schemaVersion,
            provider: r.provider,
            revisionId: r.revisionId,
            diffId: r.diffId,
            repo: r.repo,
            prNumber: r.prNumber,
            title: r.title,
            uri: r.uri,
            createdAt: r.createdAt,
            counts,
            findingCount: r.findings.length,
            lastPosted: r.lastPosted,
          });
        } catch {
          // Skip malformed review JSON files without breaking the list.
        }
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/reviews") {
      return sendJson(res, 200, { reviews: listReviews() });
    }

    const reviewMatch = pathname.match(/^\/api\/reviews\/([^/]+)$/);
    if (
      reviewMatch &&
      (method === "GET" || method === "PUT" || method === "DELETE")
    ) {
      const { revisionId } = validateReviewId(decodeURIComponent(reviewMatch[1]));
      const filePath = findReviewPath(revisionId);
      if (!filePath) {
        throw Object.assign(new Error(`Review ${revisionId} not found.`), {
          status: 404,
        });
      }
      if (method === "DELETE") {
        fs.rmSync(filePath, { force: true });
        return sendJson(res, 200, { deleted: true, revisionId });
      }
      if (method === "GET") {
        const existing = readReviewFile(filePath, revisionId);
        if (reqUrl.searchParams.get("refresh") !== "1") {
          return sendJson(res, 200, existing);
        }
        const reviewStatus = await computeReviewStatus(existing);
        return sendJson(res, 200, { ...existing, reviewStatus });
      }

      const body = await readJsonBody(req);
      // Read after the body arrives so a post that finished meanwhile is kept.
      if (!fs.existsSync(filePath)) {
        throw Object.assign(new Error(`Review ${revisionId} not found.`), {
          status: 404,
        });
      }
      const existing = readReviewFile(filePath, revisionId);
      const updated = {
        ...existing,
        overview:
          typeof body.overview === "string" ? body.overview : existing.overview,
        findings: Array.isArray(body.findings)
          ? body.findings.map(normalizeFinding)
          : existing.findings,
      };
      writeReviewFile(filePath, updated);
      return sendJson(res, 200, updated);
    }

    const reviewPostMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/post$/);
    if (reviewPostMatch && method === "POST") {
      const { revisionId, numId } = validateReviewId(
        decodeURIComponent(reviewPostMatch[1])
      );
      const filePath = findReviewPath(revisionId);
      if (!filePath) {
        throw Object.assign(new Error(`Review ${revisionId} not found.`), {
          status: 404,
        });
      }
      const existing = readReviewFile(filePath, revisionId);
      const body = await readJsonBody(req);
      const mode =
        body.mode === "publish" ? "publish" : body.mode === "draft" ? "draft" : null;
      if (!mode) {
        throw Object.assign(
          new Error('Post mode must be "draft" or "publish".'),
          { status: 400 }
        );
      }

      const findings = Array.isArray(body.findings)
        ? body.findings.map(normalizeFinding)
        : existing.findings;
      const overview =
        typeof body.overview === "string"
          ? body.overview.trim()
          : existing.overview.trim();
      const includeOverview = body.includeOverview !== false;
      const selected = findings.filter((f) => f.selected && f.content);
      const inlineFindings = selected.filter((f) => f.filePath && f.lineNumber);
      const generalFindings = selected.filter(
        (f) => !f.filePath || !f.lineNumber
      );

      const generalParts = [];
      if (includeOverview && overview) {
        generalParts.push(overview);
      }
      if (generalFindings.length > 0) {
        const lines = generalFindings.map(
          (f) =>
            `- **[${f.level.toUpperCase()}]** ${f.title ? `${f.title}: ` : ""}${f.content}`
        );
        generalParts.push(`**General Notes**\n${lines.join("\n")}`);
      }
      const generalText = generalParts.join("\n\n");

      if (existing.provider === "github") {
        const repo = existing.repo || "";
        const prNumber = existing.prNumber;
        if (!GITHUB_REPO_RE.test(repo) || !prNumber) {
          throw Object.assign(
            new Error(
              `GitHub review ${revisionId} is missing valid repo ("owner/repo") or prNumber.`
            ),
            { status: 400 }
          );
        }
        if (inlineFindings.length === 0 && !generalText) {
          throw Object.assign(
            new Error("Select at least one finding or include an overview to post."),
            { status: 400 }
          );
        }

        let reviewEvent = "COMMENT";
        if (mode === "publish" && body.event !== undefined) {
          const candidateEvent = String(body.event || "").trim().toUpperCase();
          if (!GITHUB_EVENTS.has(candidateEvent)) {
            throw Object.assign(
              new Error(
                'GitHub review event must be "COMMENT", "REQUEST_CHANGES", or "APPROVE".'
              ),
              { status: 400 }
            );
          }
          reviewEvent = candidateEvent;
        }

        const gh = createGitHubClient();
        const commitId =
          existing.commitId || (await gh.getPrHeadSha(repo, prNumber));
        const comments = inlineFindings.map((item) => {
          const comment = {
            path: item.filePath,
            line: item.lineNumber,
            side: item.side,
            body: item.content,
          };
          if (item.startLine && item.startLine < item.lineNumber) {
            comment.start_line = item.startLine;
            comment.start_side = item.startSide || item.side;
          }
          return comment;
        });

        const payload = { commit_id: commitId };
        if (comments.length > 0) {
          payload.comments = comments;
        }
        if (generalText) {
          payload.body = generalText;
        }
        if (mode === "publish") {
          payload.event = reviewEvent;
        }

        let ghRes;
        try {
          ghRes = await gh.createReview(repo, prNumber, payload);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/pending review/i.test(msg)) {
            throw Object.assign(
              new Error(
                `GitHub already has an open pending review on ${repo}#${prNumber}. Submit or delete that pending review on GitHub first.`
              ),
              { status: 409 }
            );
          }
          throw Object.assign(new Error(`GitHub PR review failed: ${msg}`), {
            status: 502,
          });
        }

        const inlinePosted = inlineFindings.map((item) => ({
          id: item.id,
          filePath: item.filePath,
          lineNumber: item.lineNumber,
        }));

        if (mode === "publish") {
          fs.rmSync(filePath, { force: true });
          return sendJson(res, 200, {
            ok: true,
            provider: "github",
            mode,
            event: reviewEvent,
            published: true,
            deleted: true,
            inlinePosted,
            inlineFailed: [],
            generalCount: generalFindings.length,
            generalText: "",
            ghReviewId: ghRes?.id ?? null,
            review: null,
          });
        }

        const lastPosted = {
          mode,
          at: new Date(nowFn()).toISOString(),
          inlineCount: inlinePosted.length,
          published: false,
          ghReviewId: ghRes?.id ?? null,
        };
        const saved = savePostResult(
          filePath,
          revisionId,
          existing,
          { commitId, overview, findings },
          { lastPosted }
        );

        return sendJson(res, 200, {
          ok: true,
          provider: "github",
          mode,
          published: false,
          deleted: false,
          inlinePosted,
          inlineFailed: [],
          generalCount: generalFindings.length,
          generalText: "",
          ghReviewId: ghRes?.id ?? null,
          review: saved,
        });
      }

      const hasGeneralMessage =
        mode === "publish" &&
        ((includeOverview && overview.length > 0) || generalFindings.length > 0);
      if (inlineFindings.length === 0 && !hasGeneralMessage) {
        throw Object.assign(
          new Error(
            mode === "draft"
              ? "Select at least one inline finding (with file path and line number) for draft inline comments."
              : "Select at least one finding or include an overview to publish."
          ),
          { status: 400 }
        );
      }

      let client;
      const inlinePosted = [];
      const inlineFailed = [];
      try {
        const created = await createPhabClient();
        client = created.client;

        // Phabricator inlines created earlier (as drafts or by a failed publish) stay
        // attached as drafts; publish's attach_inlines sends them, so never re-create.
        const postedKeys = new Set(existing.postedInlineKeys);
        const inlineKey = (item) =>
          JSON.stringify([item.filePath, item.lineNumber, item.isNewFile, item.content]);
        for (const item of inlineFindings) {
          if (postedKeys.has(inlineKey(item))) {
            inlinePosted.push({
              id: item.id,
              filePath: item.filePath,
              lineNumber: item.lineNumber,
              alreadyPosted: true,
            });
            continue;
          }
          const payload = {
            revisionID: numId,
            filePath: item.filePath,
            isNewFile: item.isNewFile,
            lineNumber: item.lineNumber,
            content: item.content,
          };
          if (existing.diffId) {
            payload.diffID = existing.diffId;
          }
          if (item.lineLength > 1) {
            payload.lineLength = item.lineLength;
          }
          try {
            await client.call("differential.createinline", payload);
            postedKeys.add(inlineKey(item));
            inlinePosted.push({
              id: item.id,
              filePath: item.filePath,
              lineNumber: item.lineNumber,
            });
          } catch (err) {
            inlineFailed.push({
              id: item.id,
              filePath: item.filePath,
              lineNumber: item.lineNumber,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const postedInlineKeys = Array.from(postedKeys);
        let published = false;
        if (mode === "publish") {
          if (inlineFailed.length > 0) {
            savePostResult(
              filePath,
              revisionId,
              existing,
              { overview, findings },
              { postedInlineKeys }
            );
            return sendJson(res, 200, {
              ok: false,
              provider: "phabricator",
              mode,
              published: false,
              inlinePosted,
              inlineFailed,
              generalText,
              error: `${inlineFailed.length} inline comment(s) failed; review was not published.`,
            });
          }
          await client.call("differential.createcomment", {
            revision_id: numId,
            message: generalText,
            attach_inlines: true,
          });
          published = true;
        }

        if (published) {
          fs.rmSync(filePath, { force: true });
          return sendJson(res, 200, {
            ok: true,
            provider: "phabricator",
            mode,
            published: true,
            deleted: true,
            inlinePosted,
            inlineFailed,
            generalCount: generalFindings.length,
            generalText: "",
            review: null,
          });
        }

        const lastPosted = {
          mode,
          at: new Date(nowFn()).toISOString(),
          inlineCount: inlinePosted.length,
          published,
        };
        const saved = savePostResult(
          filePath,
          revisionId,
          existing,
          { overview, findings },
          { lastPosted, postedInlineKeys }
        );

        return sendJson(res, 200, {
          ok: inlineFailed.length === 0,
          provider: "phabricator",
          mode,
          published,
          deleted: false,
          inlinePosted,
          inlineFailed,
          generalCount: generalFindings.length,
          generalText: mode === "draft" ? generalText : "",
          review: saved,
        });
      } finally {
        client?.close?.();
      }
    }

    return false;
  };
}
