"use strict";
const {spawn, spawnSync} = require("node:child_process");
const path = require("node:path");

const WIN = process.platform === "win32";
const MAX_OUTPUT = 32*1024*1024;

// A new CLI has no desktop broker. Do not inherit the desktop's IPC endpoints,
// thread identity or registered runtime. Security and network restrictions stay.
function childEnv(env = process.env) {
  const copy = {...env};
  for (const key of Object.keys(copy))
    if (/^(CODEX_(APP_.*|WINDOWS_REGISTERED_CORE|WINDOWS_SANDBOX_PACKAGE_FAMILY|THREAD_ID|SESSION_ID|TOOL_CALL_ID|MCP_PARENT_.*|INTERNAL_ORIGINATOR_OVERRIDE)|CLAUDE_CODE_SESSION_ID)$/i.test(key))
      delete copy[key];
  copy.SAMEBRAIN_WORKER = "1";
  return copy;
}
// Claude Desktop also exports the native service URL. An exact match
// changes no destination. Credentials and subscription checks remain separate.
function nativeClaudeUrl(key, value) {
  return key.toUpperCase() === "ANTHROPIC_BASE_URL" &&
    (value === "https://api.anthropic.com" || value === "https://api.anthropic.com/");
}
function guard(env = process.env) {
  for (const k of Object.keys(env)) {
    if (nativeClaudeUrl(k, env[k])) continue;
    if (/^(CLAUDE_BIN$|SAMEBRAIN_OPEN$|ANTHROPIC_|CLAUDE_CODE_(USE_|OAUTH|API_|PROXY)|OPENAI_(API|BASE|CUSTOM)|CODEX_(API|BASE)|AZURE_OPENAI)/i.test(k) && env[k])
      throw new Error("Provider or executable override detected. No automatic execution.");
  }
}
// Only retain project-relative file references, never commands, queries,
// attempted edits, or absolute paths from a worker's permission report.
function denialPath(value, root) {
  if (typeof value !== "string" || !value) return "[unknown]";
  if (/^(?:[a-z]+:\/\/|~|[\\/]{2})/i.test(value)) return "[external]";
  const paths = /^[a-z]:[\\/]/i.test(root) ? path.win32 : path.posix;
  if (paths === path.posix && /^(?:[a-z]:|\\)/i.test(value)) return "[external]";
  const rel = paths.relative(root, paths.resolve(root,value.replace(/\\/g,"/"))).replace(/\\/g,"/") || ".";
  if (/^\.\.(?:\/|$)/.test(rel) || paths.isAbsolute(rel)) return "[external]";
  if (rel.length > 240 || /[^\p{L}\p{M}\p{N} ._()/+-]/u.test(rel) ||
      /(?:^|\/)\.(?:env|ssh|aws|npmrc|netrc|gnupg)|secret|credential|password|token|private[_-]?key|api[_-]?key|\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(rel) ||
      /[a-z0-9_-]{32,}|(?:sk-|sk_|rk-|pk-|glpat-|gh[pousr]_|AKIA|eyJ|xox[a-z]-)[a-z0-9_-]{8,}/i.test(rel))
    return "[redacted]";
  return rel;
}
/** The denied tools of a Claude response as a count and up to 20 safe entries, or undefined without any. */
function claudeDenials(response, root = process.cwd()) {
  const list = response?.permission_denials;
  if (!Array.isArray(list) || !list.length) return;
  return {count:list.length, items:list.slice(0,20).map(d => {
    const tool = ["Read","Glob","Grep","Edit","Write","Bash","NotebookEdit","WebFetch","WebSearch"].includes(d?.tool_name)
      ? d.tool_name : "[unknown]";
    const input = d?.tool_input;
    return {tool, path:denialPath(input?.file_path ?? input?.path ?? input?.notebook_path, root)};
  })};
}
/** A report may quote what was denied. Mask those inputs before the text is stored or handed on. */
function maskDenied(text, response, root = process.cwd()) {
  const masks = new Map();
  for (const d of Array.isArray(response?.permission_denials) ? response.permission_denials : []) {
    for (const [key, value] of Object.entries(d?.tool_input || {})) {
      const isPath = /^(?:file_path|path|notebook_path)$/.test(key);
      if (typeof value !== "string" || (!isPath && !/^(?:command|pattern|query|url|prompt|glob|content|old_string|new_string|new_source)$/.test(key))) continue;
      const raw = value.trim();
      // Relative paths are safe to name, and masking tiny fragments would only garble the report.
      if (raw.length < 4 || (isPath && !/^(?:[\\/~]|[a-z][a-z+.-]*:)/i.test(raw))) continue;
      const word = /^[\p{L}\p{N}_]+$/u.test(raw);
      for (const form of new Set([raw, isPath ? raw.replace(/\\/g,"/") : raw.replace(/\r\n/g,"\n")]))
        masks.set(form, {safe:isPath ? denialPath(raw,root) : "[denied input]",
          before:isPath ? "(?<![\\p{L}\\p{N}_.])" : word ? "(?<![\\p{L}\\p{N}_/\\\\-])" : "",
          after:word ? "(?![\\p{L}\\p{N}_/\\\\-]|\\.\\p{L})" : ""});
    }
  }
  for (const [form, {safe,before,after}] of [...masks].sort((a,b) => b[0].length-a[0].length))
    if (form.length <= text.length)
      text = text.replace(new RegExp(before+form.replace(/[\\^$.*+?()[\]{}|/]/g,"\\$&")+after,"gu"), () => safe);
  return text;
}
/** Stop a worker and everything it started. Elsewhere than on Windows it leads its own process group. */
function killTree(child, signal) {
  if (!child.pid) return;
  if (WIN) {
    const r = spawnSync(path.join(process.env.SystemRoot || "C:\\Windows","System32","taskkill.exe"),
      ["/pid",String(child.pid),"/t","/f"], {windowsHide:true, stdio:"ignore", timeout:10000});
    if (!r.error && r.status === 0) return;
  } else {
    try { process.kill(-child.pid,signal); return; } catch { /* the group is gone or was never created */ }
  }
  try { child.kill(signal); } catch { /* already stopped */ }
}
/** Run a native client and resolve with its output. onWorker gets the process id before the client gets its input. */
function call(cmd, args, input, timeout = 1200000, onWorker) {
  return new Promise((resolve, reject) => {
    const out = [], err = [], timers = [];
    let child, stopped, exited, settled = false;
    const text = chunks => Buffer.concat(chunks).toString("utf8");
    const onSignal = signal => stop("interrupted by "+signal);
    function done(status) {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      process.off("SIGINT",onSignal); process.off("SIGTERM",onSignal);
      if (!stopped && status === 0) return resolve(text(out));
      const reason = (text(err) + text(out)).match(/rate limit|usage limit|usage credits|not logged in|authentication|model is not supported|model not found|unknown option|unexpected argument|sandbox setup|quota exceeded|permission denied|provisioning service is unavailable|approval request failed/i);
      const error = new Error("CLI stopped: " + (stopped || reason?.[0] || status));
      if (args.includes("--output-format")) {
        try { error.denials = claudeDenials(JSON.parse(text(out))); } catch { /* incomplete response */ }
      }
      reject(error);
    }
    function stop(reason) {
      if (stopped || settled) return;
      stopped = reason;
      killTree(child,"SIGTERM");
      if (!WIN) timers.push(setTimeout(() => killTree(child,"SIGKILL"),2000));
      // A detached grandchild may hold the pipes open. Do not wait for it forever.
      timers.push(setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy(); child.unref(); done(null);
      },5000));
    }
    function collect(stream, chunks) {
      let size = 0;
      stream.on("data", chunk => {
        if (stopped) return;
        size += chunk.length;
        if (exited) exited.refresh(); // still reading what the client wrote
        if (size > MAX_OUTPUT) return stop("ENOBUFS");
        chunks.push(chunk);
      });
      stream.on("error", () => {});
    }
    try {
      child = spawn(cmd, args, {windowsHide:true, env:childEnv(), detached:!WIN, stdio:["pipe","pipe","pipe"]});
    } catch (e) { return reject(new Error("CLI stopped: " + (e.code || e.message))); }
    child.on("error", e => {
      if (child.pid) return; // a failed kill, the timers above finish the call
      stopped = e.code || "spawn failed"; done(null);
    });
    child.on("close", status => done(status));
    // A helper the client leaves running (Codex's Windows sandbox does) may hold the pipes open for minutes.
    child.on("exit", status => {
      if (stopped || settled) return;
      timers.push(exited = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); done(status); },1500));
    });
    child.stdin?.on("error", () => {}); // the client may exit without reading everything
    if (!child.pid) return;
    collect(child.stdout,out); collect(child.stderr,err);
    process.on("SIGINT",onSignal); process.on("SIGTERM",onSignal);
    timers.push(setTimeout(() => stop("ETIMEDOUT"),timeout));
    // Losing the note is no reason to lose the work.
    try { onWorker?.(child.pid); } catch { /* the runner's own id is stored already */ }
    child.stdin.end(input);
  });
}
function checkLimits(q) {
  if (q.id !== "codex" || !["plus","pro","prolite"].includes(q.plan) ||
      q.hasCredits !== false || q.unlimited !== false || q.limited !== false ||
      ![q.session, ...(q.weekly === undefined ? [] : [q.weekly])].every(n => Number.isFinite(n) && n >= 0 && n <= 85))
    throw new Error("Codex plan, credits or remaining quota cannot be confirmed for this run");
}
function claudeOutput(raw, model) {
  const r = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!r || r.is_error || r.subtype !== "success" || typeof r.result !== "string" ||
      !Object.keys(r.modelUsage || {}).some(k => k === model || k === model + "[1m]"))
    throw new Error("Claude model or successful response unconfirmed");
  return r.result;
}
module.exports = {childEnv,guard,call,checkLimits,claudeOutput,claudeDenials,maskDenied,nativeClaudeUrl};
