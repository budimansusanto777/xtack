import { z } from "zod";

export const phidSchema = z
  .string()
  .regex(/^PHID-[A-Z]{4}-[a-z0-9]+$/, "Must be a Phabricator PHID, e.g. PHID-USER-abc123");

export const getTaskShape = {
  id: z.string().describe("Maniphest task ID, e.g. T12345 or 12345"),
};

export const searchTasksShape = {
  query: z.string().optional().describe("Full-text search query"),
  statuses: z
    .array(z.string())
    .optional()
    .describe("Optional task status filter, e.g. ['open']"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Max tasks to return (1-50, default 10)"),
};

export const getDiffShape = {
  id: z.string().describe("Differential revision ID, e.g. D12345 or 12345"),
  include_raw_diff: z
    .boolean()
    .default(true)
    .describe("Whether to also fetch the raw unified diff (capped at 200000 characters; use summary_only or files for large diffs)"),
  summary_only: z
    .boolean()
    .default(false)
    .describe("When true, omit rawDiff and return per-file path and line-change counts only"),
  files: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe("Optional repo-relative file paths to filter rawDiff to specific files only"),
};

export const createTaskShape = {
  title: z.string().min(1).describe("Concise task title"),
  description: z
    .string()
    .min(1)
    .describe("Structured task description"),
  priority: z
    .enum(["unbreak", "triage", "high", "normal", "low", "wish"])
    .optional()
    .describe("Optional priority keyword (e.g. unbreak, triage, high, normal, low, wish)"),
  project_phids: z
    .array(phidSchema)
    .optional()
    .describe("Optional project PHIDs to attach"),
  owner_phid: phidSchema
    .optional()
    .describe("Optional owner user PHID"),
  parent_phid: phidSchema
    .optional()
    .describe("Optional parent task PHID"),
  allow_duplicate: z
    .boolean()
    .default(false)
    .describe("Set true only when explicitly creating despite an open exact-title match"),
  confirm_token: z
    .string()
    .optional()
    .describe("Single-use token from the phase-1 preview; pass only after explicit user approval of that exact preview"),
};
