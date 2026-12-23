"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { sandbox, write, json, read, project } = require("./helpers");
const { parseToml } = require("../bin/samebrain.js");

test("install wires all three tools and keeps what was there", () => {
  const s = sandbox();
  write(s.home, ".claude/settings.json", JSON.stringify({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }], SessionStart: [{ hooks: [{ type: "command", command: "\"/x/node\" \"/h/.claude/hooks/cursor-bridge.js\" session-start 1" }, { type: "command", command: "echo keep" }] }] } }));
  write(s.home, ".cursor/hooks.json", JSON.stringify({ version: 1, hooks: { postToolUse: [{ command: "./mine.ps1" }] } }));
  write(s.home, ".codex/config.toml", 'model = "x"\n\n[sandbox_workspace_write]\nnetwork_access = true\n');
  write(s.home, ".claude/CLAUDE.md", "# Mine\n");
  const r = s.run(["install"]);
  assert.strictEqual(r.code, 0, r.err);
  const cs = json(s.home, ".claude/settings.json");
  assert.strictEqual(cs.model, "opus");
  assert.strictEqual(cs.hooks.PreToolUse[0].hooks[0].command, "echo hi");
  const ss = cs.hooks.SessionStart.flatMap((g) => g.hooks).map((h) => h.command);
  assert.ok(ss.includes("echo keep") && !ss.some((c) => c.includes("cursor-bridge")));
  assert.ok(ss.some((c) => /samebrain\.js" hook session-start --tool claude$/.test(c)));
  assert.ok(cs.hooks.Stop.flatMap((g) => g.hooks).some((h) => /hook capture --tool claude$/.test(h.command)));
  const granted = (l) => l.map((d) => d.replace(/\\/g, "/").split("/.samebrain/")[1]);
  assert.deepStrictEqual(granted(cs.permissions.additionalDirectories), ["projects", "memory"], "never the folder that holds the hook script");
  const cur = json(s.home, ".cursor/hooks.json");
  assert.strictEqual(cur.hooks.postToolUse[0].command, "./mine.ps1");
  assert.ok(cur.hooks.sessionStart && cur.hooks.afterAgentResponse);
  const cx = json(s.home, ".codex/hooks.json");
  assert.strictEqual(cx.hooks.SessionStart[0].matcher, "startup|resume|clear|compact");
  assert.ok(cx.hooks.Stop);
  const t = parseToml(read(s.home, ".codex/config.toml")).data;
  assert.strictEqual(t.sandbox_workspace_write.network_access, true);
  assert.deepStrictEqual(granted(t.sandbox_workspace_write.writable_roots), ["projects", "memory"]);
  assert.match(read(s.home, ".claude/CLAUDE.md"), /^# Mine[\s\S]*samebrain:begin/);
  assert.match(read(s.home, ".codex/AGENTS.md"), /samebrain:begin/);
  assert.ok(fs.existsSync(s.p(".samebrain/bin/samebrain.js")));
  // idempotent
  const before = read(s.home, ".claude/settings.json") + read(s.home, ".codex/config.toml") + read(s.home, ".cursor/hooks.json");
  s.run(["install"]);
  assert.strictEqual(read(s.home, ".claude/settings.json") + read(s.home, ".codex/config.toml") + read(s.home, ".cursor/hooks.json"), before);
  assert.match(s.run(["doctor"]).out, /all good/);
});

test("Codex permission profiles are left alone", () => {
  const s = sandbox();
  write(s.home, ".codex/config.toml", 'default_permissions = "dev"\n\n[permissions.dev.workspace_roots]\n"~/code" = true\n');
  const before = read(s.home, ".codex/config.toml");
  assert.match(s.run(["install"]).out, /permission profiles in use/);
  assert.strictEqual(read(s.home, ".codex/config.toml"), before);
});

test("uninstall removes everything samebrain added and nothing else", () => {
  const s = sandbox();
  write(s.home, ".claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep" }] }] } }));
  write(s.home, ".codex/config.toml", '[sandbox_workspace_write]\nwritable_roots = ["/keep"]\n');
  s.run(["install"]); s.run(["uninstall"]);
  const cs = json(s.home, ".claude/settings.json");
  assert.deepStrictEqual(cs, { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep" }] }] } });
  assert.deepStrictEqual(parseToml(read(s.home, ".codex/config.toml")).data.sandbox_workspace_write.writable_roots, ["/keep"]);
  assert.ok(!read(s.home, ".codex/AGENTS.md").includes("samebrain"));
});

test("an ai-hub 2.x installation is migrated", () => {
  const s = sandbox();
  write(s.home, ".ai-hub/config.json", JSON.stringify({ lang: "ar", mcp: { exclude: ["kiwi-com"] } }));
  write(s.home, ".ai-hub/memory/decisions/2026-01-01-x.md", "x");
  write(s.home, ".claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "\"/n/node\" \"/h/.ai-hub/bin/hub.js\" hook session-start --tool claude" }] }] } }));
  write(s.home, ".claude/CLAUDE.md", "<!-- ai-hub:begin (managed by hub.js install) -->\nold\n<!-- ai-hub:end -->\n");
  const out = s.run(["install"]).out;
  assert.match(out, /migrated settings/);
  assert.strictEqual(json(s.home, ".samebrain/config.json").lang, "ar");
  assert.ok(fs.existsSync(s.p(".samebrain/memory/decisions/2026-01-01-x.md")));
  const cmds = json(s.home, ".claude/settings.json").hooks.SessionStart.flatMap((g) => g.hooks).map((h) => h.command);
  assert.ok(!cmds.some((c) => c.includes("hub.js")));
  const md = read(s.home, ".claude/CLAUDE.md");
  assert.ok(!md.includes("ai-hub:begin") && md.includes("samebrain:begin") && md.includes("ذاكرة مشتركة"));
});

test("any one or two of the three tools are enough", () => {
  const dir = { cursor: ".cursor", claude: ".claude", codex: ".codex" }, label = { cursor: "Cursor", claude: "Claude Code", codex: "Codex" };
  for (const tools of [["cursor", "claude"], ["cursor", "codex"], ["claude", "codex"], ["cursor"], ["claude"], ["codex"]]) {
    const s = sandbox({ tools }), p = project(s.home), name = tools.join("+"), missing = Object.keys(dir).filter((t) => !tools.includes(t));
    const r = s.run(["install"]); assert.strictEqual(r.code, 0, name + r.out);
    const closing = r.out.slice(r.out.indexOf("samebrain is ready"));
    for (const t of tools) assert.ok(closing.includes(label[t]), name);
    for (const t of missing) assert.ok(!closing.includes(label[t]), `${name}: the closing message is about ${t}`);
    s.run(["log", "--tool", tools[0], "--title", "work from " + tools[0]], { cwd: p });
    for (const t of tools) assert.match(s.hook("session-start", t, { session_id: t, cwd: p, workspace_roots: [p] }, p).out, new RegExp("work from " + tools[0]), name);
    assert.strictEqual(s.run(["mcp", "sync"], { cwd: p }).code, 0, name);
    const d = s.run(["doctor"], { cwd: p }); assert.strictEqual(d.code, 0, name); assert.match(d.out, /all good/);
    for (const t of missing) { assert.ok(!fs.existsSync(s.p(dir[t])), `${name}: created ${dir[t]}`); assert.match(d.out, new RegExp(`^- ${label[t]}: not on this machine`, "m")); }
  }
});

test("turning a tool off takes samebrain out of it, and only samebrain", () => {
  const s = sandbox();
  write(s.home, ".codex/hooks.json", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mine"}]}]}}'); write(s.home, ".codex/AGENTS.md", "my rules\n"); write(s.home, ".codex/config.toml", 'model = "x"\n');
  s.run(["install"]);
  for (const f of ["hooks.json", "AGENTS.md", "config.toml"]) assert.match(read(s.home, ".codex/" + f), /samebrain/);
  const r = s.run(["install", "--tools", "cursor,claude"]); assert.strictEqual(r.code, 0); assert.match(r.out, /− Codex hooks removed/);
  assert.doesNotMatch(r.out.slice(r.out.indexOf("samebrain is ready")), /Codex/);
  for (const f of ["hooks.json", "AGENTS.md", "config.toml"]) assert.doesNotMatch(read(s.home, ".codex/" + f), /samebrain/);
  assert.match(read(s.home, ".codex/hooks.json"), /mine/); assert.match(read(s.home, ".codex/AGENTS.md"), /my rules/); assert.match(read(s.home, ".codex/config.toml"), /model = "x"/);
  assert.doesNotMatch(s.run(["install"]).out, /removed/); // an update keeps the choice
  assert.match(s.run(["doctor"]).out, /^- Codex: turned off/m);
  s.run(["install", "--tools", "cursor,claude,codex"]); assert.match(read(s.home, ".codex/hooks.json"), /samebrain/);
  const c = sandbox(); write(c.home, ".claude/settings.json", '{\n  // mine\n  "model": "x"\n}');
  assert.strictEqual(c.run(["install", "--tools", "cursor,codex"]).code, 0, "a file of a tool that is off is no reason to fail");
});
