"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { sandbox, write, read, project } = require("./helpers");

const ctxOf = (r) => JSON.parse(r.out).hookSpecificOutput.additionalContext;

test("any project gets a global store on its first session, with no init", () => {
  const s = sandbox(); s.run(["install"]);
  const proj = project(s.home, "shop");
  const sub = path.join(proj, "src"); fs.mkdirSync(sub);
  const ctx = ctxOf(s.hook("session-start", "claude", { session_id: "a", cwd: sub, source: "startup" }));
  assert.match(ctx, /# samebrain \| shop/);
  assert.match(ctx, /\.samebrain[\\/]projects[\\/]shop-/);
  const where = s.run(["where"], { cwd: sub }).out;
  assert.match(where, /mode:\s+global/);
  assert.ok(!fs.existsSync(path.join(proj, "docs")), "nothing written into the repo");
  assert.match(s.run(["context"], { cwd: s.home }).out, /no project here/, "home is not a project");
});

test("a symlinked home is still the home, and its projects are found", { skip: process.platform === "win32" && "symlinks need admin rights on Windows" }, () => {
  const s = sandbox({ linkedHome: true }); s.run(["install"]);
  assert.match(s.run(["context"], { cwd: s.home }).out, /no project here/, "the real home folder is not a project");
  const proj = project(s.home, "shop");
  const ctx = ctxOf(s.hook("session-start", "claude", { session_id: "a", cwd: proj, source: "startup" }));
  assert.match(ctx, /# samebrain \| shop/);
});

test("a session logged in one tool is seen by the next tool", () => {
  const s = sandbox(); s.run(["install"]);
  const proj = project(s.home);
  s.run(["log", "--tool", "codex", "--task", "T-001", "--title", "Prisma schema", "--next", "data migration script"], { cwd: proj });
  const cur = JSON.parse(s.hook("session-start", "cursor", { conversation_id: "c1", cursor_version: "3", workspace_roots: [proj] }).out).additional_context;
  assert.match(cur, /Codex \| T-001 \| Prisma schema/);
  assert.match(cur, /Next: data migration script/);
  assert.match(cur, /samebrain: shared memory/, "Cursor gets the protocol in global mode");
});

test("end-of-turn capture fills the gap when nobody wrote a handoff note", () => {
  const s = sandbox(); s.run(["install"]);
  const proj = project(s.home);
  s.hook("session-start", "claude", { session_id: "s1", cwd: proj, source: "startup", transcript_path: "/t/s1.jsonl" });
  s.hook("capture", "claude", { session_id: "s1", cwd: proj, last_assistant_message: "Renamed the invoice table and updated 3 services." });
  const r = s.hook("capture", "codex", { session_id: "s2", cwd: proj, last_assistant_message: "Fixed the login redirect." });
  assert.strictEqual(r.out, "{}", "Codex Stop expects JSON");
  s.hook("capture", "cursor", { conversation_id: "s3", cursor_version: "3", workspace_roots: [proj], text: "Cursor reply" });
  const ctx = ctxOf(s.hook("session-start", "codex", { session_id: "s4", cwd: proj, source: "startup" }));
  assert.match(ctx, /Renamed the invoice table/);
  assert.match(ctx, /transcript: \/t\/s1\.jsonl/);
  assert.match(ctx, /Fixed the login redirect/);
  assert.match(s.run(["recall", "invoice"]).out, /captured reply/);
});

test("Claude Code hooks run by Cursor are ignored (Cursor's own hook does the work)", () => {
  const s = sandbox(); s.run(["install"]);
  const proj = project(s.home);
  assert.strictEqual(s.hook("session-start", "claude", { cursor_version: "3", workspace_roots: [proj] }).out, "{}");
  assert.strictEqual(s.hook("capture", "claude", { cursor_version: "3", conversation_id: "x", text: "t" }).out, "");
  assert.ok(!fs.existsSync(s.p(".samebrain/live/x.json")));
});

test("hooks never fail a session", () => {
  const s = sandbox(); s.run(["install"]);
  const a = s.run(["hook", "session-start", "--tool", "claude"], { input: "not json" });
  const b = s.run(["hook", "capture", "--tool", "codex"], { input: "" });
  assert.strictEqual(a.code, 0); assert.strictEqual(b.code, 0); assert.strictEqual(b.out, "{}");
});

test("init moves the store into the repo and keeps what was logged", () => {
  const s = sandbox(); s.run(["install"]);
  const proj = project(s.home, "team");
  s.run(["log", "--tool", "claude", "--title", "first entry"], { cwd: proj });
  write(proj, ".cursor/rules/style.mdc", "---\ndescription: API style\nglobs: src/**/*.ts\nalwaysApply: false\n---\nUse zod.\n");
  s.run(["init", proj]);
  assert.match(read(proj, "docs/ops/SESSION_LOG.md"), /first entry/);
  assert.match(read(proj, "AGENTS.md"), /samebrain:begin[\s\S]*style\.mdc` — API style/);
  assert.strictEqual(read(proj, "CLAUDE.md"), "@AGENTS.md\n");
  assert.match(s.run(["where"], { cwd: proj }).out, /mode:\s+in the repo/);
  s.run(["log", "--tool", "codex", "--title", "second entry"], { cwd: proj });
  assert.match(read(proj, "docs/ops/SESSION_LOG.md"), /second entry/);
});

test("status lists every project", () => {
  const s = sandbox(); s.run(["install"]);
  for (const n of ["a", "b"]) { const p = project(s.home, n); s.hook("session-start", "claude", { session_id: n, cwd: p }); }
  const out = s.run(["status"]).out;
  assert.match(out, /● a /); assert.match(out, /● b /);
});
