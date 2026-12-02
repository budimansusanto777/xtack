---
name: xtack-chief
description: Routes any engineering request through the chief orchestrator role, which selects and spawns the right specialist xtack roles automatically. Use when unsure which role or skill to invoke.
---

# xtack-chief

Let `chief` classify the request, pick the right specialist role(s), and coordinate execution.

## Steps

1. **Adopt `chief` Contract**: follow `agents/chief.md` and load `personas.local/chief.md` (or `personas/chief.md`).
2. **Classify & Route**:
   - Inspect the user's goal and any referenced IDs (`Txxxx`, `Dxxxx`, file paths, error logs).
   - Select the minimal sequence of specialist roles (`challenger`, `explorer`, `investigator`, `architect`, `developer`, `verifier`, `reviewer`).
   - If the request is ambiguous between two fundamentally different paths (e.g., brainstorming vs immediately coding), ask one crisp clarifying question before spawning write-enabled work.
3. **Delegate with Strict Scope**:
   - Pass each spawned subagent/role only the context it needs, its read/write boundaries, and what verified output it must return.
   - Respect read-only roles and never bypass `verifier` before shipping.
4. **Synthesize**: return a concise summary of what ran, what was verified, and the next decision or action.
