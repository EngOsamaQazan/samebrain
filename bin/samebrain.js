#!/usr/bin/env node
"use strict";
/**
 * samebrain — one memory for Cursor, Claude Code and Codex.
 *   - memory:   per-project store (global ~/.samebrain/projects/<id>, or in the repo after `samebrain init`)
 *               plus a cross-project memory in ~/.samebrain/memory
 *   - sessions: SESSION_LOG.md per project, and every agent's last reply captured by end-of-turn hooks
 *   - rules:    protocol in each tool's global instructions; .cursor/rules indexed for Claude Code and Codex
 *   - MCP:      N-way sync between ~/.cursor/mcp.json, ~/.claude.json and ~/.codex/config.toml (+ claude.ai connectors)
 * Zero dependencies. Node >= 18. Windows / macOS / Linux. MIT License.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const VERSION = "3.0.0";
const IS_WIN = process.platform === "win32";
const HOME = os.homedir();
const HUB = process.env.SAMEBRAIN_HOME || path.join(HOME, ".samebrain");
const LEGACY_HUB = path.join(HOME, ".ai-hub");
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, ".claude");
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR ? path.join(CLAUDE_DIR, ".claude.json") : path.join(HOME, ".claude.json");
const CODEX_DIR = process.env.CODEX_HOME || path.join(HOME, ".codex");
const CURSOR_DIR = path.join(HOME, ".cursor");
const HUB_JS = path.join(HUB, "bin", "samebrain.js");
const MARK_BEGIN = "<!-- samebrain:begin";
const MARK_END = "<!-- samebrain:end -->";
const MARK_RE = /<!-- (?:samebrain|ai-hub):begin[\s\S]*?<!-- (?:samebrain|ai-hub):end -->/; // ai-hub = pre-3.0 name
const TOOL_LABEL = { cursor: "Cursor", claude: "Claude Code", codex: "Codex" };

// ───────────────────────────── utils ─────────────────────────────
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readText = (p) => fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
// Symlinks are resolved (macOS /var → /private/var, a linked home): process.cwd() is always the real path, HOME may not be.
const real = (p) => { const a = path.resolve(p); try { return fs.realpathSync(a); } catch { const d = path.dirname(a); return d === a ? a : path.join(real(d), path.basename(a)); } };
const norm = (p) => { const r = real(p).replace(/\\/g, "/").replace(/\/+$/, ""); return IS_WIN ? r.toLowerCase() : r; };
const tilde = (p) => (norm(p).startsWith(norm(HOME)) ? "~" + real(p).slice(real(HOME).length).replace(/\\/g, "/") : p);
const cut = (s, n) => (s.length > n ? s.slice(0, Math.max(0, n - 1)).trimEnd() + "…" : s);
const pad2 = (n) => String(n).padStart(2, "0");
function stamp(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function sleep(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } }
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
const hash = (v) => crypto.createHash("sha256").update(stable(v)).digest("hex").slice(0, 16);
function loadJson(p) {
  if (!exists(p)) return { status: "missing", data: null };
  try { const t = readText(p).trim(); return { status: "ok", data: t ? JSON.parse(t) : {} }; } catch (e) { return { status: "error", error: e.message }; }
}
function backup(file) {
  try {
    if (!exists(file)) return;
    const dir = path.join(HUB, "backups");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = path.basename(file).replace(/^\./, "");
    const d = new Date();
    fs.copyFileSync(file, path.join(dir, `${stamp(d).replace(/[: ]/g, "-")}-${pad2(d.getSeconds())}-${base}`));
    const old = fs.readdirSync(dir).filter((f) => f.endsWith("-" + base)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 20))) fs.unlinkSync(path.join(dir, f));
  } catch { /* best effort */ }
}
function writeFile(file, text, opt = {}) {
  let target = file;
  try { if (exists(file)) target = fs.realpathSync(file); } catch { /* keep */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (opt.bak) backup(target);
  let mode = opt.mode;
  try { mode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  const tmp = `${target}.hub-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  try { fs.renameSync(tmp, target); } catch { fs.writeFileSync(target, text); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}
function ensureFile(file, text, made) { if (exists(file)) return false; writeFile(file, text); if (made) made.push(file); return true; }
function withLock(file, fn) {
  const lock = file + ".lock";
  let got = false;
  for (let t = 0; t < 20; t++) {
    try { fs.mkdirSync(lock); got = true; break; } catch (e) {
      if (e.code !== "EEXIST") break;
      if (Date.now() - mtime(lock) > 10000) break; // stale lock: proceed
      sleep(100);
    }
  }
  try { return fn(); } finally { if (got) try { fs.rmdirSync(lock); } catch { /* ignore */ } }
}
function upsertBlock(file, block) {
  const old = exists(file) ? readText(file) : "";
  const next = MARK_RE.test(old) ? old.replace(MARK_RE, () => block) : (old.trim() ? old.replace(/\s*$/, "\n\n") : "") + block + "\n";
  if (next === old) return false;
  writeFile(file, next, { bak: !!old });
  return true;
}
function removeBlock(file) {
  if (!exists(file)) return false;
  const old = readText(file);
  if (!MARK_RE.test(old)) return false;
  writeFile(file, old.replace(MARK_RE, "").replace(/\n{3,}/g, "\n\n").replace(/^\s+/, ""), { bak: true });
  return true;
}
function loadConfig() {
  const def = { lang: "en", tools: { cursor: true, claude: true, codex: true }, mcp: { sync: true, projectScope: true, exclude: ["node_repl"] }, skills: { link: true }, cloud: { import: true, refreshHours: 12 }, rulesIndex: true, context: { claude: 8000, codex: 3500, cursor: 6000 } };
  const j = loadJson(path.join(HUB, "config.json"));
  const c = j.status === "ok" && j.data ? j.data : {};
  return { ...def, ...c, tools: { ...def.tools, ...(c.tools || {}) }, mcp: { ...def.mcp, ...(c.mcp || {}), exclude: [...new Set([...def.mcp.exclude, ...((c.mcp && c.mcp.exclude) || [])])] }, skills: { ...def.skills, ...(c.skills || {}) }, cloud: { ...def.cloud, ...(c.cloud || {}) }, context: { ...def.context, ...(c.context || {}) } };
}
const detected = { cursor: () => isDir(CURSOR_DIR), claude: () => isDir(CLAUDE_DIR) || exists(CLAUDE_JSON), codex: () => isDir(CODEX_DIR) };

// ───────────────────────────── minimal TOML ─────────────────────────────
// Parses the whole document for reading; writing is done by line surgery on [mcp_servers.*] tables only.
function parseToml(input) {
  const src = input.replace(/^\uFEFF/, "");
  const n = src.length;
  let i = 0, line = 0;
  const data = {}, heads = [];
  let cur = data;
  const fail = (m) => { throw new Error(`TOML line ${line + 1}: ${m}`); };
  const sp = () => { while (i < n && (src[i] === " " || src[i] === "\t")) i++; };
  const comment = () => { if (src[i] === "#") while (i < n && src[i] !== "\n") i++; };
  const eol = () => { sp(); comment(); if (src[i] === "\r") i++; if (i >= n) return; if (src[i] !== "\n") fail(`unexpected '${src[i]}'`); i++; line++; };
  const wsnl = () => { for (;;) { sp(); if (src[i] === "#") comment(); else if (src[i] === "\n") { i++; line++; } else if (src[i] === "\r") i++; else break; } };
  const esc = () => {
    const c = src[i + 1]; i += 2;
    const map = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
    if (c in map) return map[c];
    if (c === "x" || c === "u" || c === "U") { const len = c === "x" ? 2 : c === "u" ? 4 : 8; const h = src.substr(i, len); if (!/^[0-9a-fA-F]+$/.test(h) || h.length !== len) fail("bad escape"); i += len; return String.fromCodePoint(parseInt(h, 16)); }
    return fail("bad escape");
  };
  const basic = () => {
    let out = "";
    if (src.startsWith('"""', i)) {
      i += 3; if (src[i] === "\r") i++; if (src[i] === "\n") { i++; line++; }
      for (;;) {
        if (i >= n) fail("unterminated string");
        if (src.startsWith('"""', i)) { i += 3; while (src[i] === '"') { out += '"'; i++; } return out; }
        if (src[i] === "\\") {
          let j = i + 1; while (src[j] === " " || src[j] === "\t") j++;
          if (src[j] === "\n" || src[j] === "\r") { i = j; while (i < n && /\s/.test(src[i])) { if (src[i] === "\n") line++; i++; } continue; }
          out += esc(); continue;
        }
        if (src[i] === "\n") line++;
        out += src[i++];
      }
    }
    i++;
    for (;;) {
      if (i >= n || src[i] === "\n") fail("unterminated string");
      if (src[i] === '"') { i++; return out; }
      if (src[i] === "\\") { out += esc(); continue; }
      out += src[i++];
    }
  };
  const literal = () => {
    if (src.startsWith("'''", i)) {
      i += 3; if (src[i] === "\r") i++; if (src[i] === "\n") { i++; line++; }
      const j = src.indexOf("'''", i); if (j < 0) fail("unterminated string");
      let k = j + 3; while (src[k] === "'") k++;
      const out = src.slice(i, k - 3); line += (out.match(/\n/g) || []).length; i = k; return out;
    }
    i++;
    const j = src.indexOf("'", i);
    if (j < 0 || src.slice(i, j).includes("\n")) fail("unterminated string");
    const out = src.slice(i, j); i = j + 1; return out;
  };
  const key = () => {
    const parts = [];
    for (;;) {
      sp();
      let k;
      if (src[i] === '"') k = basic(); else if (src[i] === "'") k = literal();
      else { const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 256)); if (!m) fail("bad key"); k = m[0]; i += k.length; }
      parts.push(k); sp();
      if (src[i] === ".") { i++; continue; }
      return parts;
    }
  };
  const descend = (root, parts) => {
    let o = root;
    for (const p of parts) {
      if (o[p] === undefined) o[p] = {};
      o = o[p];
      if (Array.isArray(o)) o = o[o.length - 1];
      if (o === null || typeof o !== "object" || o.__raw !== undefined) fail(`key conflict at '${p}'`);
    }
    return o;
  };
  const value = () => {
    sp();
    const c = src[i];
    if (c === '"') return basic();
    if (c === "'") return literal();
    if (c === "[") {
      i++; const arr = [];
      for (;;) { wsnl(); if (src[i] === "]") { i++; return arr; } arr.push(value()); wsnl(); if (src[i] === ",") { i++; continue; } if (src[i] === "]") { i++; return arr; } fail("bad array"); }
    }
    if (c === "{") {
      i++; const obj = {};
      for (;;) {
        wsnl(); if (src[i] === "}") { i++; return obj; }
        const k = key(); if (src[i] !== "=") fail("expected '='"); i++;
        const v = value(); descend(obj, k.slice(0, -1))[k[k.length - 1]] = v;
        wsnl(); if (src[i] === ",") { i++; continue; } if (src[i] === "}") { i++; return obj; } fail("bad inline table");
      }
    }
    const m = /^[^\s,\]}#]+/.exec(src.slice(i, i + 128)); if (!m) fail("bad value");
    let tok = m[0]; i += tok.length;
    if (/^\d{4}-\d{2}-\d{2}$/.test(tok) && /^ \d{2}:/.test(src.slice(i, i + 4))) { const m2 = /^ [^\s,\]}#]+/.exec(src.slice(i, i + 48)); tok += m2[0]; i += m2[0].length; }
    if (tok === "true") return true;
    if (tok === "false") return false;
    return { __raw: tok }; // numbers and dates keep their exact lexeme
  };
  while (i < n) {
    wsnl(); if (i >= n) break;
    if (src[i] === "[") {
      const arr = src[i + 1] === "["; const hl = line;
      i += arr ? 2 : 1;
      const p = key(); sp();
      if (arr) { if (!src.startsWith("]]", i)) fail("bad table header"); i += 2; } else { if (src[i] !== "]") fail("bad table header"); i++; }
      heads.push({ path: p, line: hl, array: arr });
      if (arr) {
        const parent = descend(data, p.slice(0, -1)); const k = p[p.length - 1];
        if (parent[k] === undefined) parent[k] = [];
        if (!Array.isArray(parent[k])) fail("not an array of tables");
        const o = {}; parent[k].push(o); cur = o;
      } else cur = descend(data, p);
      eol(); continue;
    }
    const k = key(); if (src[i] !== "=") fail("expected '='"); i++;
    const v = value(); descend(cur, k.slice(0, -1))[k[k.length - 1]] = v; eol();
  }
  return { data, heads };
}
const tKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const isTbl = (v) => !!v && typeof v === "object" && !Array.isArray(v) && v.__raw === undefined;
function tVal(v) {
  if (typeof v === "string") return JSON.stringify(v).replace(/\x7f/g, "\\u007f");
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (Array.isArray(v)) return "[" + v.map(tVal).join(", ") + "]";
  if (v && v.__raw !== undefined) return v.__raw;
  if (v && typeof v === "object") return "{ " + Object.keys(v).map((k) => `${tKey(k)} = ${tVal(v[k])}`).join(", ") + " }";
  return '""';
}
function tTable(parts, obj) {
  const order = ["command", "args", "url", "bearer_token_env_var", "env_vars", "cwd", "enabled"];
  const rank = (k) => (order.indexOf(k) + 1) || 99;
  const keys = Object.keys(obj).sort((a, b) => rank(a) - rank(b));
  const scalars = keys.filter((k) => !isTbl(obj[k]));
  const tables = keys.filter((k) => isTbl(obj[k]) && Object.keys(obj[k]).length);
  const blocks = [];
  if (scalars.length || !tables.length || parts.length === 2) blocks.push(`[${parts.map(tKey).join(".")}]\n` + scalars.map((k) => `${tKey(k)} = ${tVal(obj[k])}\n`).join(""));
  for (const k of tables) blocks.push(tTable([...parts, k], obj[k]));
  return blocks.join("\n");
}
/** Replace/remove [mcp_servers.<name>] tables in a config.toml text. Other content is untouched. */
function tomlEditServers(text, sets, removes) {
  const { data, heads } = parseToml(text);
  const before = (data.mcp_servers && isTbl(data.mcp_servers)) ? data.mcp_servers : {};
  const targets = new Set([...Object.keys(sets), ...removes]);
  const lines = text.split("\n");
  const kill = new Set(), anchor = {};
  heads.forEach((h, idx) => {
    if (h.path[0] !== "mcp_servers" || h.path.length < 2 || !targets.has(h.path[1])) return;
    let end = idx + 1 < heads.length ? heads[idx + 1].line : lines.length;
    while (end > h.line + 1 && /^\s*(#.*)?\r?$/.test(lines[end - 1])) end--; // keep trailing comments/blank lines
    for (let l = h.line; l < end; l++) kill.add(l);
    if (anchor[h.path[1]] === undefined) anchor[h.path[1]] = h.line;
  });
  const at = {};
  for (const [name, l] of Object.entries(anchor)) if (sets[name]) at[l] = name;
  const kept = [];
  lines.forEach((ln, idx) => {
    if (at[idx] !== undefined) {
      kept.push(tTable(["mcp_servers", at[idx]], sets[at[idx]]).trimEnd());
      let j = idx; while (j < lines.length && kill.has(j)) j++;
      if (j < lines.length && lines[j].trim() !== "") kept.push("");
    }
    if (!kill.has(idx)) kept.push(ln.replace(/\r$/, ""));
  });
  let out = kept.join("\n").replace(/\n{4,}/g, "\n\n\n").replace(/\s*$/, "");
  const eolStyle = /\r\n/.test(text) ? "\r\n" : "\n";
  for (const [name, obj] of Object.entries(sets)) if (anchor[name] === undefined) out += (out ? "\n\n" : "") + tTable(["mcp_servers", name], obj).trimEnd();
  out = out.replace(/\n/g, eolStyle) + eolStyle;
  // verify before anyone writes it
  const after = parseToml(out).data.mcp_servers || {};
  for (const [name, obj] of Object.entries(sets)) if (stable(after[name]) !== stable(obj)) throw new Error(`verification failed for '${name}'`);
  for (const name of removes) if (after[name] !== undefined) throw new Error(`could not remove '${name}'`);
  for (const name of Object.keys(before)) if (!targets.has(name) && stable(after[name]) !== stable(before[name])) throw new Error(`unrelated server '${name}' would change`);
  return out;
}

// ───────────────────────────── MCP adapters ─────────────────────────────
const NAME_OK = /^[A-Za-z0-9_-]+$/;
const ENVV = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_EXACT = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
// Servers that belong to one tool: app-injected internals, and bridges that read another tool's config.
const TOOL_LOCAL_RE = /WindowsApps[\\/]OpenAI\.Codex|[\\/]\.codex[\\/](plugins|\.tmp)[\\/]|\.claude\.json|claude_desktop_config\.json|[\\/]\.cursor[\\/]mcp\.json|[\\/]\.codex[\\/]config\.toml|[\\/]\.(?:ai-hub|samebrain)[\\/]/i;
function toolLocal(name, raw, excludes) {
  if ((excludes || []).includes(name)) return true;
  if (!raw || typeof raw !== "object") return false;
  const parts = [raw.command, ...(Array.isArray(raw.args) ? raw.args : []), raw.cwd, ...Object.values(raw.env && typeof raw.env === "object" ? raw.env : {})];
  return parts.some((x) => typeof x === "string" && TOOL_LOCAL_RE.test(x));
}
function endpointKey(core) {
  if (!core) return null;
  if (core.kind !== "stdio") return "url:" + urlKey(core.url).replace(/^https?:\/\//i, "");
  return "cmd:" + [core.command, ...core.args].join(" ").replace(/\\/g, "/").replace(/^(cmd(\.exe)?\s+\/d\s+\/c|cmd(\.exe)?\s+\/c)\s+/i, "").toLowerCase();
}
const CURSOR_VARS = new Set(["workspaceFolder", "workspaceFolderBasename", "userHome", "pathSeparator"]);
const hasEnv = (s) => typeof s === "string" && /\$\{env:/.test(s);
const arr = (v) => (Array.isArray(v) ? v.map(String) : []);
const smap = (v) => { const o = {}; if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) if (x !== null && typeof x !== "object") o[k] = String(x); return o; };
const omit = (o, keys) => { const r = {}; for (const [k, v] of Object.entries(o || {})) if (!keys.includes(k)) r[k] = v; return r; };
function mapStrings(core, fn) {
  const c = { ...core };
  for (const k of ["command", "cwd", "url"]) if (typeof c[k] === "string") c[k] = fn(c[k]);
  if (c.args) c.args = c.args.map(fn);
  for (const k of ["env", "headers"]) if (c[k]) c[k] = Object.fromEntries(Object.entries(c[k]).map(([a, b]) => [a, fn(b)]));
  return c;
}
function stdio(raw, env) { const c = { kind: "stdio", command: raw.command, args: arr(raw.args), env }; if (typeof raw.cwd === "string" && raw.cwd) c.cwd = raw.cwd; return c; }
function resolveVars(s, ctx) {
  return s.replace(/\$\{(userHome|workspaceFolder|workspaceFolderBasename|pathSeparator|\/)\}/g, (m, v) => {
    if (v === "userHome") return HOME;
    if (v === "pathSeparator" || v === "/") return path.sep;
    if (!ctx.ws) return m;
    return v === "workspaceFolder" ? ctx.ws : path.basename(ctx.ws);
  });
}
const ADAPTERS = {
  cursor: {
    toCanon(raw) {
      if (!raw || typeof raw !== "object") return { error: "not an object" };
      if (typeof raw.command === "string" && raw.command) return { core: stdio(raw, smap(raw.env)) };
      if (typeof raw.url === "string" && raw.url) {
        const t = String(raw.type || raw.transport || "").toLowerCase();
        return { core: { kind: t === "sse" || (!t && /\/sse\/?($|\?)/.test(raw.url)) ? "sse" : "http", url: raw.url, headers: smap(raw.headers) } };
      }
      return { error: "no command/url" };
    },
    fromCanon(core, existing) {
      const base = omit(existing, ["command", "args", "env", "cwd", "url", "headers"]);
      if (core.kind === "stdio") {
        const o = { ...omit(base, ["type", "transport"]), command: core.command, args: core.args };
        if (Object.keys(core.env).length) o.env = core.env;
        if (core.cwd) o.cwd = core.cwd;
        return { raw: o };
      }
      const o = { ...base, url: core.url };
      if (o.type && String(o.type).toLowerCase() === "stdio") delete o.type;
      if (Object.keys(core.headers).length) o.headers = core.headers;
      return { raw: o };
    },
  },
  claude: {
    toCanon(raw) {
      if (!raw || typeof raw !== "object") return { error: "not an object" };
      const t = String(raw.type || (raw.url ? "http" : "stdio")).toLowerCase();
      let core;
      if (t === "stdio" && typeof raw.command === "string" && raw.command) core = stdio(raw, smap(raw.env));
      else if (["http", "sse", "streamable-http", "streamablehttp"].includes(t) && typeof raw.url === "string" && raw.url) core = { kind: t === "sse" ? "sse" : "http", url: raw.url, headers: smap(raw.headers) };
      else return { error: `unsupported type '${t}'` };
      return { core: mapStrings(core, (s) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, v) => (CURSOR_VARS.has(v) ? m : `\${env:${v}}`))) };
    },
    fromCanon(core, existing, ctx, name) {
      if (!NAME_OK.test(name)) return { skip: "name" };
      const base = omit(existing, ["type", "command", "args", "env", "cwd", "url", "headers"]);
      if (core.kind !== "stdio" && ctx.cloudUrls && ctx.cloudUrls.has(urlKey(core.url)) && !existing) return { skip: "cloud" };
      const c = mapStrings(core, (s) => resolveVars(s, ctx).replace(ENVV, "${$1}"));
      if (c.kind === "stdio") return { raw: { ...base, type: "stdio", command: c.command, args: c.args, env: c.env } };
      const o = { ...base, type: c.kind, url: c.url };
      if (Object.keys(c.headers).length) o.headers = c.headers;
      return { raw: o };
    },
  },
  codex: {
    toCanon(raw) {
      if (!raw || typeof raw !== "object") return { error: "not an object" };
      if (typeof raw.command === "string" && raw.command) {
        const env = smap(raw.env);
        for (const v of Array.isArray(raw.env_vars) ? raw.env_vars : []) if (typeof v === "string" && !(v in env)) env[v] = `\${env:${v}}`;
        return { core: stdio(raw, env) };
      }
      if (typeof raw.url === "string" && raw.url) {
        const headers = smap(raw.http_headers);
        for (const [h, v] of Object.entries(smap(raw.env_http_headers))) headers[h] = `\${env:${v}}`;
        if (typeof raw.bearer_token_env_var === "string" && raw.bearer_token_env_var) headers.Authorization = `Bearer \${env:${raw.bearer_token_env_var}}`;
        return { core: { kind: "http", url: raw.url, headers } };
      }
      return { error: "no command/url" };
    },
    fromCanon(core, existing, ctx, name) {
      if (!NAME_OK.test(name)) return { skip: "name" };
      if (core.kind === "sse") return { skip: "sse" };
      const base = omit(existing, ["command", "args", "env", "env_vars", "cwd", "url", "http_headers", "env_http_headers", "bearer_token_env_var"]);
      const c = mapStrings(core, (s) => resolveVars(s, ctx));
      const keepEV = (existing && Array.isArray(existing.env_vars) ? existing.env_vars : []).filter((v) => typeof v !== "string");
      if (c.kind === "stdio") {
        if (hasEnv(c.command) || c.args.some(hasEnv) || hasEnv(c.cwd)) return { skip: "env" };
        const env = {}, ev = [...keepEV];
        for (const [k, v] of Object.entries(c.env)) {
          const m = ENV_EXACT.exec(v);
          if (m && m[1] === k) ev.push(k); else if (hasEnv(v)) return { skip: "env" }; else env[k] = v;
        }
        const o = { ...base, command: c.command };
        if (c.args.length) o.args = c.args;
        if (Object.keys(env).length) o.env = env;
        if (ev.length) o.env_vars = ev;
        if (c.cwd) o.cwd = c.cwd;
        return { raw: o };
      }
      if (hasEnv(c.url)) return { skip: "env" };
      const o = { ...base, url: c.url }, hh = {}, eh = {};
      for (const [h, v] of Object.entries(c.headers)) {
        const b = /^Bearer \$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(v), m = ENV_EXACT.exec(v);
        if (b && h.toLowerCase() === "authorization") o.bearer_token_env_var = b[1];
        else if (m) eh[h] = m[1]; else if (hasEnv(v)) return { skip: "env" }; else hh[h] = v;
      }
      if (Object.keys(hh).length) o.http_headers = hh;
      if (Object.keys(eh).length) o.env_http_headers = eh;
      return { raw: o };
    },
  },
};
function jsonEndpoint({ id, tool, file, get, set, readOnly, lock }) {
  const ad = ADAPTERS[tool];
  return {
    id, tool, file, readOnly: !!readOnly, toCanon: ad.toCanon, fromCanon: ad.fromCanon,
    read() {
      const j = loadJson(file);
      if (j.status === "error") return { status: "error", error: j.error };
      if (j.status === "missing") return { status: "ok", servers: {}, noDelete: true, mtime: 0, created: true };
      const m = get(j.data);
      return { status: "ok", servers: m && typeof m === "object" && !Array.isArray(m) ? m : {}, mtime: mtime(file) };
    },
    apply(sets, removes) {
      const run = () => {
        const j = loadJson(file);
        if (j.status === "error") throw new Error(j.error);
        const doc = j.data || {};
        const m = { ...(get(doc) || {}) };
        for (const k of removes) delete m[k];
        Object.assign(m, sets);
        set(doc, m);
        writeFile(file, JSON.stringify(doc, null, 2) + "\n", { bak: true, mode: 0o600 });
      };
      return lock ? withLock(file, run) : run();
    },
  };
}
function codexEndpoint(id, file) {
  const ad = ADAPTERS.codex;
  return {
    id, tool: "codex", file, readOnly: false, toCanon: ad.toCanon, fromCanon: ad.fromCanon,
    read() {
      if (!exists(file)) return { status: "ok", servers: {}, noDelete: true, mtime: 0, created: true };
      try {
        const { data, heads } = parseToml(readText(file));
        const ms = isTbl(data.mcp_servers) ? data.mcp_servers : {};
        const servers = {}, foreign = new Set();
        for (const [k, v] of Object.entries(ms)) {
          if (!isTbl(v)) continue;
          servers[k] = v;
          if (!heads.some((h) => !h.array && h.path.length === 2 && h.path[0] === "mcp_servers" && h.path[1] === k)) foreign.add(k);
        }
        return { status: "ok", servers, foreign, mtime: mtime(file) };
      } catch (e) { return { status: "error", error: e.message }; }
    },
    apply(sets, removes) {
      const text = exists(file) ? readText(file) : "";
      writeFile(file, tomlEditServers(text, sets, removes), { bak: true, mode: 0o600 });
    },
  };
}
const mcpServers = { get: (d) => d.mcpServers, set: (d, m) => { d.mcpServers = m; } };
function claudeProjectKey(doc, ws) { return Object.keys((doc && doc.projects) || {}).find((k) => norm(k) === norm(ws)); }
function endpointsFor(ws, cfg) {
  const on = (t) => cfg.tools[t] !== false && detected[t]();
  const eps = [];
  if (!ws) {
    if (on("cursor")) eps.push(jsonEndpoint({ id: "cursor", tool: "cursor", file: path.join(CURSOR_DIR, "mcp.json"), ...mcpServers }));
    if (on("claude") && exists(CLAUDE_JSON)) eps.push(jsonEndpoint({ id: "claude", tool: "claude", file: CLAUDE_JSON, ...mcpServers, lock: true }));
    if (on("codex")) eps.push(codexEndpoint("codex", path.join(CODEX_DIR, "config.toml")));
    if (cfg.cloud.import && exists(CLOUD_CACHE)) eps.push(cloudEndpoint());
    return eps;
  }
  if (on("cursor")) eps.push(jsonEndpoint({ id: "cursor", tool: "cursor", file: path.join(ws, ".cursor", "mcp.json"), ...mcpServers }));
  if (on("claude")) {
    eps.push(jsonEndpoint({ id: "claude", tool: "claude", file: path.join(ws, ".mcp.json"), ...mcpServers }));
    if (exists(CLAUDE_JSON)) eps.push(jsonEndpoint({ id: "claude-local", tool: "claude", file: CLAUDE_JSON, readOnly: true, get: (d) => { const k = claudeProjectKey(d, ws); return k ? d.projects[k].mcpServers : null; }, set() {} }));
  }
  if (on("codex")) eps.push(codexEndpoint("codex", path.join(ws, ".codex", "config.toml")));
  return eps;
}

// ───────────────────────────── MCP sync engine ─────────────────────────────
function syncScope(scope, eps, ctx, st, opts) {
  st.core = st.core || {}; st.tools = st.tools || {}; st.skips = st.skips || {};
  const rep = { scope, changes: [], warnings: [], skips: [], newSkips: [], localOnly: [] };
  const read = {};
  // tool-local servers are invisible to the engine on every read (before and after writes)
  const readF = (e, note) => {
    const r = e.read();
    if (r.status !== "ok" || e.id === "cloud") return r;
    const kept = {}, local = new Set();
    for (const [n, raw] of Object.entries(r.servers)) { if (toolLocal(n, raw, ctx.excludes)) { if (note) rep.localOnly.push(`${n}@${e.id}`); local.add(n); } else kept[n] = raw; }
    return { ...r, servers: kept, local };
  };
  for (const e of eps) { read[e.id] = readF(e, true); if (read[e.id].status === "error") rep.warnings.push(`${tilde(e.file)}: ${read[e.id].error}`); }
  const live = eps.filter((e) => read[e.id].status === "ok");
  if (live.filter((e) => !e.readOnly).length < (read.cloud && read.cloud.status === "ok" ? 1 : 2)) return rep; // nothing to sync between
  if (read.cloud && read.cloud.status === "ok") read.cloud = { ...read.cloud, servers: mapCloudNames(read.cloud.servers, live.filter((e) => e.id !== "cloud"), read, st, opts, ctx.excludes || []) };
  const names = new Set(Object.keys(st.core));
  for (const e of live) for (const k of Object.keys(read[e.id].servers)) names.add(k);
  const plan = {}, conv = {}, delNames = [];
  for (const name of names) {
    const cands = [], dels = [];
    for (const e of live) {
      const r = read[e.id], raw = r.servers[name];
      if (r.local && r.local.has(name)) continue; // never a source or a deletion signal
      const prev = (st.tools[e.id] || {})[name] || null, curH = raw ? hash(raw) : null;
      let c = null;
      if (raw) { c = r.foreign && r.foreign.has(name) ? { error: "non-standard TOML form" } : e.toCanon(raw, name); (conv[e.id] = conv[e.id] || {})[name] = c; }
      if (curH === prev) continue;
      if (raw) {
        if (c.error) { rep.warnings.push(`${name} @ ${e.id}: ${c.error}`); continue; }
        if (st.core[name] && hash(c.core) === st.core[name]) continue; // tool-specific extras changed only
        cands.push({ e, core: c.core, mtime: r.mtime || 0 });
      } else if ((!e.readOnly || e.deletes) && !r.noDelete && st.core[name]) dels.push(e.id);
    }
    if (cands.length) {
      cands.sort((a, b) => b.mtime - a.mtime);
      const resolved = new Set(cands.map((c) => hash(mapStrings(c.core, (x) => resolveVars(x, ctx)))));
      if (resolved.size === 1 && cands.length > 1) { const withVars = cands.find((c) => stable(c.core).includes("${")); if (withVars) cands.unshift(cands.splice(cands.indexOf(withVars), 1)[0]); }
      else if (new Set(cands.map((c) => hash(c.core))).size > 1) rep.warnings.push(`conflict '${name}': ${cands.map((c) => c.e.id).join(" vs ")} → ${cands[0].e.id} (newest file) wins`);
      plan[name] = { core: cands[0].core, src: cands[0].e.id, kind: st.core[name] ? "update" : "add" };
    } else if (dels.length) { plan[name] = { remove: true, src: dels.join("+") }; delNames.push(name); }
    else if (st.core[name]) {
      let core = null;
      for (const e of live) { const c = conv[e.id] && conv[e.id][name]; if (c && !c.error) { if (hash(c.core) === st.core[name]) { core = c.core; break; } core = core || c.core; } }
      if (core) plan[name] = { core, src: null, kind: "fill" };
    }
  }
  const guarded = new Set();
  const total = Object.keys(st.core).length;
  if (!opts.force && delNames.length >= 3 && delNames.length * 2 >= total) {
    rep.warnings.push(`guard: ${delNames.length}/${total} servers disappeared (${delNames.join(", ")}). Not deleting — run 'samebrain mcp sync --force' to confirm.`);
    for (const nm of delNames) { delete plan[nm]; guarded.add(nm); }
  }
  for (const e of live) {
    if (e.readOnly) continue;
    const r = read[e.id], sets = {}, removes = [];
    const keys = {};
    for (const [n, raw] of Object.entries(r.servers)) { const c = (conv[e.id] && conv[e.id][n]) || e.toCanon(raw, n); const k = c && c.core ? endpointKey(c.core) : null; if (k) keys[k] = n; }
    for (const [name, p] of Object.entries(plan)) {
      const raw = r.servers[name], c = conv[e.id] && conv[e.id][name];
      if (r.local && r.local.has(name)) continue; // a tool-local server owns this name here: never overwrite or delete it
      if (!raw && !p.remove) { const other = keys[endpointKey(p.core)]; if (other && other !== name) { const sk = `${e.id}:${name}`, why = `dup:${other}`; rep.skips.push({ tool: e.id, name, why }); if (st.skips[sk] !== why) rep.newSkips.push({ tool: e.id, name, why }); st.skips[sk] = why; continue; } }
      if (p.remove) { if (raw && !(c && c.error)) removes.push(name); continue; }
      if ((c && c.error) || p.src === e.id) continue;
      if (p.kind === "fill" && raw) continue;
      const out = e.fromCanon(p.core, raw || null, ctx, name);
      const sk = `${e.id}:${name}`;
      if (out.skip) { rep.skips.push({ tool: e.id, name, why: out.skip }); if (st.skips[sk] !== out.skip) rep.newSkips.push({ tool: e.id, name, why: out.skip }); st.skips[sk] = out.skip; continue; }
      delete st.skips[sk];
      if (raw && hash(out.raw) === hash(raw)) continue;
      sets[name] = out.raw;
    }
    for (const name of Object.keys(sets)) rep.changes.push({ name, tool: e.id, action: r.servers[name] ? "update" : "add", from: plan[name].src });
    for (const name of removes) rep.changes.push({ name, tool: e.id, action: "remove", from: plan[name].src });
    if (!Object.keys(sets).length && !removes.length) continue;
    if (opts.dry) continue;
    try { e.apply(sets, removes); read[e.id] = { ...readF(e, false), wrote: true, wasNew: !!r.created }; if (read[e.id].status !== "ok") throw new Error(read[e.id].error); }
    catch (err) { rep.warnings.push(`${tilde(e.file)}: write failed — ${err.message}`); read[e.id] = { ...r, failed: true }; }
  }
  if (opts.dry) return rep;
  for (const e of live) {
    const r = read[e.id]; if (r.status !== "ok" || r.failed) continue;
    const old = st.tools[e.id] || {}, nt = {};
    for (const [k, raw] of Object.entries(r.servers)) nt[k] = hash(raw);
    for (const g of guarded) if (old[g] && !nt[g]) nt[g] = old[g];
    if (r.local) for (const n of r.local) delete nt[n];
    st.tools[e.id] = nt;
    if (r.wrote && r.wasNew && ctx.ws) excludeFromGit(ctx.ws, e.file);
  }
  for (const [name, p] of Object.entries(plan)) { if (p.remove) delete st.core[name]; else st.core[name] = hash(p.core); }
  return rep;
}
function excludeFromGit(ws, file) {
  try {
    const info = path.join(ws, ".git", "info");
    if (!isDir(info)) return;
    const rel = "/" + path.relative(ws, file).replace(/\\/g, "/");
    const ex = path.join(info, "exclude");
    const cur = exists(ex) ? readText(ex) : "";
    if (!cur.split(/\r?\n/).includes(rel)) fs.writeFileSync(ex, cur.replace(/\s*$/, "\n") + rel + "\n");
  } catch { /* ignore */ }
}
function projectMcpRoot(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  for (;;) {
    if (norm(dir) !== norm(HOME) && [".cursor/mcp.json", ".mcp.json", ".codex/config.toml", ".git", "docs/ops/WORK_QUEUE.md"].some((f) => exists(path.join(dir, f)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
function mcpSync(cwd, opts = {}) {
  const cfg = loadConfig();
  const stFile = path.join(HUB, "state", "mcp-state.json");
  const lock = path.join(HUB, "state", "sync.lock");
  fs.mkdirSync(path.dirname(stFile), { recursive: true });
  if (!opts.dry) {
    try { fs.mkdirSync(lock); } catch (e) { if (e.code === "EEXIST" && Date.now() - mtime(lock) < 30000) return { reports: [], busy: true }; }
  }
  try {
    const j = loadJson(stFile);
    if (j.status === "error") throw new Error(`state file unreadable: ${j.error}`);
    const st = j.data || { version: 1, scopes: {} };
    st.scopes = st.scopes || {};
    const reports = [];
    st.scopes.user = st.scopes.user || {};
    const cloudUrls = cfg.cloud.import ? cloudUrlSet() : null;
    const excludes = cfg.mcp.exclude;
    reports.push(syncScope("user", endpointsFor(null, cfg), { ws: null, cloudUrls, excludes }, st.scopes.user, opts));
    const ws = cfg.mcp.projectScope ? projectMcpRoot(cwd) : null;
    if (ws) {
      const key = "project:" + norm(ws);
      const eps = endpointsFor(ws, cfg);
      const active = st.scopes[key] || eps.some((e) => { const r = e.read(); return r.status === "ok" && Object.keys(r.servers).length; });
      if (active) { st.scopes[key] = st.scopes[key] || {}; const rep = syncScope(key, eps, { ws, cloudUrls, excludes }, st.scopes[key], opts); rep.ws = ws; reports.push(rep); }
    }
    if (!opts.dry) writeFile(stFile, JSON.stringify(st, null, 2) + "\n", { mode: 0o600 });
    return { reports };
  } finally { if (!opts.dry) try { fs.rmdirSync(lock); } catch { /* ignore */ } }
}
const SKIP_WHY = {
  ar: { name: "الاسم يحتوي رموزاً غير مدعومة (المسموح: حروف/أرقام/-/_)", sse: "Codex لا يدعم نقل SSE (استخدم Streamable HTTP أو mcp-remote)", env: "يستخدم ${env:…} بصيغة لا يدعمها Codex (انقله يدوياً)", cloud: "" },
  en: { name: "name has unsupported characters (allowed: letters/digits/-/_)", sse: "Codex has no SSE transport (use Streamable HTTP or mcp-remote)", env: "uses ${env:…} in a form Codex cannot express (add manually)", cloud: "" },
};
function formatSync(res, lang, onlyNew) {
  const out = [];
  if (res.busy) return out;
  for (const rep of res.reports) {
    const head = rep.scope === "user" ? "user" : `project ${tilde(rep.ws || "")}`;
    const by = {};
    for (const c of rep.changes) (by[`${c.action} ${c.name}`] = by[`${c.action} ${c.name}`] || { from: c.from, tools: [] }).tools.push(c.tool);
    for (const [k, v] of Object.entries(by)) out.push(`[${head}] ${k.replace(/^add/, "+").replace(/^remove/, "−").replace(/^update/, "~")} → ${v.tools.join(", ")}${v.from ? ` (from ${v.from === "cloud" ? "claude.ai" : v.from})` : ""}`);
    for (const s of (onlyNew ? rep.newSkips : rep.skips).filter((x) => x.why !== "cloud")) {
      if (s.why.startsWith("dup:")) out.push(`[${head}] = ${s.name} → ${s.tool}: ${lang === "en" ? "same server already there as" : "الخادم نفسه موجود فيها باسم"} '${s.why.slice(4)}'`);
      else out.push(`[${head}] ! ${s.name} ✗ ${s.tool}: ${SKIP_WHY[lang][s.why] || s.why}`);
    }
    if (!onlyNew && rep.localOnly && rep.localOnly.length) out.push(`[${head}] · ${lang === "en" ? "tool-local, not synced" : "خاصة بأداتها ولا تُزامَن"}: ${rep.localOnly.join(", ")}`);
    for (const w of rep.warnings) out.push(`[${head}] ! ${w}`);
  }
  return out;
}

// ───────────────────────────── cloud connectors (claude.ai) ─────────────────────────────
// Claude Code already receives claude.ai connectors natively. This layer mirrors them into Cursor and
// Codex (as remote MCP servers by URL), keeps local copies from shadowing them in Claude Code, and can
// publish local remote servers to claude.ai (`cloud push`, via `claude mcp add --web`).
const CLOUD_CACHE = path.join(HUB, "state", "cloud-connectors.json");
const urlKey = (u) => String(u || "").trim().replace(/\/+$/, "").replace(/^(https?:\/\/[^/?#]+)/i, (m) => m.toLowerCase());
// OAuth for these hosts only accepts claude.ai's registered client: they cannot work in other tools.
const anthropicHosted = (u) => { try { return /(^|\.)(claude\.ai|claude\.com|anthropic\.com|googleapis\.com)$/i.test(new URL(u).hostname); } catch { return true; } };
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "connector";
function cloudCache() { const j = loadJson(CLOUD_CACHE); return j.status === "ok" && j.data ? j.data : null; }
function cloudUrlSet() { const c = cloudCache(); return new Set(((c && c.connectors) || []).map((x) => urlKey(x.url))); }
function cloudEndpoint() {
  return {
    id: "cloud", tool: "cloud", file: CLOUD_CACHE, readOnly: true, deletes: true,
    toCanon: (raw) => (raw && raw.url ? { core: { kind: "http", url: raw.url, headers: {} } } : { error: "no url" }),
    fromCanon: () => ({ skip: "cloud" }),
    read() {
      const c = cloudCache();
      if (!c || !Array.isArray(c.connectors)) return { status: "error", error: "cloud cache unreadable" };
      const servers = {};
      for (const x of c.connectors) if (!x.hosted && x.url) servers[x.slug] = { url: x.url };
      return { status: "ok", servers, mtime: Date.parse(c.fetched) || 0 };
    },
    apply() { throw new Error("read-only"); },
  };
}
/** Give each connector a stable local name; never take over a server the user already had. */
function mapCloudNames(servers, others, read, st, opts, excl = []) {
  st.cloudNames = st.cloudNames || {};
  const owned = (key) => {
    for (const e of others) for (const [n, raw] of Object.entries(read[e.id].servers)) {
      const c = e.toCanon(raw, n);
      if (c.core && c.core.kind !== "stdio" && urlKey(c.core.url) === key) return n;
    }
    return null;
  };
  const out = {};
  for (const [slug, raw] of Object.entries(servers)) {
    const key = urlKey(raw.url);
    let nm = st.cloudNames[key];
    if (nm === undefined) {
      if (owned(key)) nm = null; // already configured locally under its own name: leave it alone
      else {
        nm = slug;
        const taken = (n) => st.core[n] || others.some((e) => read[e.id].servers[n]) || Object.values(st.cloudNames).includes(n);
        if (taken(nm)) { nm = `${slug}-claudeai`; let i = 2; while (taken(nm)) nm = `${slug}-claudeai-${i++}`; }
      }
      if (!opts.dry) st.cloudNames[key] = nm;
    }
    if (nm && !excl.includes(nm)) out[nm] = raw;
  }
  return out;
}
function findClaudeBin() {
  if (process.env.CLAUDE_BIN && exists(process.env.CLAUDE_BIN)) return process.env.CLAUDE_BIN;
  const probe = spawnSync(IS_WIN ? "where" : "which", ["claude"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (probe.status === 0 && probe.stdout) {
    const hits = probe.stdout.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && exists(x));
    const pick = hits.find((x) => /\.exe$/i.test(x)) || hits.find((x) => /\.(cmd|bat)$/i.test(x)) || hits[0];
    if (pick) return pick;
  }
  for (const p of [path.join(HOME, ".local", "bin", IS_WIN ? "claude.exe" : "claude"), path.join(CLAUDE_DIR, "local", IS_WIN ? "claude.exe" : "claude")]) if (exists(p)) return p;
  for (const base of [".cursor", ".vscode", ".windsurf"]) {
    const dir = path.join(HOME, base, "extensions");
    if (!isDir(dir)) continue;
    const hits = fs.readdirSync(dir).filter((d) => d.startsWith("anthropic.claude-code-"))
      .map((d) => path.join(dir, d, "resources", "native-binary", IS_WIN ? "claude.exe" : "claude")).filter(exists)
      .sort((a, b) => mtime(b) - mtime(a));
    if (hits.length) return hits[0];
  }
  return null;
}
function runClaude(args, opt = {}) {
  const bin = findClaudeBin();
  if (!bin) return { error: "claude CLI not found (set CLAUDE_BIN)" };
  if (/\.m?js$/i.test(bin)) { const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", timeout: opt.timeout || 180000, cwd: HOME, windowsHide: true, stdio: opt.inherit ? "inherit" : "pipe" }); return r.error ? { error: r.error.message } : { status: r.status, out: `${r.stdout || ""}\n${r.stderr || ""}` }; }
  const shell = IS_WIN && /\.(cmd|bat)$/i.test(bin);
  const q = (a) => (shell ? `"${String(a).replace(/"/g, '""')}"` : a);
  const r = spawnSync(shell ? q(bin) : bin, args.map(q), { encoding: "utf8", timeout: opt.timeout || 180000, cwd: HOME, shell, windowsHide: true, stdio: opt.inherit ? "inherit" : "pipe", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  if (r.error) return { error: r.error.code === "ETIMEDOUT" ? "timed out" : r.error.message };
  return { status: r.status, out: `${r.stdout || ""}\n${r.stderr || ""}` };
}
function parseClaudeList(text) {
  const out = [];
  for (const raw of text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const m = /^claude\.ai\s+(.+?):\s+(https?:\/\/\S+?)(?:\s+\((?:HTTP|SSE|WS)\))?\s+-\s+(.*)$/i.exec(raw.trim());
    if (!m) continue;
    const label = m[1].trim(), url = m[2];
    out.push({ label, slug: slugify(label), url, hosted: anthropicHosted(url), state: m[3].replace(/\s+—.*$/, "").trim() });
  }
  const seen = new Set();
  return out.filter((x) => (seen.has(x.slug) ? false : seen.add(x.slug)));
}
function cloudRefresh(force) {
  const lock = path.join(HUB, "state", "cloud.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try { fs.mkdirSync(lock); } catch (e) { if (e.code === "EEXIST" && Date.now() - mtime(lock) < 600000) return { busy: true }; }
  try {
    const prev = cloudCache();
    const r = runClaude(["mcp", "list"]);
    const now = new Date().toISOString();
    const keep = (why) => { writeFile(CLOUD_CACHE, JSON.stringify({ ...(prev || { connectors: [] }), fetched: prev ? prev.fetched : now, checked: now, lastError: why }, null, 2) + "\n", { mode: 0o600 }); return { error: why, kept: prev ? prev.connectors.length : 0 }; };
    if (r.error) return keep(r.error);
    if (!/Checking MCP server health|No MCP servers configured|:\s+\S.*\s-\s/.test(r.out)) return keep(`unexpected output from 'claude mcp list' (exit ${r.status})`);
    const list = parseClaudeList(r.out);
    if (!list.length && prev && prev.connectors && prev.connectors.length && !force) return keep("claude.ai returned no connectors (not signed in with a claude.ai subscription?) — kept the previous list; use 'cloud refresh --force' to accept an empty list");
    writeFile(CLOUD_CACHE, JSON.stringify({ fetched: now, checked: now, source: "claude mcp list", connectors: list }, null, 2) + "\n", { mode: 0o600 });
    return { connectors: list };
  } finally { try { fs.rmdirSync(lock); } catch { /* ignore */ } }
}
function cloudMaybeRefreshInBackground(cfg) {
  if (!cfg.cloud.import || cfg.tools.claude === false || !detected.claude()) return;
  const c = cloudCache();
  const age = c ? Date.now() - Date.parse(c.checked || c.fetched || 0) : Infinity;
  if (age < (cfg.cloud.refreshHours || 12) * 3600000) return;
  if (Date.now() - mtime(path.join(HUB, "state", "cloud.lock")) < 600000) return;
  try { spawn(process.execPath, [exists(HUB_JS) ? HUB_JS : __filename, "cloud", "refresh", "--no-sync"], { detached: true, stdio: "ignore", windowsHide: true, cwd: HOME }).unref(); } catch { /* ignore */ }
}
function cmdCloud(sub, flags, pos) {
  const cfg = loadConfig();
  if (sub === "refresh") {
    const r = cloudRefresh(!!flags.force);
    if (r.busy) return console.log("a refresh is already running");
    if (r.error) { console.log(`! ${r.error}${r.kept ? ` (kept ${r.kept} known connector(s))` : ""}`); process.exitCode = 1; return; }
    console.log(`✓ ${r.connectors.length} claude.ai connector(s) found`);
    if (!cfg.cloud.import || flags["no-sync"]) return; // background refresh: the next session's hook applies and reports it
    const lines = formatSync(mcpSync(process.cwd(), {}), cfg.lang, false);
    if (lines.length) console.log(lines.join("\n"));
    return;
  }
  if (sub === "list") {
    const c = cloudCache();
    if (!c) return console.log("no data yet — run: samebrain cloud refresh");
    console.log(`claude.ai connectors — checked ${c.checked || c.fetched}${c.lastError ? `  (! ${c.lastError})` : ""}`);
    const st = (loadJson(path.join(HUB, "state", "mcp-state.json")).data || { scopes: {} }).scopes.user || {};
    const names = st.cloudNames || {};
    const eps = endpointsFor(null, cfg).filter((e) => e.id !== "cloud");
    const reads = Object.fromEntries(eps.map((e) => [e.id, e.read()]));
    for (const x of c.connectors) {
      let where;
      if (x.hosted) where = "claude.ai / Claude Code only (sign-in bound to claude.ai)";
      else {
        const nm = names[urlKey(x.url)];
        if (nm === null) where = "already configured locally";
        else if (!nm) where = "not mirrored yet";
        else where = `as '${nm}' in: claude (native)` + eps.filter((e) => e.tool !== "claude" && reads[e.id].status === "ok" && reads[e.id].servers[nm]).map((e) => ", " + e.id).join("");
      }
      console.log(`  ${x.label.padEnd(28)} ${x.state.padEnd(18)} ${where}\n    ${x.url}`);
    }
    return;
  }
  if (sub === "push") {
    console.log("checking claude.ai connectors…");
    const ref = cloudRefresh(false);
    if (ref.error && !cloudCache()) throw new Error(ref.error);
    const have = cloudUrlSet();
    const want = new Set(pos);
    const cands = new Map(), notes = [];
    for (const e of endpointsFor(null, cfg).filter((x) => x.id !== "cloud")) {
      const r = e.read(); if (r.status !== "ok") continue;
      for (const [n, raw] of Object.entries(r.servers)) {
        if (want.size && !want.has(n)) continue;
        const c = e.toCanon(raw, n); if (!c.core || cands.has(n)) continue;
        if (c.core.kind === "stdio") { notes.push(`- ${n}: local (stdio) server — claude.ai connects from Anthropic's servers; host it remotely or use an MCP tunnel`); cands.set(n, null); continue; }
        if (have.has(urlKey(c.core.url))) { cands.set(n, null); continue; }
        if (!/^https:\/\//i.test(c.core.url)) { notes.push(`- ${n}: not an https:// address`); cands.set(n, null); continue; }
        if (Object.keys(c.core.headers).length) { notes.push(`- ${n}: uses static headers/tokens — connectors use OAuth; add it at claude.ai/customize/connectors if the server supports OAuth`); cands.set(n, null); continue; }
        cands.set(n, { url: c.core.url, from: e.id });
      }
    }
    const todo = [...cands].filter(([, v]) => v);
    for (const [n, v] of todo) console.log(`${flags["dry-run"] ? "would add" : "+"} ${n}  ${v.url}  (from ${v.from})`);
    if (notes.length) console.log("not pushed:\n" + notes.join("\n"));
    if (!todo.length) return console.log("nothing to push");
    if (flags["dry-run"]) return console.log("(dry run)");
    const pushed = [];
    for (const [n, v] of todo) {
      console.log(`\n→ claude mcp add --web ${n} ${v.url}`);
      const r = runClaude(["mcp", "add", "--web", n, v.url], { inherit: true, timeout: 660000 });
      if (r.error || r.status !== 0) { console.log(`! ${n}: ${r.error || `exit ${r.status}`}`); continue; }
      pushed.push([n, v]);
    }
    const after = cloudRefresh(true);
    const now = new Set(((after.connectors) || []).map((x) => urlKey(x.url)));
    // the connector now owns these servers: drop Claude Code's local copy so it doesn't hide the connector
    const stFile = path.join(HUB, "state", "mcp-state.json");
    const sj = loadJson(stFile).data || { version: 1, scopes: {} }; sj.scopes = sj.scopes || {}; const us = (sj.scopes.user = sj.scopes.user || {});
    us.cloudNames = us.cloudNames || {}; us.tools = us.tools || {};
    const claudeEp = endpointsFor(null, cfg).find((e) => e.id === "claude");
    for (const [n, v] of pushed) {
      if (!now.has(urlKey(v.url))) { console.log(`! ${n}: not visible on claude.ai yet — run 'samebrain cloud refresh' after finishing on claude.ai`); continue; }
      us.cloudNames[urlKey(v.url)] = n;
      if (claudeEp) { const r = claudeEp.read(); if (r.status === "ok" && r.servers[n]) { claudeEp.apply({}, [n]); if (us.tools.claude) delete us.tools.claude[n]; console.log(`✓ ${n}: now a claude.ai connector (local Claude Code copy removed so it doesn't hide the connector)`); } else console.log(`✓ ${n}: now a claude.ai connector`); }
    }
    writeFile(stFile, JSON.stringify(sj, null, 2) + "\n", { mode: 0o600 });
    return;
  }
  throw new Error("usage: samebrain cloud <refresh [--force] | list | push [--dry-run] [name…]>");
}

// ───────────────────────────── shared helpers ─────────────────────────────
function readTail(file, bytes = 65536) {
  const size = fs.statSync(file).size;
  if (size <= bytes) return readText(file);
  const fd = fs.openSync(file, "r");
  try { const buf = Buffer.alloc(bytes); fs.readSync(fd, buf, 0, bytes, size - bytes); const s = buf.toString("utf8"); return s.slice(s.indexOf("\n") + 1); } finally { fs.closeSync(fd); }
}
function parseSessions(file, limit) {
  if (!exists(file)) return [];
  const out = []; let cur = null;
  for (const l of readTail(file).split(/\r?\n/)) {
    const m = /^##\s+(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}))?\s*\|\s*(.+)$/.exec(l);
    if (m) {
      const p = m[3].split("|").map((s) => s.trim());
      cur = { date: m[1], time: m[2] || "", tool: p[0] || "", task: p.length > 2 ? p[1] : "", title: p.length > 2 ? p.slice(2).join(" | ") : p[1] || "", next: "" };
      out.push(cur); continue;
    }
    if (cur && !cur.next) { const nx = /^\s*[-*]\s*\**\s*(?:التالي|Next)\s*\**\s*[:：]\s*\**\s*(.+)$/i.exec(l); if (nx) cur.next = nx[1].trim(); }
  }
  return limit ? out.slice(-limit) : out;
}
function parseQueue(file) {
  const q = { active: "", activeTitle: "", counts: {} };
  if (!exists(file)) return q;
  const secs = readText(file).split(/^##\s+/m).slice(1);
  for (const s of secs) {
    const nl = s.indexOf("\n"); const head = nl < 0 ? s : s.slice(0, nl); const body = nl < 0 ? "" : s.slice(nl + 1);
    const k = /in_progress|paused|inbox|done/.exec(head); if (!k) continue;
    const titles = body.split(/\r?\n/).filter((l) => /^###\s+/.test(l)).map((l) => l.replace(/^###\s+/, "").trim());
    q.counts[k[0]] = titles.length;
    if (k[0] === "in_progress") { q.active = body.split(/\r?\n/).filter((l) => !/^\s*\*\(.*\)\*\s*$/.test(l)).join("\n").trim(); q.activeTitle = titles[0] || ""; }
  }
  return q;
}
function memoryIndex(root) {
  const out = [];
  for (const d of ["decisions", "patterns", "mistakes"]) {
    const dir = path.join(root, d);
    if (!isDir(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !/^readme\.md$/i.test(f)).sort();
    if (files.length) out.push(`${d} (${files.length}): ${files.slice(-3).reverse().join(", ")}`);
  }
  return out;
}
function parseFront(file) {
  const raw = readText(file);
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const meta = { description: "", globs: "", always: false, name: "" };
  if (!m) return meta;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]); if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v) || v === "") { const parts = []; while (lines[i + 1] && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim().replace(/^-\s+/, "")); v = parts.join(kv[1] === "globs" ? ", " : " "); }
    v = v.replace(/^\[|\]$/g, "").replace(/["']/g, "");
    if (kv[1] === "description") meta.description = v;
    if (kv[1] === "globs") meta.globs = v;
    if (kv[1] === "name") meta.name = v;
    if (kv[1] === "alwaysApply") meta.always = /^true$/i.test(v);
  }
  return meta;
}
function listRules(ws) {
  const out = [];
  const walk = (dir, rel, depth) => {
    if (!isDir(dir) || depth > 3) return;
    for (const f of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, f);
      if (isDir(p)) walk(p, rel + f + "/", depth + 1);
      else if (f.endsWith(".mdc")) out.push({ file: rel + f, ...parseFront(p) });
    }
  };
  walk(path.join(ws, ".cursor", "rules"), "", 0);
  return out;
}
function listSkills(ws) {
  const seen = new Map();
  for (const root of [".agents/skills", ".cursor/skills", ".claude/skills"]) {
    const dir = path.join(ws, root);
    if (!isDir(dir)) continue;
    for (const d of fs.readdirSync(dir).sort()) {
      const sk = path.join(dir, d, "SKILL.md");
      if (!exists(sk) || seen.has(d)) continue;
      seen.set(d, { name: d, path: `${root}/${d}/SKILL.md`, description: parseFront(sk).description });
    }
  }
  return [...seen.values()];
}
function linkSkills() {
  const cfg = loadConfig(); const made = [];
  if (!cfg.skills.link) return made;
  const roots = [path.join(HOME, ".agents", "skills"), path.join(CLAUDE_DIR, "skills"), path.join(CURSOR_DIR, "skills"), path.join(CODEX_DIR, "skills"), path.join(HUB, "skill")];
  const targets = [];
  if (detected.codex() || detected.cursor()) targets.push(roots[0]);
  if (detected.claude()) targets.push(roots[1]);
  const real = new Map();
  for (const root of roots) {
    if (!isDir(root)) continue;
    for (const d of fs.readdirSync(root)) {
      if (d.startsWith(".") || d.toLowerCase() === "synced") continue;
      const p = path.join(root, d);
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { if (!exists(p)) { try { fs.unlinkSync(p); } catch { try { fs.rmdirSync(p); } catch { /* ignore */ } } } continue; }
      if (st.isDirectory() && exists(path.join(p, "SKILL.md")) && !real.has(d)) real.set(d, p);
    }
  }
  for (const t of targets) {
    for (const [name, src] of real) {
      const dst = path.join(t, name);
      let present = false; try { fs.lstatSync(dst); present = true; } catch { /* absent */ }
      if (present || norm(path.dirname(src)) === norm(t)) continue;
      try { fs.mkdirSync(t, { recursive: true }); fs.symlinkSync(src, dst, IS_WIN ? "junction" : "dir"); made.push(`${name} → ${tilde(t)}`); } catch { /* ignore */ }
    }
  }
  return made;
}
function readStdin() {
  if (process.stdin.isTTY) return {};
  try { const t = fs.readFileSync(0, "utf8"); return t.trim() ? JSON.parse(t) : {}; } catch { return {}; }
}
function patchJson(file, fn) {
  const j = loadJson(file);
  if (j.status === "error") throw new Error(`${tilde(file)}: ${j.error}`);
  const doc = j.data || {}; const before = stable(doc);
  fn(doc);
  if (stable(doc) === before) return false;
  writeFile(file, JSON.stringify(doc, null, 2) + "\n", { bak: j.status === "ok" });
  return true;
}
function cmdMcp(sub, flags, pos) {
  const cfg = loadConfig();
  const cwd = flags.cwd || process.cwd();
  if (sub === "sync") {
    const res = mcpSync(cwd, { dry: !!flags["dry-run"], force: !!flags.force });
    if (res.busy) return console.log("another sync is running; try again in a few seconds");
    const lines = formatSync(res, cfg.lang, false);
    console.log(lines.length ? lines.join("\n") : "MCP: everything is in sync");
    if (flags["dry-run"]) console.log("(dry run: nothing was written)");
    return;
  }
  if (sub === "list") {
    const ws = cfg.mcp.projectScope ? projectMcpRoot(cwd) : null;
    for (const [label, eps] of [["user", endpointsFor(null, cfg)], ...(ws ? [[`project ${tilde(ws)}`, endpointsFor(ws, cfg)]] : [])]) {
      const rows = {};
      for (const e of eps) { const r = e.read(); if (r.status !== "ok") { console.log(`! ${tilde(e.file)}: ${r.error}`); continue; } for (const [k, raw] of Object.entries(r.servers)) { const c = e.toCanon(raw, k); (rows[k] = rows[k] || { kind: c.core ? c.core.kind : "?", in: [] }).in.push(e.id); } }
      if (!Object.keys(rows).length) continue;
      console.log(`[${label}]  tools: ${eps.map((e) => e.id).join(", ")}`);
      for (const [k, v] of Object.entries(rows).sort()) console.log(`  ${k.padEnd(28)} ${v.kind.padEnd(6)} ${v.in.join(", ")}`);
    }
    return;
  }
  if (sub === "exclude") {
    const file = path.join(HUB, "config.json");
    const c = loadJson(file).data || {};
    c.mcp = c.mcp || {};
    const cur = new Set(c.mcp.exclude || []);
    if (flags.remove) pos.forEach((n) => cur.delete(n)); else pos.forEach((n) => cur.add(n));
    c.mcp.exclude = [...cur].sort();
    writeFile(file, JSON.stringify(c, null, 2) + "\n");
    console.log(`exclude: ${["node_repl", ...c.mcp.exclude.filter((x) => x !== "node_repl")].join(", ")}`);
    console.log(pos.length && !flags.remove ? "excluded servers are no longer synced; copies already made stay until you remove them (samebrain mcp remove <name>)" : "");
    return;
  }
  if (sub === "remove") {
    const name = pos[0]; if (!name) throw new Error("usage: samebrain mcp remove <name> [--project]");
    const ws = flags.project ? projectMcpRoot(cwd) : null;
    if (flags.project && !ws) throw new Error("no project here");
    for (const e of endpointsFor(ws, cfg)) { if (e.readOnly) continue; const r = e.read(); if (r.status === "ok" && r.servers[name]) { e.apply({}, [name]); console.log(`− ${name} @ ${tilde(e.file)}`); } }
    mcpSync(cwd, { force: true });
    return;
  }
  throw new Error("usage: samebrain mcp <sync [--dry-run] [--force] | list | remove <name> [--project] | exclude <name…> [--remove]>");
}

// ───────────────────────────── projects and stores ─────────────────────────────
// A project is the nearest git root (or repo-mode store) above the working folder; with no repo, the folder itself.
// Its store lives in the repo (docs/ops + docs/ai-memory) after `samebrain init`, otherwise in ~/.samebrain/projects/<id>/.
function projectRoot(cwd) {
  const start = path.resolve(cwd || process.cwd());
  if (norm(start) === norm(HUB) || norm(start).startsWith(norm(HUB) + "/")) return null;
  let dir = start;
  for (;;) {
    if (norm(dir) === norm(HOME)) break;
    if (exists(path.join(dir, ".git")) || exists(path.join(dir, "docs", "ops", "WORK_QUEUE.md"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (norm(start) === norm(HOME) || path.dirname(start) === start) return null;
  return start;
}
const projectId = (ws) => `${slugify(path.basename(ws))}-${crypto.createHash("sha256").update(norm(ws)).digest("hex").slice(0, 8)}`;
function storeFor(ws) {
  if (exists(path.join(ws, "docs", "ops", "WORK_QUEUE.md"))) return { mode: "repo", ops: path.join(ws, "docs", "ops"), mem: path.join(ws, "docs", "ai-memory") };
  const base = path.join(HUB, "projects", projectId(ws));
  return { mode: "global", base, ops: path.join(base, "ops"), mem: path.join(base, "memory") };
}
function ensureStore(ws, st, lang) {
  if (st.mode !== "global") return;
  const T = templates(lang);
  ensureFile(path.join(st.ops, "WORK_QUEUE.md"), T.queue);
  ensureFile(path.join(st.ops, "SESSION_LOG.md"), T.log);
  ensureFile(path.join(st.ops, "README.md"), T.opsReadme);
  ensureFile(path.join(st.ops, "task-logs", "_TEMPLATE.md"), T.task);
  ensureFile(path.join(st.mem, "README.md"), T.memReadme);
  for (const d of ["decisions", "patterns", "mistakes"]) fs.mkdirSync(path.join(st.mem, d), { recursive: true });
  const meta = path.join(st.base, "project.json");
  const j = loadJson(meta).data || {};
  if (j.path !== ws) writeFile(meta, JSON.stringify({ path: ws, name: path.basename(ws) }, null, 2) + "\n");
}
function projectsLoad() { const j = loadJson(path.join(HUB, "projects.json")); return j.status === "ok" && j.data ? j.data : {}; }
function projectTouch(ws, tool) {
  try {
    const all = projectsLoad(); const k = norm(ws);
    all[k] = { path: ws, name: path.basename(ws), lastSeen: stamp(), lastTool: tool || (all[k] && all[k].lastTool) || "" };
    writeFile(path.join(HUB, "projects.json"), JSON.stringify(all, null, 2) + "\n");
  } catch { /* hub may be read-only in a sandbox */ }
}

// ───────────────────────────── live session capture ─────────────────────────────
// Every tool's end-of-turn hook stores the agent's last reply, so the next session (in any tool) can see what
// happened even when nobody wrote a handoff note.
const LIVE = path.join(HUB, "live");
const liveFile = (sid) => path.join(LIVE, String(sid).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) + ".json");
function liveUpdate(sid, patch) {
  if (!sid) return;
  const f = liveFile(sid);
  const prev = loadJson(f).data || {};
  const next = { ...prev, ...patch, sid };
  if (!next.start) next.start = new Date().toISOString();
  writeFile(f, JSON.stringify(next) + "\n");
}
function liveList(maxAgeDays = 30) {
  if (!isDir(LIVE)) return [];
  const out = [], cutoff = Date.now() - maxAgeDays * 864e5;
  for (const f of fs.readdirSync(LIVE)) {
    if (!f.endsWith(".json")) continue;
    const p = path.join(LIVE, f);
    if (mtime(p) < cutoff) { try { fs.unlinkSync(p); } catch { /* ignore */ } continue; }
    const j = loadJson(p).data; if (j) out.push(j);
  }
  return out.sort((a, b) => (a.ts || a.start || "") < (b.ts || b.start || "") ? 1 : -1);
}

// ───────────────────────────── text ─────────────────────────────
const TXT = {
  en: {
    live: "Live summary from samebrain. Current tool:", store: "Project store", inRepo: "in this repo", active: "Active task", none: "No active task.",
    waiting: "paused/inbox", recent: "Recent sessions in this project (all tools)", next: "Next",
    unlogged: "Recent sessions without a handoff note (their last reply; read the transcript for more)", turns: "turns",
    others: "Other projects (latest activity)", mem: "Memory index", memP: "project", memG: "cross-project",
    mcp: "MCP sync (takes effect in each tool's next session)", rules: "Scoped rules in .cursor/rules (read the file when its description or glob matches)",
    alwaysRules: "Always-on rules in .cursor/rules — read them now, before any work",
  },
  ar: {
    live: "ملخص حيّ من samebrain. الأداة الحالية:", store: "مخزن المشروع", inRepo: "داخل المستودع", active: "المهمة النشطة", none: "لا توجد مهمة نشطة.",
    waiting: "معلّق/وارد", recent: "آخر الجلسات في هذا المشروع (كل الأدوات)", next: "التالي",
    unlogged: "جلسات حديثة بلا ملاحظة تسليم (آخر رد فيها؛ اقرأ الـ transcript للمزيد)", turns: "أدوار",
    others: "مشاريع أخرى (آخر نشاط)", mem: "فهرس الذاكرة", memP: "المشروع", memG: "العامة",
    mcp: "مزامنة MCP (تتفعّل في الجلسة التالية لكل أداة)", rules: "قواعد مشروطة في .cursor/rules (اقرأ الملف عند مطابقة الوصف أو المسار)",
    alwaysRules: "قواعد دائمة في .cursor/rules — اقرأها الآن قبل أي عمل",
  },
};
const CMD = 'node "$HOME/.samebrain/bin/samebrain.js"';
/** The shared protocol. `ops`/`mem` are how the store paths are named for this reader. */
function protocol(lang, ops, mem, intro) {
  if (lang === "ar") return [
    "## samebrain: ذاكرة مشتركة بين Cursor و Claude Code و Codex", "",
    "الأدوات الثلاث تتشارك ذاكرة واحدة لكل مشروع، فيمكن نقل العمل بينها في منتصف المهمة.", intro ? intro : "", "",
    "| العنصر | المكان |", "|---|---|",
    `| المهام | \`${ops}/WORK_QUEUE.md\` و \`${ops}/task-logs/T-XXX.md\` |`,
    `| سجل الجلسات | \`${ops}/SESSION_LOG.md\` (إلحاق فقط) |`,
    `| ذاكرة المشروع | \`${mem}/{decisions,patterns,mistakes}/\` |`,
    "| ذاكرة لكل المشاريع | `~/.samebrain/memory/{decisions,patterns,mistakes}/` |",
    "| خوادم MCP | تُزامَن بين الأدوات تلقائياً: أضف الخادم في أداة واحدة فقط |", "",
    `\`samebrain\` أدناه تعني \`${CMD}\`.`, "",
    "1. **عند البدء:** اعتمد «المهمة النشطة» و«آخر الجلسات» المحقونة في بداية الجلسة. إن لم يُحقن شيء فنفّذ `samebrain context`. قبل عمل يشبه عملاً سابقاً راجع مجلدات الذاكرة.",
    "2. **أثناء العمل:** قرار ثابت أو نمط مجرَّب أو خطأ يجب ألا يتكرر ← ملف قصير `YYYY-MM-DD-<topic>.md` في مجلد الذاكرة المناسب (العامة إن كان يفيد مشاريع أخرى).",
    "3. **قبل إنهاء جلسة فيها عمل فعلي:** `samebrain log --tool <cursor|claude|codex> --title \"…\" --done \"…\" --next \"…\" [--task T-XXX]`، ثم حدّث «آخر موقف» و«التالي» للمهمة النشطة بحيث تكمل أي أداة العمل بلا هذه المحادثة.",
    "4. **ممنوع:** كتابة أسرار في الذاكرة أو السجلات؛ حفظ قواعد أو ذاكرة دائمة في مكان خاص بأداة واحدة؛ إضافة خادم MCP يدوياً في أكثر من أداة.", "",
    `أوامر المستخدم: «ما المعلّق؟» ← النشط ثم المعلّق ثم الوارد من \`WORK_QUEUE.md\`. «سجّل …» ← علّق النشطة وأنشئ \`T-NNN\` التالي من \`${ops}/task-logs/_TEMPLATE.md\` واجعله نشطاً. «علّق» ← حدّث سجل المهمة وكتلتها وانقلها إلى المعلّق وسجّل الجلسة. «استأنف T-XXX» ← اقرأها وعلّق غيرها واجعلها نشطة ونفّذ «التالي». «ابحث في الذاكرة عن …» ← \`samebrain recall <كلمة>\`.`,
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
  return [
    "## samebrain: shared memory for Cursor, Claude Code and Codex", "",
    "All three tools share one memory per project, so work can move between them mid-task.", intro ? intro : "", "",
    "| What | Where |", "|---|---|",
    `| Tasks | \`${ops}/WORK_QUEUE.md\` and \`${ops}/task-logs/T-XXX.md\` |`,
    `| Session log | \`${ops}/SESSION_LOG.md\` (append only) |`,
    `| Project memory | \`${mem}/{decisions,patterns,mistakes}/\` |`,
    "| Cross-project memory | `~/.samebrain/memory/{decisions,patterns,mistakes}/` |",
    "| MCP servers | synced between the tools automatically: add a server in one tool only |", "",
    `Below, \`samebrain\` means \`${CMD}\`.`, "",
    "1. **Start:** use the \"Active task\" and \"Recent sessions\" injected at session start. If nothing was injected, run `samebrain context`. Before work that resembles earlier work, check the memory folders.",
    "2. **While working:** a durable decision, a proven pattern or a mistake that must not repeat → one short file `YYYY-MM-DD-<topic>.md` in the matching memory folder (cross-project if it helps other projects).",
    "3. **Before ending a session with real work:** `samebrain log --tool <cursor|claude|codex> --title \"…\" --done \"…\" --next \"…\" [--task T-XXX]`, then update the active task's latest status and next step so any tool can continue without this conversation.",
    "4. **Never:** write secrets into memory or logs; keep durable rules or memory in a place only one tool reads; add the same MCP server by hand in several tools.", "",
    `User commands: "what's pending?" → active, then paused, then inbox from \`WORK_QUEUE.md\`. "log task …" → pause the active task, create the next \`T-NNN\` from \`${ops}/task-logs/_TEMPLATE.md\` and make it active. "pause" → update the task log and its queue block, move it to paused, log the session. "resume T-XXX" → read it, pause any other active task, make it active and do its next step. "search memory for …" → \`samebrain recall <word>\`.`,
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}
function globalBlock(lang) {
  const intro = lang === "ar"
    ? "`<ops>` و `<memory>` مسارا مخزن المشروع الحالي، ويظهران في بداية كل جلسة وفي `samebrain where`."
    : "`<ops>` and `<memory>` are the current project's store paths, shown at session start and by `samebrain where`.";
  return `${MARK_BEGIN} (managed by samebrain install) -->\n${protocol(lang, "<ops>", "<memory>", intro)}\n${MARK_END}`;
}
function agentsBlock(ws, lang) {
  const ar = lang === "ar";
  const L = [`${MARK_BEGIN} — ${ar ? "قسم مُدار آلياً؛ يُعاد توليده بأمر" : "managed section; regenerated by"} \`samebrain init\` -->`];
  L.push(protocol(lang, "docs/ops", "docs/ai-memory", ar ? "مخزن هذا المشروع داخل المستودع ويُشارَك عبر git." : "This project's store lives in the repo and is shared through git."));
  const rules = listRules(ws), scoped = rules.filter((r) => !r.always), always = rules.filter((r) => r.always);
  if (scoped.length) {
    L.push("", ar ? "### فهرس القواعد المشروطة (`.cursor/rules/`)" : "### Scoped rules index (`.cursor/rules/`)", "",
      ar ? "Cursor يحمّلها آلياً. في Claude Code و Codex: اقرأ الملف عند مطابقة الوصف أو المسار." : "Cursor attaches these itself. In Claude Code and Codex: read the file when its description or glob matches.", "");
    for (const r of scoped) L.push(`- \`${r.file}\` — ${r.description || (ar ? "(بدون وصف)" : "(no description)")}${r.globs ? ` [globs: ${r.globs}]` : ""}`);
  }
  if (always.length) {
    L.push("", ar ? "### قواعد دائمة ما زالت في `.cursor/rules/`" : "### Always-on rules still in `.cursor/rules/`", "",
      ar ? "في Claude Code و Codex: **اقرأها الآن قبل أي عمل**. الأفضل نقل محتواها إلى هذا الملف." : "In Claude Code and Codex: **read them now, before any work**. Better: move their content into this file.", "");
    for (const r of always) L.push(`- \`.cursor/rules/${r.file}\`${r.description ? ` — ${r.description}` : ""}`);
  }
  const skills = listSkills(ws);
  if (skills.length) {
    L.push("", ar ? "### مهارات المشروع" : "### Project skills", "");
    for (const s of skills) L.push(`- \`${s.path}\`${s.description ? ` — ${cut(s.description, 160)}` : ""}`);
  }
  L.push(MARK_END);
  return L.join("\n");
}
function templates(lang) {
  const ar = lang === "ar";
  return {
    memReadme: ar
      ? "# الذاكرة المشتركة\n\nتقرؤها وتكتبها Cursor و Claude Code و Codex. ملف قصير لكل معلومة باسم `YYYY-MM-DD-<topic>.md`.\n\n- `decisions/` قرار ثابت: القرار، السبب، البدائل المستبعدة.\n- `patterns/` حل مجرَّب يتكرر: عنوان واضح وخطوات قابلة للتطبيق.\n- `mistakes/` خطأ حدث: ما حدث، السبب الجذري، القاعدة الوقائية.\n\nممنوع وضع أي سر هنا.\n"
      : "# Shared memory\n\nRead and written by Cursor, Claude Code and Codex. One short file per fact, named `YYYY-MM-DD-<topic>.md`.\n\n- `decisions/` a durable decision: what, why, rejected alternatives.\n- `patterns/` a proven recurring solution: clear title, applicable steps.\n- `mistakes/` something that went wrong: what happened, root cause, preventive rule.\n\nNo secrets here.\n",
    queue: ar
      ? "# قائمة العمل (`WORK_QUEUE`)\n\nمشتركة بين Cursor و Claude Code و Codex. الصيغ في [README.md](README.md).\n\n## نشط الآن (`in_progress`)\n\n*(لا توجد مهمة نشطة — تُسمح مهمة نشطة واحدة فقط)*\n\n## معلّق (`paused`)\n\n*(فارغ)*\n\n## وارد (`inbox`)\n\n*(فارغ)*\n\n## منتهٍ (`done`)\n\n*(فارغ)*\n"
      : "# Work queue (`WORK_QUEUE`)\n\nShared by Cursor, Claude Code and Codex. Formats are in [README.md](README.md).\n\n## Active (`in_progress`)\n\n*(no active task — only one active task is allowed)*\n\n## Paused (`paused`)\n\n*(empty)*\n\n## Inbox (`inbox`)\n\n*(empty)*\n\n## Done (`done`)\n\n*(empty)*\n",
    log: ar
      ? "# سجل الجلسات (`SESSION_LOG`)\n\nإلحاق فقط، الأحدث في الأسفل. مدخل لكل جلسة فيها عمل فعلي، من أي أداة.\nالصيغة: `## YYYY-MM-DD HH:MM | <Cursor|Claude Code|Codex> | <T-XXX أو -> | <عنوان>` ثم `- أُنجز:` / `- التالي:` / `- ملاحظات:`.\n"
      : "# Session log (`SESSION_LOG`)\n\nAppend only, newest at the bottom. One entry per session with real work, from any tool.\nFormat: `## YYYY-MM-DD HH:MM | <Cursor|Claude Code|Codex> | <T-XXX or -> | <title>` then `- Done:` / `- Next:` / `- Notes:`.\n",
    opsReadme: ar
      ? "# المهام والجلسات\n\n- `WORK_QUEUE.md` فهرس المهام. مهمة نشطة واحدة فقط. «التالي» خطوة واحدة قابلة للتنفيذ.\n- `task-logs/T-XXX.md` تفاصيل كل مهمة (من `_TEMPLATE.md`).\n- `SESSION_LOG.md` سجل الجلسات لكل الأدوات (إلحاق فقط).\n\n## كتلة المهمة في `WORK_QUEUE.md`\n\n```markdown\n### T-XXX | <scope> | عنوان المهمة\n**الحالة:** `in_progress` | `paused` | `done`\n**سجل:** [task-logs/T-XXX.md](task-logs/T-XXX.md)\n**آخر موقف (YYYY-MM-DD):**\n- ملخص من سطرين\n**التالي:**\n- خطوة واحدة قابلة للتنفيذ\n```\n"
      : "# Tasks and sessions\n\n- `WORK_QUEUE.md` is the task index. Only one active task. \"Next\" is one concrete, executable step.\n- `task-logs/T-XXX.md` holds each task's detail (from `_TEMPLATE.md`).\n- `SESSION_LOG.md` is the session log for all tools (append only).\n\n## Task block in `WORK_QUEUE.md`\n\n```markdown\n### T-XXX | <scope> | Task title\n**Status:** `in_progress` | `paused` | `done`\n**Log:** [task-logs/T-XXX.md](task-logs/T-XXX.md)\n**Latest (YYYY-MM-DD):**\n- two-line summary\n**Next:**\n- one executable step\n```\n",
    task: ar
      ? "# T-XXX | <scope> | عنوان المهمة\n\n**الحالة:** `in_progress` | `paused` | `done`\n**آخر تحديث:** `YYYY-MM-DD`\n\n## الهدف\n\n## السياق\n\n- ملفات أو روابط ذات صلة (دون أسرار):\n\n## الحالة الحالية\n\n## التالي\n\n- خطوة واحدة واضحة قابلة للتنفيذ من أي أداة\n\n## قرارات وما جُرّب وفشل\n"
      : "# T-XXX | <scope> | Task title\n\n**Status:** `in_progress` | `paused` | `done`\n**Updated:** `YYYY-MM-DD`\n\n## Goal\n\n## Context\n\n- Related files or links (no secrets):\n\n## Current state\n\n## Next\n\n- one clear step any tool can execute without the previous conversation\n\n## Decisions and failed attempts\n",
  };
}
function skillMd() {
  return ["---", "name: samebrain",
    "description: Shared memory, task queue, session log and MCP sync across Cursor, Claude Code and Codex. Use when the user asks what is pending or to log, pause or resume a task, to search past sessions or memory across projects, to see where this project's memory lives, or to list or sync MCP servers between tools.",
    "---", "", "# samebrain", "",
    `Every command below is \`${CMD} <command>\`.`, "",
    "| Command | Purpose |", "|---|---|",
    "| `where` | this project's store paths (tasks, session log, memory) |",
    "| `context` | what was injected at session start |",
    "| `status` | every project: active task and last session |",
    "| `recall [word]` | search memory, session logs and captured replies of every project |",
    "| `log --tool <cursor\\|claude\\|codex> --title \"…\" --done \"…\" --next \"…\" [--task T-XXX]` | append a session entry |",
    "| `mcp list` / `mcp sync [--dry-run]` / `mcp remove <name>` / `mcp exclude <name…>` | MCP servers across the tools |",
    "| `cloud list` / `cloud refresh` / `cloud push [name…]` | claude.ai connectors |",
    "| `init [dir] [--git track\\|ignore\\|exclude]` | move this project's store into the repo to share it through git |",
    "| `doctor` | verify the installation |", ""].join("\n");
}

// ───────────────────────────── context for session start ─────────────────────────────
function rel(p) { return tilde(p); }
function buildContext(tool, cwd, sid, syncLines) {
  const cfg = loadConfig(); const lang = cfg.lang === "ar" ? "ar" : "en"; const T = TXT[lang];
  const ws = projectRoot(cwd);
  const mcp = syncLines && syncLines.length ? `## ${T.mcp}\n${syncLines.map((l) => "- " + l).join("\n")}` : "";
  if (!ws) return mcp;
  const st = storeFor(ws);
  const secs = []; // [priority, text]
  const where = st.mode === "repo" ? `docs/ops · docs/ai-memory (${T.inRepo})` : `${rel(st.ops)} · ${rel(st.mem)}`;
  secs.push([0, `# samebrain | ${path.basename(ws)}\n${T.live} ${TOOL_LABEL[tool] || tool}.\n${T.store}: ${where}`]);
  // Cursor has no global instruction file: give it the protocol here (repo mode already has it in AGENTS.md).
  if (tool === "cursor" && st.mode === "global") secs.push([1, protocol(lang, rel(st.ops), rel(st.mem))]);
  const q = parseQueue(path.join(st.ops, "WORK_QUEUE.md"));
  const waiting = (q.counts.paused || 0) + (q.counts.inbox || 0);
  secs.push([1, `## ${T.active}\n${q.active ? cut(q.active, 1400) : T.none}${waiting ? `\n(${T.waiting}: ${q.counts.paused || 0}/${q.counts.inbox || 0})` : ""}`]);
  const logFile = path.join(st.ops, "SESSION_LOG.md");
  const sess = parseSessions(logFile, 5).reverse();
  if (sess.length) secs.push([2, `## ${T.recent}\n` + sess.map((s) => `- ${s.date} ${s.time} | ${s.tool}${s.task && s.task !== "-" ? " | " + s.task : ""} | ${cut(s.title, 110)}${s.next ? `\n  ${T.next}: ${cut(s.next, 170)}` : ""}`).join("\n")]);
  if (mcp) secs.push([3, mcp]);
  const logM = mtime(logFile);
  const un = liveList().filter((j) => j.project && norm(j.project) === norm(ws) && j.sid !== sid && j.last && Date.parse(j.ts || 0) > Math.max(logM, Date.now() - 7 * 864e5)).slice(0, 3);
  if (un.length) secs.push([4, `## ${T.unlogged}\n` + un.map((j) => `- ${stamp(new Date(j.ts))} ${TOOL_LABEL[j.tool] || j.tool} (${j.turns || 1} ${T.turns}): "${cut(String(j.last).replace(/\s+/g, " ").trim(), 280)}"${j.transcript ? `\n  transcript: ${j.transcript}` : ""}`).join("\n")]);
  const ruleMark = exists(path.join(ws, "AGENTS.md")) && MARK_RE.test(readText(path.join(ws, "AGENTS.md")));
  if (!ruleMark && tool !== "cursor") {
    const rules = listRules(ws), always = rules.filter((r) => r.always), scoped = rules.filter((r) => !r.always);
    if (always.length) secs.push([2, `## ${T.alwaysRules}\n` + always.map((r) => `- .cursor/rules/${r.file}${r.description ? ` — ${r.description}` : ""}`).join("\n")]);
    if (scoped.length) secs.push([5, `## ${T.rules}\n` + scoped.map((r) => `- .cursor/rules/${r.file} — ${r.description || "-"}${r.globs ? ` [${r.globs}]` : ""}`).join("\n")]);
  }
  const mp = memoryIndex(st.mem), mg = memoryIndex(path.join(HUB, "memory"));
  if (mp.length || mg.length) secs.push([5, `## ${T.mem}\n` + [...mp.map((l) => `- ${T.memP}: ${l}`), ...mg.map((l) => `- ${T.memG}: ${l}`)].join("\n")]);
  const others = Object.values(projectsLoad()).filter((p) => norm(p.path) !== norm(ws) && isDir(p.path)).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1)).slice(0, 4);
  if (others.length) {
    secs.push([6, `## ${T.others}\n` + others.map((p) => {
      const o = storeFor(p.path);
      const last = parseSessions(path.join(o.ops, "SESSION_LOG.md"), 1)[0];
      const at = parseQueue(path.join(o.ops, "WORK_QUEUE.md")).activeTitle;
      return `- ${p.name}: ${last ? `${last.date} | ${last.tool} | ${cut(last.title, 80)}` : p.lastSeen}${at ? ` — ${T.active}: ${cut(at, 70)}` : ""}`;
    }).join("\n")]);
  }
  const budget = cfg.context[tool] || 6000;
  let out = "";
  for (const [, text] of secs.sort((a, b) => a[0] - b[0])) { if (out.length + text.length + 2 > budget) continue; out += (out ? "\n\n" : "") + text; }
  return out;
}

// ───────────────────────────── hooks (called by the tools) ─────────────────────────────
function hookInput() {
  const input = readStdin();
  let cwd = input.cwd || (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) || process.cwd();
  if (/^\/[A-Za-z]:[\\/]/.test(cwd)) cwd = cwd.slice(1);
  return { input, cwd, sid: input.session_id || input.conversation_id || "" };
}
function hookSessionStart(toolArg) {
  const { input, cwd, sid } = hookInput();
  // Cursor can also run Claude Code's hooks ("third-party hooks"): let Cursor's own hook do the work once.
  if (input.cursor_version && toolArg !== "cursor") { process.stdout.write("{}"); return; }
  const tool = ["claude", "codex", "cursor"].includes(toolArg) ? toolArg : "claude";
  const source = input.source || "startup";
  const cfg = loadConfig(); const lang = cfg.lang === "ar" ? "ar" : "en";
  let lines = [];
  const safe = (fn) => { try { return fn(); } catch (e) { lines.push(`! ${e.message}`); return null; } };
  if (source !== "compact") {
    if (cfg.mcp.sync && exists(path.join(HUB, "state", "mcp-state.json"))) { const res = safe(() => mcpSync(cwd, {})); if (res) lines = lines.concat(formatSync(res, lang, true)); }
    safe(() => cloudMaybeRefreshInBackground(cfg));
    safe(() => linkSkills());
    const ws = safe(() => projectRoot(cwd));
    if (ws) {
      const st = storeFor(ws);
      safe(() => ensureStore(ws, st, lang));
      if (cfg.rulesIndex && st.mode === "repo") safe(() => { const a = path.join(ws, "AGENTS.md"); if (exists(a) && MARK_RE.test(readText(a))) upsertBlock(a, agentsBlock(ws, lang)); });
      projectTouch(ws, tool);
    }
    safe(() => liveUpdate(sid, { tool, project: ws || "", source, transcript: input.transcript_path || "", ts: new Date().toISOString(), turns: 0 }));
  }
  const text = safe(() => buildContext(tool, cwd, sid, lines)) || "";
  if (tool === "cursor") process.stdout.write(JSON.stringify(text ? { additional_context: text } : {}));
  else if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }));
}
/** End of a turn: Claude Code / Codex `Stop` (last_assistant_message), Cursor `afterAgentResponse` (text). */
function hookCapture(toolArg) {
  const { input, cwd, sid } = hookInput();
  const reply = () => { if (toolArg === "codex") process.stdout.write("{}"); };
  if (input.cursor_version && toolArg !== "cursor") return reply();
  const text = typeof input.last_assistant_message === "string" ? input.last_assistant_message : typeof input.text === "string" ? input.text : "";
  if (sid && text.trim()) {
    const prev = loadJson(liveFile(sid)).data || {};
    liveUpdate(sid, { tool: toolArg, project: prev.project || projectRoot(cwd) || "", ts: new Date().toISOString(), turns: (prev.turns || 0) + 1, last: cut(text.trim(), 1500), transcript: prev.transcript || input.transcript_path || "" });
  }
  reply();
}

// ───────────────────────────── install / uninstall ─────────────────────────────
const isOurs = (c) => typeof c === "string" && (/cursor-bridge\.js/.test(c) || /(samebrain|hub)\.js["']?\s+hook\s/.test(c));
const HOOKS = {
  claude: { file: () => path.join(CLAUDE_DIR, "settings.json"), events: { SessionStart: "session-start", Stop: "capture" } },
  codex: { file: () => path.join(CODEX_DIR, "hooks.json"), events: { SessionStart: "session-start", Stop: "capture" } },
  cursor: { file: () => path.join(CURSOR_DIR, "hooks.json"), events: { sessionStart: "session-start", afterAgentResponse: "capture" } },
};
function hookCommand(tool, event, nodeOpt) {
  const node = nodeOpt || (IS_WIN ? "node" : process.execPath);
  const n = /^[A-Za-z0-9_.-]+$/.test(node) ? node : `"${node.replace(/\\/g, "/")}"`;
  return `${n} "${HUB_JS.replace(/\\/g, "/")}" hook ${event} --tool ${tool}`;
}
function setHooks(tool, nodeOpt, remove) {
  const spec = HOOKS[tool], file = spec.file();
  if (remove && !exists(file)) return false;
  return patchJson(file, (doc) => {
    if (tool === "cursor") doc.version = doc.version || 1;
    doc.hooks = doc.hooks && typeof doc.hooks === "object" ? doc.hooks : {};
    for (const ev of Object.keys(doc.hooks)) {
      if (!Array.isArray(doc.hooks[ev])) continue;
      const kept = [];
      for (const g of doc.hooks[ev]) {
        if (tool === "cursor") { if (!isOurs(g && g.command)) kept.push(g); continue; }
        if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
        const hs = g.hooks.filter((h) => !isOurs(h && h.command));
        if (hs.length) kept.push({ ...g, hooks: hs });
      }
      if (kept.length) doc.hooks[ev] = kept; else delete doc.hooks[ev];
    }
    if (!remove) {
      for (const [ev, what] of Object.entries(spec.events)) {
        const cmd = hookCommand(tool, what, nodeOpt);
        const list = Array.isArray(doc.hooks[ev]) ? doc.hooks[ev] : [];
        if (tool === "cursor") list.push({ command: cmd, timeout: what === "capture" ? 10 : 30 });
        else list.push({ ...(tool === "codex" && ev === "SessionStart" ? { matcher: "startup|resume|clear|compact" } : {}), hooks: [{ type: "command", command: cmd, timeout: what === "capture" ? 10 : 30 }] });
        doc.hooks[ev] = list;
      }
    }
    if (!Object.keys(doc.hooks).length) delete doc.hooks;
  });
}
/** Let agents write to the store: Claude Code permissions.additionalDirectories. */
function claudeAccess(remove) {
  const file = path.join(CLAUDE_DIR, "settings.json");
  if (remove && !exists(file)) return false;
  return patchJson(file, (doc) => {
    const p = doc.permissions && typeof doc.permissions === "object" ? doc.permissions : {};
    const cur = Array.isArray(p.additionalDirectories) ? p.additionalDirectories : [];
    const next = cur.filter((d) => norm(d) !== norm(HUB));
    if (!remove) next.push(HUB);
    if (next.length) p.additionalDirectories = next; else delete p.additionalDirectories;
    if (Object.keys(p).length) doc.permissions = p; else delete doc.permissions;
  });
}
/** Codex sandbox: add/remove the store in [sandbox_workspace_write].writable_roots (never when permission profiles are used). */
function codexAccess(remove) {
  const file = path.join(CODEX_DIR, "config.toml");
  const text = exists(file) ? readText(file) : "";
  if (remove && !text) return { changed: false };
  const { data, heads } = parseToml(text);
  if (/^\s*default_permissions\s*=/m.test(text) || isTbl(data.permissions)) return { skipped: "permission profiles in use" };
  const sww = isTbl(data.sandbox_workspace_write) ? data.sandbox_workspace_write : null;
  const cur = sww && Array.isArray(sww.writable_roots) ? sww.writable_roots : [];
  const has = cur.some((x) => typeof x === "string" && norm(x) === norm(HUB));
  if (remove ? !has : has) return { changed: false };
  const next = remove ? cur.filter((x) => !(typeof x === "string" && norm(x) === norm(HUB))) : [...cur, HUB];
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const h = heads.find((x) => !x.array && x.path.length === 1 && x.path[0] === "sandbox_workspace_write");
  const line = `writable_roots = ${tVal(next)}`;
  let out;
  if (!h) {
    if (sww) return { skipped: "sandbox_workspace_write is set with dotted keys; edit it by hand" };
    out = (text.replace(/\r\n/g, "\n").replace(/\s*$/, "") + (text.trim() ? "\n\n" : "") + `[sandbox_workspace_write]\n${line}\n`);
  } else {
    const end = heads.filter((x) => x.line > h.line).map((x) => x.line).sort((a, b) => a - b)[0] || lines.length;
    let i = h.line + 1; while (i < end && !/^\s*writable_roots\s*=/.test(lines[i])) i++;
    if (i < end) {
      let j = i; for (; j < end; j++) { try { parseToml(lines.slice(i, j + 1).join("\n")); break; } catch { /* keep extending */ } }
      lines.splice(i, j - i + 1, line);
    } else lines.splice(h.line + 1, 0, line);
    out = lines.join("\n");
  }
  const after = parseToml(out).data;
  const got = (after.sandbox_workspace_write || {}).writable_roots || [];
  if (stable(got) !== stable(next)) throw new Error("could not update writable_roots safely");
  const strip = (d) => { const c = { ...d }; delete c.sandbox_workspace_write; return stable(c); };
  if (strip(after) !== strip(data)) throw new Error("writable_roots edit would change other settings");
  writeFile(file, out.replace(/\n/g, eol), { bak: true, mode: 0o600 });
  return { changed: true };
}
function migrateLegacy(out) {
  if (!isDir(LEGACY_HUB) || exists(path.join(HUB, "config.json"))) return;
  fs.mkdirSync(HUB, { recursive: true });
  for (const f of ["config.json", "projects.json"]) if (exists(path.join(LEGACY_HUB, f))) fs.copyFileSync(path.join(LEGACY_HUB, f), path.join(HUB, f));
  for (const d of ["memory", "state"]) if (isDir(path.join(LEGACY_HUB, d))) fs.cpSync(path.join(LEGACY_HUB, d), path.join(HUB, d), { recursive: true, force: false, errorOnExist: false });
  try { fs.rmSync(path.join(HUB, "state", "sync.lock"), { recursive: true, force: true }); fs.rmSync(path.join(HUB, "state", "cloud.lock"), { recursive: true, force: true }); } catch { /* ignore */ }
  out.push(`✓ migrated settings, memory and MCP state from ${tilde(LEGACY_HUB)} (left in place: delete it when you are happy)`);
}
function unlinkSkillsInto(rootDir) {
  const gone = [];
  for (const root of [path.join(HOME, ".agents", "skills"), path.join(CLAUDE_DIR, "skills")]) {
    if (!isDir(root)) continue;
    for (const d of fs.readdirSync(root)) {
      const p = path.join(root, d);
      try { if (fs.lstatSync(p).isSymbolicLink() && norm(fs.realpathSync(p)).startsWith(norm(rootDir) + "/")) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } gone.push(tilde(p)); } } catch { /* ignore */ }
    }
  }
  return gone;
}
function cmdInstall(flags) {
  const out = [];
  migrateLegacy(out);
  for (const d of ["bin", "state", "live", "projects", "backups", "memory/decisions", "memory/patterns", "memory/mistakes", "skill/samebrain"]) fs.mkdirSync(path.join(HUB, d), { recursive: true });
  if (norm(__filename) !== norm(HUB_JS)) { fs.copyFileSync(__filename, HUB_JS); out.push(`+ ${tilde(HUB_JS)}`); }
  const cfgFile = path.join(HUB, "config.json");
  const cur = loadJson(cfgFile).data || {};
  if (flags.lang) cur.lang = flags.lang === "ar" ? "ar" : "en";
  if (flags.tools) { const want = String(flags.tools).split(","); cur.tools = { cursor: want.includes("cursor"), claude: want.includes("claude"), codex: want.includes("codex") }; }
  if (flags["no-mcp"]) cur.mcp = { ...(cur.mcp || {}), sync: false };
  if (flags["no-cloud"]) cur.cloud = { ...(cur.cloud || {}), import: false };
  if (flags["no-skills"]) cur.skills = { link: false };
  writeFile(cfgFile, JSON.stringify(cur, null, 2) + "\n");
  const cfg = loadConfig(); const lang = cfg.lang === "ar" ? "ar" : "en";
  ensureFile(path.join(HUB, "memory", "README.md"), templates(lang).memReadme);
  writeFile(path.join(HUB, "skill", "samebrain", "SKILL.md"), skillMd());
  const on = (t) => cfg.tools[t] !== false && detected[t]();
  for (const t of ["cursor", "claude", "codex"]) if (!on(t)) out.push(`- ${TOOL_LABEL[t]}: ${cfg.tools[t] === false ? "disabled" : "not found"} — skipped`);
  const step = (label, fn) => { try { const r = fn(); if (r && r.skipped) out.push(`! ${label}: ${r.skipped}`); else out.push(`✓ ${label}`); } catch (e) { out.push(`✗ ${label}: ${e.message}`); } };
  if (!flags["no-hooks"]) {
    if (on("claude")) step(`hooks: ${tilde(HOOKS.claude.file())} (SessionStart, Stop)`, () => setHooks("claude", flags.node));
    if (on("codex")) {
      step(`hooks: ${tilde(HOOKS.codex.file())} (SessionStart, Stop) — Codex skips new hooks until you trust them: run /hooks once`, () => setHooks("codex", flags.node));
      const ct = path.join(CODEX_DIR, "config.toml");
      if (exists(ct) && /^\s*\[\[?hooks[.\]]/m.test(readText(ct))) out.push("! Codex config.toml also defines [hooks]; Codex warns when both forms exist in one layer.");
    }
    if (on("cursor")) step(`hooks: ${tilde(HOOKS.cursor.file())} (sessionStart, afterAgentResponse)`, () => setHooks("cursor", flags.node));
  }
  if (on("claude")) step("Claude Code may write to ~/.samebrain (permissions.additionalDirectories)", () => claudeAccess(false));
  if (on("codex")) step("Codex may write to ~/.samebrain (sandbox_workspace_write.writable_roots)", () => codexAccess(false));
  if (on("claude") && upsertBlock(path.join(CLAUDE_DIR, "CLAUDE.md"), globalBlock(lang))) out.push(`✓ ${tilde(path.join(CLAUDE_DIR, "CLAUDE.md"))}`);
  if (on("codex") && upsertBlock(path.join(CODEX_DIR, "AGENTS.md"), globalBlock(lang))) out.push(`✓ ${tilde(path.join(CODEX_DIR, "AGENTS.md"))}`);
  for (const g of unlinkSkillsInto(LEGACY_HUB)) out.push(`− old skill link ${g}`);
  const linked = linkSkills();
  if (linked.length) out.push(`✓ linked ${linked.length} skill(s) between the tools`);
  const legacy = path.join(CLAUDE_DIR, "hooks", "cursor-bridge.js");
  if (exists(legacy)) out.push(`! legacy bridge found (${tilde(legacy)}): its hooks were removed; the file was left in place.`);
  if (cfg.cloud.import && on("claude")) {
    const r = cloudRefresh(false);
    out.push(r.error ? `! claude.ai connectors: ${r.error}` : r.busy ? "! claude.ai connectors: refresh already running" : `✓ claude.ai connectors: ${r.connectors.length} found (${r.connectors.filter((x) => x.hosted).length} bound to claude.ai, stay in Claude only)`);
  }
  if (on("cursor")) out.push("", "Cursor has no global instruction file. samebrain injects its protocol at session start; for reliability also add this line under Cursor Settings → Rules → User Rules:", `  Follow the samebrain protocol. If no samebrain context was injected at session start, run: ${CMD} context`);
  out.push("", "MCP plan (dry run) — review it, then apply with: samebrain mcp sync");
  const plan = formatSync(mcpSync(process.cwd(), { dry: true }), lang, false);
  out.push(...(plan.length ? plan.map((l) => "  " + l) : ["  (nothing to sync)"]));
  console.log(out.join("\n"));
}
function cmdUninstall() {
  const out = [];
  const tryDo = (label, fn) => { try { const r = fn(); if (r && (r === true || r.changed)) out.push(`✓ ${label}`); } catch (e) { out.push(`! ${label}: ${e.message}`); } };
  for (const t of ["claude", "codex", "cursor"]) tryDo(`${TOOL_LABEL[t]} hooks removed`, () => setHooks(t, null, true));
  tryDo("Claude Code write access removed", () => claudeAccess(true));
  tryDo("Codex writable root removed", () => codexAccess(true));
  tryDo("~/.claude/CLAUDE.md section removed", () => removeBlock(path.join(CLAUDE_DIR, "CLAUDE.md")));
  tryDo("~/.codex/AGENTS.md section removed", () => removeBlock(path.join(CODEX_DIR, "AGENTS.md")));
  for (const g of unlinkSkillsInto(HUB)) out.push(`✓ unlinked ${g}`);
  out.push(`Data kept in ${tilde(HUB)} and in any repo you initialised. MCP servers already copied stay in each tool.`);
  console.log(out.join("\n"));
}

// ───────────────────────────── project commands ─────────────────────────────
function requireProject(cwd) {
  const ws = projectRoot(cwd);
  if (!ws) throw new Error("not inside a project (open a project folder; your home folder is not a project)");
  return ws;
}
function cmdWhere(flags) {
  const ws = requireProject(flags.cwd || process.cwd());
  const st = storeFor(ws);
  ensureStore(ws, st, loadConfig().lang);
  console.log(`project:  ${ws}\nmode:     ${st.mode === "repo" ? "in the repo (shared through git)" : "global (~/.samebrain, this machine only)"}\ntasks:    ${path.join(st.ops, "WORK_QUEUE.md")}\nsessions: ${path.join(st.ops, "SESSION_LOG.md")}\nmemory:   ${st.mem}\nglobal memory: ${path.join(HUB, "memory")}`);
}
function cmdInit(dirArg, flags) {
  const cfg = loadConfig(); const lang = cfg.lang === "ar" ? "ar" : "en";
  const ws = path.resolve(dirArg || process.cwd());
  if (!isDir(ws)) throw new Error(`not a directory: ${ws}`);
  if (norm(ws) === norm(HOME)) throw new Error("refusing to initialise the home directory as a project");
  const out = [];
  const g = storeFor(ws); // global store before init (repo mode is detected by docs/ops/WORK_QUEUE.md)
  const T = templates(lang);
  const target = { ops: path.join(ws, "docs", "ops"), mem: path.join(ws, "docs", "ai-memory") };
  const copyTree = (from, to) => {
    if (!isDir(from)) return;
    for (const f of fs.readdirSync(from)) {
      const a = path.join(from, f), b = path.join(to, f);
      if (isDir(a)) copyTree(a, b); else if (!exists(b)) { fs.mkdirSync(to, { recursive: true }); fs.copyFileSync(a, b); out.push(`+ ${path.relative(ws, b).replace(/\\/g, "/")} (from the global store)`); }
    }
  };
  if (g.mode === "global") { copyTree(g.ops, target.ops); copyTree(g.mem, target.mem); }
  const made = [];
  ensureFile(path.join(target.ops, "WORK_QUEUE.md"), T.queue, made);
  ensureFile(path.join(target.ops, "SESSION_LOG.md"), T.log, made);
  ensureFile(path.join(target.ops, "README.md"), T.opsReadme, made);
  ensureFile(path.join(target.ops, "task-logs", "_TEMPLATE.md"), T.task, made);
  ensureFile(path.join(target.mem, "README.md"), T.memReadme, made);
  for (const d of ["decisions", "patterns", "mistakes"]) ensureFile(path.join(target.mem, d, ".gitkeep"), "", made);
  for (const f of made) out.push(`+ ${path.relative(ws, f).replace(/\\/g, "/")}`);
  if (upsertBlock(path.join(ws, "AGENTS.md"), agentsBlock(ws, lang))) out.push("✓ AGENTS.md (managed section)");
  const cm = path.join(ws, "CLAUDE.md");
  if (!exists(cm)) { writeFile(cm, "@AGENTS.md\n"); out.push("+ CLAUDE.md (@AGENTS.md)"); }
  else if (!/^\s*@AGENTS\.md\s*$/m.test(readText(cm))) { writeFile(cm, "@AGENTS.md\n\n" + readText(cm), { bak: true }); out.push("✓ CLAUDE.md: added @AGENTS.md (existing content kept below — move durable rules into AGENTS.md)"); }
  if (flags.git === "ignore" || flags.git === "exclude") {
    const f = flags.git === "ignore" ? path.join(ws, ".gitignore") : path.join(ws, ".git", "info", "exclude");
    if (flags.git === "exclude" && !isDir(path.dirname(f))) out.push("! --git exclude: not a git repository");
    else {
      const curText = exists(f) ? readText(f) : ""; const have = curText.split(/\r?\n/);
      const add = ["docs/ai-memory/", "docs/ops/"].filter((l) => !have.includes(l));
      if (add.length) { fs.writeFileSync(f, (curText.trim() ? curText.replace(/\s*$/, "\n") : "") + add.join("\n") + "\n"); out.push(`✓ ${path.relative(ws, f).replace(/\\/g, "/")}: ${add.join(" ")}`); }
    }
  }
  projectTouch(ws, "");
  const always = listRules(ws).filter((r) => r.always);
  if (always.length) out.push(`! ${always.length} always-on rule(s) in .cursor/rules (${always.map((r) => r.file).join(", ")}): Claude Code and Codex only see them through the index. Move their content into AGENTS.md.`);
  console.log(out.length ? out.join("\n") : "already up to date");
}
function cmdLog(flags, pos) {
  const ws = requireProject(flags.cwd || process.cwd());
  const cfg = loadConfig(); const ar = cfg.lang === "ar";
  const title = flags.title || pos.join(" ");
  if (!title) throw new Error('usage: samebrain log --tool <cursor|claude|codex> --title "…" [--done "…"] [--next "…"] [--notes "…"] [--task T-XXX]');
  const st = storeFor(ws); ensureStore(ws, st, cfg.lang);
  const file = path.join(st.ops, "SESSION_LOG.md");
  ensureFile(file, templates(cfg.lang).log);
  const one = (s) => String(s).replace(/\s*\r?\n\s*/g, " ").trim();
  let e = `\n## ${stamp()} | ${TOOL_LABEL[flags.tool] || flags.tool || "?"} | ${flags.task || "-"} | ${one(title)}\n`;
  if (flags.done) e += `- ${ar ? "أُنجز" : "Done"}: ${one(flags.done)}\n`;
  if (flags.next) e += `- ${ar ? "التالي" : "Next"}: ${one(flags.next)}\n`;
  if (flags.notes) e += `- ${ar ? "ملاحظات" : "Notes"}: ${one(flags.notes)}\n`;
  const old = readText(file);
  fs.appendFileSync(file, (old.endsWith("\n") ? "" : "\n") + e);
  projectTouch(ws, flags.tool || "");
  console.log(`✓ ${file}`);
}
function cmdStatus() {
  const ps = Object.values(projectsLoad()).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));
  if (!ps.length) return console.log("no projects yet — open a project in Cursor, Claude Code or Codex");
  for (const p of ps) {
    if (!isDir(p.path)) { console.log(`✗ ${p.name}  (${p.path} missing)`); continue; }
    const st = storeFor(p.path);
    const q = parseQueue(path.join(st.ops, "WORK_QUEUE.md"));
    const last = parseSessions(path.join(st.ops, "SESSION_LOG.md"), 1)[0];
    console.log(`● ${p.name}  ${tilde(p.path)}  [${st.mode}]`);
    console.log(`    active: ${q.activeTitle || "-"}   paused: ${q.counts.paused || 0}   inbox: ${q.counts.inbox || 0}`);
    console.log(`    last:   ${last ? `${last.date} ${last.time} | ${last.tool} | ${last.title}${last.next ? `  → ${last.next}` : ""}` : "-"}`);
  }
}
function cmdRecall(pos) {
  const q = pos.join(" ").toLowerCase();
  const ps = Object.values(projectsLoad()).filter((p) => isDir(p.path));
  if (!q) {
    const all = [];
    for (const p of ps) for (const s of parseSessions(path.join(storeFor(p.path).ops, "SESSION_LOG.md"), 10)) all.push({ ...s, project: p.name });
    all.sort((a, b) => (`${a.date} ${a.time}` < `${b.date} ${b.time}` ? 1 : -1));
    for (const s of all.slice(0, 15)) console.log(`${s.date} ${s.time} | ${s.project} | ${s.tool} | ${s.title}${s.next ? `\n    → ${s.next}` : ""}`);
    if (!all.length) console.log("no session entries yet");
    return;
  }
  const files = [];
  const walk = (dir, depth) => { if (!isDir(dir) || depth > 4) return; for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (isDir(p)) walk(p, depth + 1); else if (f.endsWith(".md")) files.push(p); } };
  walk(path.join(HUB, "memory"), 0);
  for (const p of ps) { const st = storeFor(p.path); walk(st.mem, 0); walk(st.ops, 0); }
  let hits = 0;
  for (const f of files) {
    const lines = readText(f).split(/\r?\n/);
    for (let i = 0; i < lines.length && hits < 40; i++) if (lines[i].toLowerCase().includes(q)) { console.log(`${tilde(f)}:${i + 1}: ${cut(lines[i].trim(), 220)}`); hits++; }
  }
  for (const j of liveList()) {
    if (hits >= 50) break;
    const t = String(j.last || ""); const i = t.toLowerCase().indexOf(q);
    if (i >= 0) { console.log(`[captured reply] ${stamp(new Date(j.ts))} ${TOOL_LABEL[j.tool] || j.tool} ${j.project ? path.basename(j.project) : ""}: …${cut(t.slice(Math.max(0, i - 80)).replace(/\s+/g, " "), 220)}`); hits++; }
  }
  if (!hits) console.log("no matches");
}
function cmdDoctor(flags) {
  const cfg = loadConfig(); let bad = 0;
  const ok = (m) => console.log(`✓ ${m}`), warn = (m) => console.log(`! ${m}`), fail = (m) => { bad++; console.log(`✗ ${m}`); };
  (parseInt(process.versions.node, 10) >= 18 ? ok : fail)(`node ${process.version} (${process.execPath})`);
  (exists(HUB_JS) ? ok : fail)(`samebrain ${VERSION} at ${tilde(HUB_JS)}${exists(HUB_JS) ? "" : " missing — run: samebrain install"}`);
  for (const t of ["cursor", "claude", "codex"]) {
    if (cfg.tools[t] === false) { warn(`${TOOL_LABEL[t]}: disabled in config`); continue; }
    if (!detected[t]()) { warn(`${TOOL_LABEL[t]}: not found on this machine`); continue; }
    const j = loadJson(HOOKS[t].file());
    if (j.status === "error") { fail(`${tilde(HOOKS[t].file())}: ${j.error}`); continue; }
    const hooks = (j.data || {}).hooks || {};
    for (const [ev, what] of Object.entries(HOOKS[t].events)) {
      const list = t === "cursor" ? hooks[ev] || [] : (hooks[ev] || []).flatMap((g) => (g && g.hooks) || []);
      const mine = list.find((h) => h && new RegExp(`samebrain\\.js["']?\\s+hook\\s+${what}\\b`).test(h.command || ""));
      if (!mine) { fail(`${TOOL_LABEL[t]}: ${ev} hook missing — run: samebrain install`); continue; }
      const m = /^"([^"]+)"/.exec(mine.command);
      if (m && !exists(m[1])) fail(`${TOOL_LABEL[t]}: ${ev} hook points to a node binary that no longer exists (${m[1]}) — run: samebrain install`);
      else ok(`${TOOL_LABEL[t]}: ${ev} hook`);
    }
    if (list2legacy(hooks)) fail(`${TOOL_LABEL[t]}: old ai-hub/cursor-bridge hooks still present — run: samebrain install`);
  }
  if (cfg.tools.codex !== false && detected.codex()) {
    warn("Codex: new or changed hooks are skipped until trusted — open Codex and run /hooks once");
    try {
      const t = parseToml(exists(path.join(CODEX_DIR, "config.toml")) ? readText(path.join(CODEX_DIR, "config.toml")) : "").data;
      const roots = ((t.sandbox_workspace_write || {}).writable_roots || []).filter((x) => typeof x === "string");
      if (roots.some((x) => norm(x) === norm(HUB))) ok("Codex can write to ~/.samebrain");
      else warn("Codex cannot write to ~/.samebrain in its sandbox (logging and memory writes will ask for approval)");
      if (t.features && t.features.apps === false) warn("Codex: [features] apps = false — ChatGPT apps/connectors are off in Codex");
    } catch (e) { fail(`Codex config.toml: ${e.message}`); }
  }
  if (cfg.cloud.import) {
    const c = cloudCache();
    if (!c) warn("claude.ai connectors: not fetched yet — run: samebrain cloud refresh");
    else (c.lastError ? warn : ok)(`claude.ai connectors: ${c.connectors.length} known, checked ${Math.round((Date.now() - Date.parse(c.checked || c.fetched)) / 3600000)}h ago${c.lastError ? ` — ${c.lastError}` : ""}`);
  }
  for (const e of endpointsFor(null, cfg)) { if (e.id === "cloud") continue; const r = e.read(); if (r.status !== "ok") fail(`MCP ${tilde(e.file)}: ${r.error}`); else ok(`MCP ${tilde(e.file)}: ${Object.keys(r.servers).length} server(s)`); }
  if (cfg.mcp.sync) {
    if (!exists(path.join(HUB, "state", "mcp-state.json"))) warn("MCP auto-sync waits for the first manual run: samebrain mcp sync");
    else { const res = mcpSync(flags.cwd || process.cwd(), { dry: true }); const n = res.reports.reduce((x, r) => x + r.changes.length, 0); (n ? warn : ok)(n ? `MCP: ${n} change(s) pending — run: samebrain mcp sync` : "MCP: all tools in sync"); }
  } else warn("MCP sync disabled in config");
  const ws = projectRoot(flags.cwd || process.cwd());
  if (!ws) warn("current folder is not a project (that is fine: open a project folder to see its store)");
  else {
    const st = storeFor(ws);
    ok(`project ${tilde(ws)} — store: ${st.mode === "repo" ? "in the repo" : tilde(st.base)}`);
    if (st.mode === "repo") {
      const a = path.join(ws, "AGENTS.md"), c = path.join(ws, "CLAUDE.md");
      (exists(a) && MARK_RE.test(readText(a)) ? ok : fail)("AGENTS.md has the managed section");
      (exists(c) && /^\s*@AGENTS\.md\s*$/m.test(readText(c)) ? ok : fail)("CLAUDE.md imports @AGENTS.md");
      if (exists(a) && Buffer.byteLength(readText(a)) > 28000) warn("AGENTS.md is near Codex's 32 KiB project_doc_max_bytes limit");
    }
    ok(`session context: ${buildContext("codex", ws, "", []).length} chars (budgets: codex ${cfg.context.codex}, claude ${cfg.context.claude}, cursor ${cfg.context.cursor})`);
  }
  console.log(bad ? `\n${bad} problem(s) found` : "\nall good");
  process.exitCode = bad ? 1 : 0;
}
function list2legacy(hooks) {
  for (const v of Object.values(hooks || {})) for (const g of Array.isArray(v) ? v : []) for (const h of g && Array.isArray(g.hooks) ? g.hooks : [g]) if (h && typeof h.command === "string" && (/cursor-bridge\.js/.test(h.command) || /hub\.js["']?\s+hook\s/.test(h.command)) && !/samebrain\.js/.test(h.command)) return true;
  return false;
}

// ───────────────────────────── CLI ─────────────────────────────
function parseArgs(argv) {
  const flags = {}, pos = [];
  const bool = new Set(["dry-run", "force", "no-sync", "remove", "project", "no-hooks", "no-mcp", "no-cloud", "no-skills", "help", "version"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); if (bool.has(k)) flags[k] = true; else flags[k] = argv[++i]; } else pos.push(a);
  }
  return { flags, pos };
}
const USAGE = `samebrain ${VERSION} — one memory for Cursor, Claude Code and Codex
  samebrain install [--lang en|ar] [--tools cursor,claude,codex] [--node <path>] [--no-hooks] [--no-mcp] [--no-cloud] [--no-skills]
  samebrain doctor | status | where | context [--tool codex] [--cwd DIR] | recall [word]
  samebrain log --tool <cursor|claude|codex> --title "…" [--done "…"] [--next "…"] [--notes "…"] [--task T-XXX]
  samebrain mcp sync [--dry-run] [--force] | mcp list | mcp remove <name> [--project] | mcp exclude <name…> [--remove]
  samebrain cloud refresh [--force] | cloud list | cloud push [--dry-run] [name…]
  samebrain init [dir] [--git track|ignore|exclude]     keep this project's store in the repo (shared through git)
  samebrain uninstall
  samebrain hook session-start|capture --tool <cursor|claude|codex>     (called by the tools)`;
function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "hook") {
    // a hook must never break a session
    try { const { flags } = parseArgs(rest.slice(1)); if (rest[0] === "session-start") hookSessionStart(flags.tool); else if (rest[0] === "capture") hookCapture(flags.tool); } catch { if (rest.includes("codex")) try { process.stdout.write("{}"); } catch { /* ignore */ } }
    return;
  }
  const { flags, pos } = parseArgs(rest);
  try {
    if (cmd === "install") cmdInstall(flags);
    else if (cmd === "uninstall") cmdUninstall();
    else if (cmd === "init") cmdInit(pos[0], flags);
    else if (cmd === "doctor") cmdDoctor(flags);
    else if (cmd === "status") cmdStatus();
    else if (cmd === "where") cmdWhere(flags);
    else if (cmd === "recall") cmdRecall(pos);
    else if (cmd === "log") cmdLog(flags, pos);
    else if (cmd === "context") console.log(buildContext(flags.tool || "claude", flags.cwd || process.cwd(), "", []) || "(no project here)");
    else if (cmd === "mcp") cmdMcp(pos[0], flags, pos.slice(1));
    else if (cmd === "cloud") cmdCloud(pos[0], flags, pos.slice(1));
    else if (cmd === "--version" || cmd === "version" || cmd === "-v") console.log(VERSION);
    else console.log(USAGE);
  } catch (e) { console.error(`error: ${e.message}`); process.exitCode = 1; }
}
if (require.main === module) main();
module.exports = { parseToml, tomlEditServers, tTable, ADAPTERS, syncScope, hash, stable, parseSessions, parseQueue, parseClaudeList, projectRoot, storeFor, protocol, VERSION };
