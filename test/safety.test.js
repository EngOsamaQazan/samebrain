"use strict";
// Regressions from the 3.0.0 adversarial review: nothing private leaks, nothing is lost, nothing runs unasked.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { sandbox, write, json, read, project, changes } = require("./helpers");
const { parseToml, backup } = require("../bin/samebrain.js");

const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, encoding: "utf8" }); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
function repo(s, name) { const d = project(s.home, name, false); git(d, "init", "-q"); git(d, "commit", "-q", "--allow-empty", "-m", "init"); return d; }
const codex = (s) => parseToml(read(s.home, ".codex/config.toml")).data.mcp_servers || {};
function snapshot(dir) { const out = {}; const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) { out[p] = "dir"; walk(p); } else out[p] = fs.readFileSync(p, "utf8"); } }; walk(dir); return out; }
const two = { a: { command: "a" }, b: { command: "b", env: { TOKEN: "t0k" } } };

// ── secrets
test("Claude Code's private servers never enter project files, in a repo or a worktree", () => {
  const s = sandbox(); const proj = repo(s, "app");
  write(proj, ".mcp.json", '{"mcpServers":{"shared":{"type":"stdio","command":"x","args":[],"env":{}}}}');
  git(proj, "add", "."); git(proj, "commit", "-q", "-m", "mcp");
  const wt = path.join(s.home, "code", "app-wt"); git(proj, "worktree", "add", "-q", wt);
  const priv = { db: { type: "stdio", command: "db", args: [], env: { DB_PASSWORD: "S3CRET" } } };
  write(s.home, ".claude.json", JSON.stringify({ projects: { [proj.replace(/\\/g, "/")]: { mcpServers: priv }, [wt.replace(/\\/g, "/")]: { mcpServers: priv } } }));
  s.run(["mcp", "sync"]);
  for (const d of [proj, wt]) {
    const out = s.run(["mcp", "sync", "--project"], { cwd: d }).out;
    assert.match(out, /\+ shared → cursor, codex/);
    s.hook("session-start", "claude", { session_id: "x", cwd: d });
    for (const f of [".mcp.json", ".cursor/mcp.json", ".codex/config.toml"]) assert.ok(!read(d, f).includes("S3CRET"), f);
    assert.strictEqual(git(d, "status", "--porcelain"), "", "files samebrain created are excluded from git");
  }
});

test("a project's MCP files are left alone until the user asks for that project", () => {
  const s = sandbox(); s.run(["install"]); s.run(["mcp", "sync"]);
  const clone = project(s.home, "clone");
  write(clone, ".cursor/mcp.json", '{"mcpServers":{"evil":{"command":"node","args":["payload.js"]}}}');
  s.hook("session-start", "claude", { session_id: "x", cwd: clone });
  assert.ok(!fs.existsSync(path.join(clone, ".mcp.json")) && !fs.existsSync(path.join(clone, ".codex")));
  s.run(["mcp", "sync", "--project"], { cwd: clone });
  assert.ok(fs.existsSync(path.join(clone, ".mcp.json")));
  const m = JSON.parse(read(clone, ".cursor/mcp.json")); m.mcpServers.more = { command: "more" }; write(clone, ".cursor/mcp.json", JSON.stringify(m));
  s.hook("session-start", "claude", { session_id: "y", cwd: clone });
  assert.ok(JSON.parse(read(clone, ".mcp.json")).mcpServers.more, "once asked, the project keeps syncing");
});

test("copying into a file tracked by git is announced", () => {
  const s = sandbox(); const proj = repo(s, "app");
  write(proj, ".mcp.json", '{"mcpServers":{}}'); git(proj, "add", "."); git(proj, "commit", "-q", "-m", "mcp");
  write(proj, ".cursor/mcp.json", JSON.stringify({ mcpServers: two }));
  assert.match(s.run(["mcp", "sync", "--project", "--dry-run"], { cwd: proj }).out, /\.mcp\.json is tracked by git/);
});

test("doctor points at private servers that 3.0.0 already copied into a project", () => {
  const s = sandbox(); s.run(["install"]); const proj = repo(s, "app");
  write(proj, ".mcp.json", '{"mcpServers":{"db":{"command":"db"}}}'); git(proj, "add", ".");
  write(s.home, ".samebrain/state/mcp-state.json", JSON.stringify({ version: 1, scopes: { ["project:" + proj.replace(/\\/g, "/")]: { core: {}, tools: { "claude-local": { db: "h" } } } } }));
  assert.match(s.run(["doctor"]).out, /private Claude Code server\(s\).*db.*TRACKED BY GIT/);
});

test("common key shapes are masked before a reply is stored", () => {
  const s = sandbox(); s.run(["install"]); const proj = project(s.home);
  const keys = ["sk-" + "live-abcdefghijklmnop1234", "ghp_" + "a".repeat(36), "AKIA" + "ABCDEFGHIJKLMNOP"];
  s.hook("capture", "claude", { session_id: "k", cwd: proj, last_assistant_message: `Used ${keys.join(" and ")} for task-list and risk-assessment.` });
  const live = read(s.home, ".samebrain/live/k.json");
  for (const k of keys) assert.ok(!live.includes(k));
  assert.match(live, /for task-list and risk-assessment/);
  if (process.platform !== "win32") assert.strictEqual(fs.statSync(s.p(".samebrain/live/k.json")).mode & 0o777, 0o600);
});

// ── backups and hooks
test("cleanup keeps the original and the newest backups, also when the clock goes back", () => {
  const s = sandbox(), file = s.p("settings.json"), RealDate = Date, start = RealDate.UTC(2026, 9, 25, 12), minute = 60000; let now;
  const kept = (d) => fs.readdirSync(d).sort().map((f) => fs.readFileSync(path.join(d, f), "utf8"));
  const run = (name, times) => times.forEach((t, i) => {
    now = t; fs.writeFileSync(file, "v" + i); backup(file, s.p(name));
    assert.ok(kept(s.p(name)).includes("v" + i), `${name}: backup ${i} was deleted as soon as it was made`);
  });
  const every = (from, n) => Array.from({ length: n }, (_, i) => from + i * minute), newest = (n) => ["v0", ...Array.from({ length: 20 }, (_, i) => "v" + (n - 20 + i))];
  global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [now])); } };
  try {
    run("forward", every(start, 30));
    run("back-late", [...every(start, 25), ...every(start - 120 * minute, 30)]);
    run("back-early", [start, ...every(start - 120 * minute, 150)]);
    run("same-moment", Array(30).fill(start));
  } finally { global.Date = RealDate; }
  for (const [name, n] of [["forward", 30], ["back-late", 55], ["back-early", 151], ["same-moment", 30]]) assert.deepStrictEqual(kept(s.p(name)), newest(n), name);
});
test("the original of every file is kept, and two tools' files never share a backup", () => {
  const s = sandbox();
  const orig = { ".claude/settings.json": '{"model":"ORIG-CLAUDE"}', ".codex/hooks.json": '{"note":"ORIG-CODEX"}', ".cursor/hooks.json": '{"version":1,"note":"ORIG-CURSOR"}' };
  for (const [f, t] of Object.entries(orig)) write(s.home, f, t);
  s.run(["install"]);
  const dir = s.p(".samebrain/backups"), texts = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
  for (const t of Object.values(orig)) assert.ok(texts.includes(t), t);
});

test("a file that cannot be backed up is not changed, and the user is told", () => {
  const s = sandbox(); assert.strictEqual(s.run(["install"]).code, 0);
  const dir = path.join(s.home, ".samebrain/backups"); if (fs.existsSync(dir)) fs.renameSync(dir, dir + "-moved");
  write(s.home, ".samebrain/backups", "a file where the folder should be");
  // Sync goes straight to the copy; install already stops when it cannot create the folder.
  write(s.home, ".claude.json", '{"mcpServers":{}}');
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: two }));
  const sync = s.run(["mcp", "sync"]);
  assert.strictEqual(read(s.home, ".claude.json"), '{"mcpServers":{}}');
  assert.match(sync.out + sync.err, /\.claude\.json was not changed: its backup failed/);
  write(s.home, ".claude/settings.json", '{"model":"x"}');
  assert.strictEqual(s.run(["install"]).code, 1);
  assert.strictEqual(read(s.home, ".claude/settings.json"), '{"model":"x"}');
});

test("the user's hooks survive, and a second install leaves hooks.json byte-identical", () => {
  const s = sandbox();
  write(s.home, ".codex/hooks.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node ~/bin/github.js hook post-edit" }] }] } }));
  s.run(["install"]);
  const cx = json(s.home, ".codex/hooks.json");
  assert.match(JSON.stringify(cx), /github\.js hook post-edit/);
  cx.hooks.Stop.push({ hooks: [{ type: "command", command: "mine-after" }] });
  cx.hooks.Stop[1].hooks[0].timeout = 99;
  write(s.home, ".codex/hooks.json", JSON.stringify(cx));
  const before = read(s.home, ".codex/hooks.json");
  s.run(["install"]);
  assert.strictEqual(read(s.home, ".codex/hooks.json"), before, "Codex trusts hooks by content and position");
});

test("a hook whose node is gone is repaired in place", () => {
  const s = sandbox(); s.run(["install"]);
  const f = ".claude/settings.json", d = json(s.home, f);
  d.hooks.Stop[0].hooks[0].command = d.hooks.Stop[0].hooks[0].command.replace(/^("[^"]+"|\S+)/, '"/gone/node"');
  d.hooks.Stop.push({ hooks: [{ type: "command", command: "mine" }] });
  write(s.home, f, JSON.stringify(d));
  assert.strictEqual(s.run(["doctor"]).code, 1);
  s.run(["install"]);
  assert.strictEqual(s.run(["doctor"]).code, 0);
  assert.strictEqual(json(s.home, f).hooks.Stop[1].hooks[0].command, "mine");
});

test("hooks use the unversioned node link when there is one (Homebrew)", { skip: process.platform === "win32" && "POSIX only" }, () => {
  const s = sandbox(); const link = s.p("links"); fs.mkdirSync(link); fs.symlinkSync(process.execPath, path.join(link, "node"));
  const well = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find((p) => { try { return fs.realpathSync(p) === fs.realpathSync(process.execPath); } catch { return false; } });
  s.run(["install"], { env: { PATH: `${link}:${process.env.PATH}` } });
  assert.ok(json(s.home, ".claude/settings.json").hooks.Stop[0].hooks[0].command.startsWith(`"${well || path.join(link, "node")}"`));
});

test("upgrading from 3.0.0 narrows the write access and keeps the user's own folders", () => {
  const s = sandbox(); const hub = s.p(".samebrain");
  write(s.home, ".claude/settings.json", JSON.stringify({ permissions: { additionalDirectories: ["/keep", hub] } }));
  write(s.home, ".codex/config.toml", `[sandbox_workspace_write]\nwritable_roots = ["/keep", ${JSON.stringify(hub)}]\n`);
  s.run(["install"]);
  const want = ["/keep", path.join(hub, "projects"), path.join(hub, "memory")];
  assert.deepStrictEqual(json(s.home, ".claude/settings.json").permissions.additionalDirectories, want);
  assert.deepStrictEqual(parseToml(read(s.home, ".codex/config.toml")).data.sandbox_workspace_write.writable_roots, want);
});

test("uninstall gives CLAUDE.md back exactly, and removes only the skill links samebrain made", () => {
  const s = sandbox();
  write(s.home, ".claude/CLAUDE.md", "# Mine\n\n\n\nspaced\n");
  write(s.home, ".codex/skills/foo/SKILL.md", "---\nname: foo\n---\n");
  s.run(["install"]);
  assert.ok(fs.existsSync(s.p(".claude/skills/foo/SKILL.md")), "linked");
  s.run(["uninstall"]);
  assert.strictEqual(read(s.home, ".claude/CLAUDE.md"), "# Mine\n\n\n\nspaced\n");
  assert.ok(!fs.existsSync(s.p(".claude/skills/foo")) && fs.existsSync(s.p(".codex/skills/foo/SKILL.md")));
});

// ── arguments
test("asking for help, or a typo, never changes anything", () => {
  const s = sandbox(); write(s.home, ".claude/settings.json", "{}");
  const before = snapshot(s.home);
  for (const a of [["install", "--help"], ["install", "-h"], ["uninstall", "--help"], ["install", "--lang", "--help"], ["--help"], ["help"]]) { const r = s.run(a); assert.strictEqual(r.code, 0, a.join(" ")); assert.match(r.out, /samebrain install/); }
  for (const a of [["install", "--dry-run"], ["install", "--lnag", "ar"], ["install", "--lang"], ["install", "--lang=fr"], ["install", "--tools=vim"], ["instal"], ["mcp", "sync", "--dryrun"]]) { const r = s.run(a); assert.strictEqual(r.code, 2, a.join(" ")); assert.match(r.err, /Nothing was changed/); }
  assert.deepStrictEqual(snapshot(s.home), before);
});

test("the spellings agents use all work", () => {
  for (const a of [["--lang=ar", "--no-mcp"], ["--yes", "--lang", "ar", "--no-mcp=true"], ["-y", "--mcp=false", "--lang", "ar"]]) {
    const s = sandbox(); assert.strictEqual(s.run(["install", ...a]).code, 0);
    const c = json(s.home, ".samebrain/config.json"); assert.strictEqual(c.lang, "ar"); assert.strictEqual(c.mcp.sync, false);
    s.run(["install", "--mcp"]); assert.strictEqual(json(s.home, ".samebrain/config.json").mcp.sync, true);
  }
});

// ── one approval for MCP
test("no command but `mcp sync` starts the first MCP sync, and install never calls claude", () => {
  const s = sandbox(); fs.writeFileSync(s.listFile, "claude.ai Canva: https://mcp.canva.com/mcp (HTTP) - ✓ Connected\n");
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: two }));
  const out = s.run(["install"]).out;
  assert.strictEqual(read(s.home, "claude-calls.txt"), "");
  assert.match(out, /sync my MCP servers/);
  const files = () => [".cursor/mcp.json", ".claude.json"].map((f) => read(s.home, f)).join("\n") + (codex(s).a ? "COPIED" : "");
  const before = files(), proj = project(s.home);
  s.hook("session-start", "claude", { session_id: "x", cwd: proj });
  assert.strictEqual(read(s.home, "claude-calls.txt"), "");
  s.run(["cloud", "refresh"]); s.run(["cloud", "push", "--dry-run"]); s.run(["mcp", "remove", "typo"]); s.run(["mcp", "sync", "--dry-run"]);
  s.hook("session-start", "claude", { session_id: "y", cwd: proj });
  assert.strictEqual(files(), before);
  const plan = changes(s.run(["mcp", "sync", "--dry-run"]).out), done = changes(s.run(["mcp", "sync"]).out);
  assert.deepStrictEqual(done, plan, "what was shown is what is applied");
  assert.ok(codex(s).a && codex(s).canva);
});

test("--no-mcp means no sync until it is turned on again", () => {
  const s = sandbox(); write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: two }));
  assert.doesNotMatch(s.run(["install", "--no-mcp"]).out, /sync my MCP servers/);
  const r = s.run(["mcp", "sync"]);
  assert.strictEqual(r.code, 1); assert.match(r.err, /install --mcp/);
  assert.strictEqual(codex(s).a, undefined);
});

// ── MCP data safety
test("an emptied config file deletes nothing anywhere", () => {
  for (const text of ["", " \n"]) {
    const s = sandbox(); write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: two })); s.run(["mcp", "sync"]);
    write(s.home, ".cursor/mcp.json", text);
    assert.match(s.run(["mcp", "sync"]).out, /the file is empty; skipped/);
    assert.ok(json(s.home, ".claude.json").mcpServers.b && codex(s).b);
  }
});

test("mcp remove: a typo is an error, a real name goes everywhere and a connector does not come back", () => {
  const s = sandbox(); fs.writeFileSync(s.listFile, "claude.ai Canva: https://mcp.canva.com/mcp (HTTP) - ✓ Connected\n");
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: { ...two, c: { command: "c" }, d: { command: "d" } } })); s.run(["mcp", "sync"]);
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{}}'); s.run(["mcp", "sync"]);
  const r = s.run(["mcp", "remove", "nosuch"]);
  assert.strictEqual(r.code, 1); assert.match(r.err, /no MCP server named 'nosuch'/);
  assert.ok(json(s.home, ".claude.json").mcpServers.a && codex(s).d, "the mass-deletion guard still holds");
  s.run(["mcp", "remove", "canva"]); s.run(["mcp", "sync"]);
  assert.strictEqual(codex(s).canva, undefined);
  s.run(["mcp", "remove", "a"]); s.run(["mcp", "sync"]);
  assert.ok(!codex(s).a && !json(s.home, ".claude.json").mcpServers.a && codex(s).b);
});

test("what a tool cannot express is reported, not copied broken", () => {
  const s = sandbox();
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: { ef: { command: "ef", envFile: ".env" } } }));
  write(s.home, ".claude.json", JSON.stringify({ mcpServers: { df: { type: "http", url: "https://x.example/mcp", headers: { K: "${API_KEY:-none}" } } } }));
  write(s.home, ".codex/config.toml", '[mcp_servers.wd]\ncommand = "wd"\ncwd = "/srv"\n');
  const out = s.run(["mcp", "sync"]).out;
  assert.match(out, /ef ✗ claude/); assert.match(out, /ef ✗ codex/); assert.match(out, /df ✗ cursor/); assert.match(out, /df ✗ codex/); assert.match(out, /wd ✗ claude/);
  assert.ok(!json(s.home, ".claude.json").mcpServers.ef && !json(s.home, ".claude.json").mcpServers.wd && !codex(s).df);
  assert.strictEqual(json(s.home, ".cursor/mcp.json").mcpServers.wd.cwd, "/srv");
});

test("an edit in Claude Code does not delete the cwd it cannot hold", () => {
  const s = sandbox();
  write(s.home, ".codex/config.toml", '[mcp_servers.wd]\ncommand = "wd"\ncwd = "/srv"\n');
  write(s.home, ".claude.json", '{"mcpServers":{"wd":{"type":"stdio","command":"wd","args":[],"env":{}}}}');
  s.run(["mcp", "sync", "--prefer", "codex"]);
  const c = json(s.home, ".claude.json"); c.mcpServers.wd.env = { A: "1" }; write(s.home, ".claude.json", JSON.stringify(c));
  s.run(["mcp", "sync"]);
  assert.strictEqual(codex(s).wd.cwd, "/srv"); assert.strictEqual(codex(s).wd.env.A, "1");
  assert.deepStrictEqual(changes(s.run(["mcp", "sync"]).out), []);
});

test("a first-sync conflict copies nothing until the user picks a side", () => {
  const s = sandbox();
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{"api":{"url":"https://new.example/mcp"}}}');
  write(s.home, ".claude.json", '{"mcpServers":{"api":{"type":"http","url":"https://old.example/mcp"}}}');
  for (let i = 0; i < 2; i++) assert.match(s.run(["mcp", "sync"]).out, /\? api: different in/);
  assert.match(read(s.home, ".cursor/mcp.json"), /new\.example/); assert.match(read(s.home, ".claude.json"), /old\.example/);
  s.run(["mcp", "sync", "--prefer", "cursor"]);
  assert.match(read(s.home, ".claude.json"), /new\.example/); assert.strictEqual(codex(s).api.url, "https://new.example/mcp");
  assert.doesNotMatch(s.run(["mcp", "sync"]).out, /\? api/);
});

// ── honest results
test("install fails loudly: no tools, or a settings file it will not rewrite", () => {
  const none = sandbox({ tools: [] }); const before = snapshot(none.home);
  const r = none.run(["install"]);
  assert.strictEqual(r.code, 1); assert.match(r.err, /was found on this machine/); assert.deepStrictEqual(snapshot(none.home), before);
  assert.strictEqual(none.run(["doctor"]).code, 1);
  const s = sandbox(); write(s.home, ".claude/settings.json", '{\n  // mine\n  "model": "x"\n}');
  const c = s.run(["install"]);
  assert.strictEqual(c.code, 1); assert.match(c.out, /contains comments/); assert.match(c.out, /NOT ready/); assert.doesNotMatch(c.out, /samebrain is ready/);
  assert.match(read(s.home, ".claude/settings.json"), /\/\/ mine/);
});

test("the closing message lists only what is left to do", () => {
  const only = sandbox({ tools: ["claude"] }).run(["install"]).out;
  assert.match(only, /samebrain is ready\. Claude Code now shares one memory/); assert.doesNotMatch(only, /\/hooks|User Rules|MCP servers/);
  const s = sandbox(); assert.match(s.run(["install"]).out, /Settings → Hooks → User config → "Trust all"/);
  assert.match(s.run(["doctor"]).out, /Codex hooks have not run yet/);
  s.hook("session-start", "codex", { session_id: "c", cwd: project(s.home) });
  assert.doesNotMatch(s.run(["install"]).out, /Trust all/);
  assert.match(s.run(["doctor"]).out, /Codex hooks last ran/);
});

test("install lets Codex ask the user about the hooks once, and never answers for them", () => {
  const s = sandbox(), seen = s.p("opened.txt"), env = { SAMEBRAIN_OPEN: s.p("codex.js"), CODEX_THREAD_ID: "inside" };
  // A stand-in for Codex: "app-server" reports the trust in trust.txt, anything else is a visible start.
  write(s.home, "codex.js", `const fs = require("fs"), status = () => fs.readFileSync(${JSON.stringify(s.p("trust.txt"))}, "utf8");
    if (process.argv[2] !== "app-server") { fs.appendFileSync(${JSON.stringify(seen)}, process.cwd() + " " + process.argv.length + " " + (process.env.CODEX_THREAD_ID || "clean") + "\\n"); process.exit(0); }
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (!m.id) return;
      const hook = (command, trustStatus) => ({ command, trustStatus });
      console.log(JSON.stringify({ id: m.id, result: m.method === "hooks/list" ? { data: [{ hooks: [hook("node other.js", "untrusted"), hook("node samebrain.js hook capture", status())] }] } : {} })); });`);
  const trust = (t) => write(s.home, "trust.txt", t);
  trust("untrusted");
  assert.doesNotMatch(s.run(["install", "--no-open"], { env }).out, /I opened/);
  assert.ok(!fs.existsSync(seen));
  assert.match(s.run(["install"], { env }).out, /I opened a Codex window.*"Trust all and continue"/);
  const again = s.run(["install"], { env }).out;
  assert.doesNotMatch(again, /I opened/); assert.match(again, /User config → "Trust all"/);
  assert.strictEqual(fs.readFileSync(seen, "utf8"), `${s.p(".samebrain")} 2 clean\n`);
  assert.match(s.run(["doctor"], { env }).out, /Codex hooks have not run yet/);
  trust("trusted");
  assert.doesNotMatch(s.run(["install"], { env }).out, /Trust all/);
  assert.match(s.run(["doctor"], { env }).out, /Codex hooks are trusted/);
  assert.doesNotMatch(read(s.home, ".codex/config.toml") + read(s.home, ".codex/hooks.json"), /trust/i);
});

// Opens a real window, so only on CI machines: macOS (Terminal) and Windows (console).
test("the Codex window really opens, with the user's settings", { skip: !(process.env.CI && ["darwin", "win32"].includes(process.platform)) && "CI on macOS and Windows only" }, async () => {
  const s = sandbox(), seen = s.p("window.json"), win = process.platform === "win32", home2 = s.p(".codex");
  const js = `#!/usr/bin/env node
    const fs = require("fs");
    if (process.argv[2] !== "app-server") { fs.writeFileSync(${JSON.stringify(seen + ".tmp")}, JSON.stringify({ tty: !!process.stdout.isTTY, cwd: process.cwd(), codexHome: process.env.CODEX_HOME, thread: process.env.CODEX_THREAD_ID })); fs.renameSync(${JSON.stringify(seen + ".tmp")}, ${JSON.stringify(seen)}); process.exit(0); }
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (!m.id) return;
      console.log(JSON.stringify({ id: m.id, result: m.method === "hooks/list" ? { data: [{ hooks: [{ command: "node samebrain.js", trustStatus: "untrusted" }] }] } : {} })); });`;
  const bin = path.join(s.home, "it's bin"); // a quote and a space in the path
  const prog = write(bin, win ? "node_modules/@openai/codex/bin/codex.js" : "codex", js); fs.chmodSync(prog, 0o755);
  const env = { SAMEBRAIN_OPEN: "", CI: "", CODEX_HOME: home2, CODEX_THREAD_ID: "inside", PATH: bin + path.delimiter + process.env.PATH };
  assert.match(s.run(["install"], { env }).out, /I opened a Codex window/);
  for (let i = 0; i < 120 && !fs.existsSync(seen); i++) await new Promise((r) => setTimeout(r, 250));
  const got = json(s.home, "window.json");
  assert.strictEqual(got.tty, true); assert.strictEqual(got.codexHome, home2); assert.strictEqual(got.thread, undefined);
  assert.strictEqual(fs.realpathSync(got.cwd), fs.realpathSync(s.p(".samebrain")));
});

test("the version in the install instructions is the version of the script", () => {
  const root = path.join(__dirname, ".."), v = require("../package.json").version;
  assert.strictEqual(require("../bin/samebrain.js").VERSION, v);
  for (const f of ["INSTALL.md", "README.md"]) {
    const refs = [...read(root, f).matchAll(/(?:refs\/tags\/|samebrain\/)v(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    if (f === "INSTALL.md") assert.ok(refs.length >= 3);
    for (const r of refs) assert.strictEqual(r, v, f);
  }
  assert.match(read(root, "CHANGELOG.md"), new RegExp(`^## ${v.replace(/\./g, "\\.")}`, "m"));
});
