"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "bin", "samebrain.js");

/** A throw-away home folder with optional tool folders, and a runner bound to it. */
function sandbox({ tools = ["cursor", "claude", "codex"], linkedHome = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "samebrain-test-")));
  if (tools.includes("cursor")) fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  if (tools.includes("claude")) { fs.mkdirSync(path.join(home, ".claude"), { recursive: true }); write(home, ".claude.json", "{}"); }
  if (tools.includes("codex")) fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const listFile = path.join(home, "fake-claude-list.txt");
  fs.writeFileSync(listFile, "");
  const fake = path.join(home, "fake-claude.js");
  fs.writeFileSync(fake, `const fs=require("fs");const a=process.argv.slice(2);const L=${JSON.stringify(listFile)};fs.appendFileSync(${JSON.stringify(path.join(home, "claude-calls.txt"))},a.join(" ")+"\\n");
if(a[0]==="mcp"&&a[1]==="list"){console.log("Checking MCP server health…\\n");process.stdout.write(fs.readFileSync(L,"utf8"));console.log("local: npx x - ✓ Connected");process.exit(0);}
if(a[0]==="mcp"&&a[1]==="add"&&a[2]==="--web"){fs.appendFileSync(L,"claude.ai "+a[3]+": "+a[4]+" (HTTP) - ✓ Connected\\n");process.exit(0);}
process.exit(1);`);
  // linkedHome: HOME is a symlink to the real folder, as on machines whose home folder is linked.
  const homeVar = linkedHome ? path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "samebrain-link-"))), "home") : home;
  if (linkedHome) fs.symlinkSync(home, homeVar, "dir");
  const env = { ...process.env, HOME: homeVar, USERPROFILE: homeVar, CLAUDE_BIN: fake, SAMEBRAIN_OPEN: "0" }; // tests never open the real Codex
  fs.writeFileSync(path.join(home, "claude-calls.txt"), "");
  for (const k of ["SAMEBRAIN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AI_HUB_HOME", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete env[k];
  const run = (args, opt = {}) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...env, ...opt.env }, cwd: opt.cwd || home, input: opt.input, encoding: "utf8" });
    return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
  };
  const hook = (event, tool, payload, cwd) => run(["hook", event, "--tool", tool], { input: JSON.stringify(payload), cwd });
  return { home, env, run, hook, listFile, p: (...x) => path.join(home, ...x) };
}
function write(home, rel, text) { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; }
function json(home, rel) { return JSON.parse(fs.readFileSync(path.join(home, rel), "utf8")); }
function read(home, rel) { return fs.readFileSync(path.join(home, rel), "utf8"); }
function project(home, name = "proj", git = true) { const d = path.join(home, "code", name); fs.mkdirSync(d, { recursive: true }); if (git) fs.mkdirSync(path.join(d, ".git"), { recursive: true }); return d; }
const changes = (out) => out.split("\n").filter((l) => /^\[[^\]]+\] [+~−] /.test(l));

module.exports = { sandbox, write, json, read, project, changes, SCRIPT };
