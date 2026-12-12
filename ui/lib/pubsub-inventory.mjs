// @ts-check
// Pub/Sub inventory: every topic and subscription in the scoped GCP projects, with backlog counts.
import { runWithConcurrency } from "./observability.mjs";

export const PUBSUB_HIGH_BACKLOG = 1000;
export const PUBSUB_VERY_HIGH_BACKLOG = 10_000;
export const PUBSUB_INVENTORY_MIN_REFRESH_MS = 60_000;
export const PUBSUB_INVENTORY_STALE_AFTER_MS = 15 * 60_000;
export const MAX_PUBSUB_INVENTORY_PROJECTS = 30;
export const PUBSUB_UNDELIVERED_METRIC = "pubsub.googleapis.com/subscription/num_undelivered_messages";
export const PUBSUB_OLDEST_UNACKED_METRIC = "pubsub.googleapis.com/subscription/oldest_unacked_message_age";

const PROJECT_ID_RE = /^[a-z][a-z0-9.:-]{3,62}[a-z0-9]$/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const MAX_GOOGLE_MESSAGE_CHARS = 300;

/** @param {unknown} list */
export function normalizeInventoryProjects(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const id = String(raw || "").trim();
    if (PROJECT_ID_RE.test(id) && !out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_PUBSUB_INVENTORY_PROJECTS);
}

/**
 * Turn a failed Google call into an actionable message.
 * @param {unknown} err
 * @param {"config" | "counts"} part
 * @param {string} projectId
 */
export function describeGcpError(err, part, projectId) {
  const raw = err instanceof Error ? err.message : String(err);
  const statusMatch = /Google API error \((\d{3})/.exec(raw);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  // Drop the generic hint googleJsonRequest appends, then the "Google API error (...)" prefix.
  const googleMessage = raw
    .replace(/\s*\(Check VPN[\s\S]*$/, "")
    .replace(/\s*\(Rate limited;[\s\S]*$/, "")
    .replace(/^Google API error \([^)]*\):\s*/, "")
    .replace(EMAIL_RE, "<redacted>")
    .slice(0, MAX_GOOGLE_MESSAGE_CHARS);
  const role = part === "config" ? "roles/pubsub.viewer" : "roles/monitoring.viewer";
  const api = part === "config" ? "Cloud Pub/Sub API" : "Cloud Monitoring API";
  /** @type {string} */
  let kind = "other";
  /** @type {string} */
  let action = "Check the Google message below, then Refresh.";
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(raw)) {
    kind = "api-disabled";
    action = `Enable the ${api} in project ${projectId} (or in the ADC quota project), then Refresh.`;
  } else if (
    status === 401 ||
    /invalid_grant|reauth|invalid authentication credentials|Missing Google Cloud credentials|default credentials/i.test(raw)
  ) {
    kind = "auth";
    action = "Google credentials expired or are missing. Run gcloud auth application-default login, then Refresh.";
  } else if (status === 403) {
    kind = "iam";
    action = `Reading this needs ${role} on project ${projectId}, and the VPN if the project sits behind VPC Service Controls.`;
  } else if (status === 404) {
    kind = "not-found";
    action = `Project ${projectId} was not found, or these credentials cannot see it. Check the project ID in Edit Scope.`;
  } else if (status === 429) {
    kind = "rate-limit";
    action = "Google rate-limited the request. Wait a minute before Refresh.";
  } else if (
    !status &&
    /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|network|aborted|timed out/i.test(raw)
  ) {
    kind = "network";
    action = "Google could not be reached from this machine. Check the VPN or proxy, then Refresh.";
  }
  return { kind, action, googleMessage };
}

/**
 * Read topics, subscriptions, and backlog counts for each project. A part that fails keeps the
 * previous snapshot's copy for that project, with the error saying how old it is.
 * @param {any} gcpClient
 * @param {{ projects: unknown, previous?: Record<string, any>, nowMs: number, concurrency?: number }} opts
 */
export async function collectPubsubInventory(gcpClient, opts) {
  const projectIds = normalizeInventoryProjects(opts.projects);
  const previous = opts.previous && typeof opts.previous === "object" ? opts.previous : {};
  const nowIso = new Date(opts.nowMs).toISOString();

  /** @type {Map<string, string>} */
  const displayNames = new Map();
  if (projectIds.length > 0) {
    try {
      const listed = await gcpClient.listProjects({ pageSize: 200 });
      for (const p of listed?.projects || []) {
        if (p?.projectId && p?.name) displayNames.set(String(p.projectId), String(p.name));
      }
    } catch {
      // Display names are cosmetic; project IDs are shown instead.
    }
  }

  /** @param {string} projectId */
  async function readProject(projectId) {
    const prev = previous[projectId] && typeof previous[projectId] === "object" ? previous[projectId] : null;
    const [topicsRes, subsRes, undeliveredRes, ageRes] = await Promise.allSettled([
      gcpClient.listPubsubTopics(projectId),
      gcpClient.listPubsubSubscriptions(projectId),
      gcpClient.fetchLatestMetricValues({
        projectId,
        metricType: PUBSUB_UNDELIVERED_METRIC,
        groupByLabel: "resource.label.subscription_id",
      }),
      gcpClient.fetchLatestMetricValues({
        projectId,
        metricType: PUBSUB_OLDEST_UNACKED_METRIC,
        groupByLabel: "resource.label.subscription_id",
      }),
    ]);

    const errors = [];
    const record = {
      projectId,
      name: displayNames.get(projectId) || prev?.name || projectId,
      configReadAt: null,
      countsReadAt: null,
      topics: [],
      subscriptions: [],
      counts: { undelivered: {}, oldestUnackedSec: {} },
      truncated: false,
      errors,
    };

    if (topicsRes.status === "fulfilled" && subsRes.status === "fulfilled") {
      record.configReadAt = nowIso;
      record.topics = topicsRes.value?.topics || [];
      record.subscriptions = subsRes.value?.subscriptions || [];
      record.truncated = Boolean(topicsRes.value?.truncated || subsRes.value?.truncated);
    } else {
      const reason = topicsRes.status === "rejected" ? topicsRes.reason : /** @type {any} */ (subsRes).reason;
      const savedCopyFrom = prev?.configReadAt || null;
      if (savedCopyFrom) {
        record.configReadAt = savedCopyFrom;
        record.topics = prev.topics || [];
        record.subscriptions = prev.subscriptions || [];
        record.truncated = Boolean(prev.truncated);
      }
      errors.push({ part: "config", savedCopyFrom, ...describeGcpError(reason, "config", projectId) });
    }

    if (undeliveredRes.status === "fulfilled" && ageRes.status === "fulfilled") {
      record.countsReadAt = nowIso;
      record.counts = {
        undelivered: undeliveredRes.value?.values || {},
        oldestUnackedSec: ageRes.value?.values || {},
      };
      record.truncated = record.truncated || Boolean(undeliveredRes.value?.truncated || ageRes.value?.truncated);
    } else {
      const reason =
        undeliveredRes.status === "rejected" ? undeliveredRes.reason : /** @type {any} */ (ageRes).reason;
      const savedCopyFrom = prev?.countsReadAt || null;
      if (savedCopyFrom) {
        record.countsReadAt = savedCopyFrom;
        record.counts = prev.counts || { undelivered: {}, oldestUnackedSec: {} };
      }
      errors.push({ part: "counts", savedCopyFrom, ...describeGcpError(reason, "counts", projectId) });
    }
    return record;
  }

  // readProject never throws (each call is settled), so every result is fulfilled.
  const settled = await runWithConcurrency(
    projectIds.map((projectId) => () => readProject(projectId)),
    opts.concurrency ?? 4
  );
  const projects = settled.map((r) => (r.status === "fulfilled" ? r.value : null)).filter(Boolean);
  return { projectIds, projects };
}
