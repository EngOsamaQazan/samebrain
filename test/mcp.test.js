"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { sandbox, write, json, read, project, changes } = require("./helpers");
const { parseToml } = require("../bin/samebrain.js");

function seed(s) {
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: {
    gmail: { command: "npx", args: ["-y", "gmail-mcp"], disabled: true },
    github: { url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${env:GH_PAT}", "X-Static": "1" } },
    "old-sse": { url: "https://example.com/sse" },
    "My Server": { command: "node", args: ["${userHome}/srv.js"] },
  } }));
  write(s.home, ".claude.json", JSON.stringify({ numStartups: 3, mcpServers: { context7: { type: "stdio", command: "npx", args: ["-y", "ctx7"], env: {} } } }));
  write(s.home, ".codex/config.toml", 'model = "x"\n\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp"]\nstartup_timeout_sec = 30\n\n[features]\nhooks = true\n');
}
const codex = (s) => parseToml(read(s.home, ".codex/config.toml")).data.mcp_servers || {};

test("three-way merge, then a stable second run", () => {
  const s = sandbox(); seed(s);
  const first = s.run(["mcp", "sync"]).out;
  assert.ok(first.includes("+ context7 → cursor, codex (from claude)"), first);
  assert.ok(first.includes("+ playwright → cursor, claude (from codex)"));
  assert.ok(first.includes("old-sse ✗ codex"), "SSE cannot go to Codex");
  assert.strictEqual(json(s.home, ".cursor/mcp.json").mcpServers.gmail.disabled, true, "tool-specific extras kept");
  assert.strictEqual(json(s.home, ".claude.json").numStartups, 3, "unrelated keys kept");
  assert.strictEqual(json(s.home, ".claude.json").mcpServers.github.headers.Authorization, "Bearer ${GH_PAT}");
  assert.strictEqual(codex(s).github.bearer_token_env_var, "GH_PAT");
  assert.strictEqual(codex(s).playwright.startup_timeout_sec.__raw, "30");
  assert.deepStrictEqual(changes(s.run(["mcp", "sync"]).out), []);
});

test("updates and deletions travel; the newest file wins a conflict", () => {
  const s = sandbox(); seed(s); s.run(["mcp", "sync"]);
  const c = json(s.home, ".claude.json"); c.mcpServers.playwright.args.push("--headless"); write(s.home, ".claude.json", JSON.stringify(c));
  s.run(["mcp", "sync"]);
  assert.ok(codex(s).playwright.args.includes("--headless"));
  const cur = json(s.home, ".cursor/mcp.json"); delete cur.mcpServers.context7; write(s.home, ".cursor/mcp.json", JSON.stringify(cur));
  s.run(["mcp", "sync"]);
  assert.strictEqual(json(s.home, ".claude.json").mcpServers.context7, undefined);
  assert.strictEqual(codex(s).context7, undefined);
  const a = json(s.home, ".cursor/mcp.json"); a.mcpServers.playwright.args = ["-y", "a"]; write(s.home, ".cursor/mcp.json", JSON.stringify(a));
  const later = new Date(Date.now() + 5000);
  const t = read(s.home, ".codex/config.toml").replace('"--headless"]', '"b"]'); write(s.home, ".codex/config.toml", t); fs.utimesSync(s.p(".codex/config.toml"), later, later);
  const out = s.run(["mcp", "sync"]).out;
  assert.match(out, /conflict 'playwright'/);
  assert.deepStrictEqual(json(s.home, ".cursor/mcp.json").mcpServers.playwright.args.slice(-1), ["b"]);
});

test("a wiped file is not a mass deletion, and a broken file is never written", () => {
  const s = sandbox(); seed(s); s.run(["mcp", "sync"]);
  const keep = read(s.home, ".cursor/mcp.json");
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{}}');
  assert.match(s.run(["mcp", "sync"]).out, /guard: /);
  assert.ok(json(s.home, ".claude.json").mcpServers.gmail, "nothing deleted elsewhere");
  write(s.home, ".cursor/mcp.json", "{ broken");
  assert.match(s.run(["mcp", "sync"]).out, /mcp\.json: /);
  assert.strictEqual(read(s.home, ".cursor/mcp.json"), "{ broken");
  write(s.home, ".cursor/mcp.json", keep);
  assert.deepStrictEqual(changes(s.run(["mcp", "sync"]).out), []);
});

test("tool-local servers are never synced, overwritten or deleted", () => {
  const s = sandbox();
  write(s.home, ".claude.json", JSON.stringify({ mcpServers: { "google-ads": { type: "stdio", command: "uvx", args: ["google-ads-mcp"], env: { TOKEN: "SECRET" } } } }));
  write(s.home, ".codex/config.toml", `[mcp_servers.google-ads]\ncommand = "pwsh.exe"\nargs = ["-File", 'C:\\Users\\me\\.codex\\scripts\\bridge.ps1', "-ConfigPath", 'C:\\Users\\me\\.claude.json']\n\n[mcp_servers.node_repl]\ncommand = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\node_repl.exe'\n`);
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{}}');
  for (let i = 0; i < 3; i++) s.run(["mcp", "sync"]);
  assert.strictEqual(json(s.home, ".claude.json").mcpServers["google-ads"].command, "uvx", "Claude's original survives");
  assert.strictEqual(codex(s)["google-ads"].command, "pwsh.exe", "Codex bridge untouched");
  assert.ok(!read(s.home, ".codex/config.toml").includes("SECRET"));
  assert.ok(json(s.home, ".cursor/mcp.json").mcpServers["google-ads"], "the real server reaches Cursor");
  assert.strictEqual(json(s.home, ".cursor/mcp.json").mcpServers.node_repl, undefined);
});

test("the same server under another name is not duplicated", () => {
  const s = sandbox();
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: { "qz-mail": { url: "https://mail.example.com/mcp" } } }));
  write(s.home, ".codex/config.toml", '[mcp_servers.qz_mail]\nurl = "https://mail.example.com/mcp/"\n');
  const out = s.run(["mcp", "sync"]).out;
  assert.match(out, /= qz_mail → cursor/);
  assert.strictEqual(Object.keys(json(s.home, ".cursor/mcp.json").mcpServers).length, 1);
});

test("project scope keeps Cursor's ${workspaceFolder} and resolves it for the others", () => {
  const s = sandbox(); const proj = project(s.home);
  write(proj, ".cursor/mcp.json", JSON.stringify({ mcpServers: { db: { command: "node", args: ["${workspaceFolder}/db.js"] } } }));
  s.run(["mcp", "sync", "--project"], { cwd: proj });
  const fwd = (x) => x.replace(/\\/g, "/");
  assert.strictEqual(fwd(JSON.parse(fs.readFileSync(path.join(proj, ".mcp.json"), "utf8")).mcpServers.db.args[0]), fwd(path.join(proj, "db.js")));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(proj, ".cursor/mcp.json"), "utf8")).mcpServers.db.args[0], "${workspaceFolder}/db.js");
  assert.deepStrictEqual(changes(s.run(["mcp", "sync"], { cwd: proj }).out), []);
});
