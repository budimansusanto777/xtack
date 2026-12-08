import assert from "node:assert/strict";
import https from "node:https";
import net from "node:net";
import test from "node:test";
import { z } from "zod";
import { httpsPostForm } from "../src/conduit.js";
import {
  createTaskShape,
  getDiffShape,
  getTaskShape,
  phidSchema,
  searchTasksShape,
} from "../src/schemas.js";

const createTask = z.object(createTaskShape);
const base = { title: "t", description: "d" };

test("phidSchema accepts PHIDs and rejects malformed values", () => {
  for (const ok of ["PHID-USER-abc123", "PHID-PROJ-x", "PHID-TASK-0a9z"]) {
    assert.ok(phidSchema.safeParse(ok).success, ok);
  }
  for (const bad of ["", "PHID-USER-", "PHID-USR-abc", "phid-USER-abc", "PHID-USER-ABC", "PHID-USER-abc 1", "x PHID-USER-abc"]) {
    assert.equal(phidSchema.safeParse(bad).success, false, bad);
  }
});

test("createTaskShape validates owner/parent/project PHIDs, priority, and confirm_token", () => {
  const ok = createTask.parse({
    ...base,
    priority: "high",
    owner_phid: "PHID-USER-abc",
    parent_phid: "PHID-TASK-def",
    project_phids: ["PHID-PROJ-1", "PHID-PROJ-2"],
    confirm_token: "tok",
  });
  assert.equal(ok.allow_duplicate, false);
  assert.equal(ok.confirm_token, "tok");
  assert.equal(createTask.parse(base).confirm_token, undefined);

  for (const bad of [
    { owner_phid: "alice" },
    { parent_phid: "T123" },
    { project_phids: ["PHID-PROJ-1", "bad"] },
    { priority: "urgent" },
    { priority: "High" },
    { confirm_token: 123 },
    { title: "" },
    { description: "" },
  ]) {
    assert.equal(createTask.safeParse({ ...base, ...bad }).success, false, JSON.stringify(bad));
  }
  for (const p of ["unbreak", "triage", "high", "normal", "low", "wish"]) {
    assert.ok(createTask.safeParse({ ...base, priority: p }).success, p);
  }
});

test("task/diff/search shapes: ids are strings (format checked by parsePhabId), limit bounded", () => {
  assert.ok(z.object(getTaskShape).safeParse({ id: "T123" }).success);
  assert.equal(z.object(getTaskShape).safeParse({ id: 123 }).success, false);
  assert.equal(z.object(getDiffShape).parse({ id: "D42" }).include_raw_diff, true);
  assert.equal(z.object(getDiffShape).parse({ id: "D42" }).summary_only, false);
  assert.deepEqual(
    z.object(getDiffShape).parse({ id: "D42", summary_only: true, files: ["a.ts"] }).files,
    ["a.ts"]
  );
  assert.equal(
    z.object(getDiffShape).safeParse({ id: "D42", files: [""] }).success,
    false
  );
  const search = z.object(searchTasksShape);
  assert.ok(search.safeParse({ limit: 50 }).success);
  for (const limit of [0, 51, 1.5]) {
    assert.equal(search.safeParse({ limit }).success, false, String(limit));
  }
});

test("httpsPostForm aborts when the server never responds", async (t) => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => sockets.push(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    sockets.forEach((s) => s.destroy());
    server.close();
  });
  const { port } = server.address() as net.AddressInfo;
  const agent = new https.Agent();
  t.after(() => agent.destroy());
  const started = Date.now();
  await assert.rejects(
    httpsPostForm(`https://127.0.0.1:${port}/api/x`, "a=1", agent, 50),
    /timed out after 50ms/
  );
  assert.ok(Date.now() - started < 5000);
});
