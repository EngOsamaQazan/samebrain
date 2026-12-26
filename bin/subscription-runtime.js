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
      // Some clients exit nonzero even when they provide a structured denial.
      if (!stopped) {
        let data;
        try { data=JSON.parse(text(out)); } catch { /* not a Claude response */ }
        if (Array.isArray(data?.permission_denials) && data.permission_denials.length)
          return reject(denied("Claude",data.permission_denials));
        if (args.includes("--json")) {
          try { checkCodexDenials(text(out).trim().split(/\r?\n/).map(line=>JSON.parse(line))); }
          catch (error) { if (error.denial) return reject(error); }
        }
        const refusal=text(err).match(/permission denied|approval request failed|denied by policy|user declined/i);
        if (refusal) return reject(denied("CLI",[{reason:refusal[0]}]));
      }
      const reason = (text(err) + text(out)).match(/rate limit|usage limit|usage credits|not logged in|authentication|model is not supported|model not found|unknown option|unexpected argument|sandbox setup|quota exceeded|permission denied|provisioning service is unavailable|approval request failed/i);
      reject(new Error("CLI stopped: " + (stopped || reason?.[0] || status)));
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
// Only fixed labels go into the job record. A denial often contains full input,
// command lines, paths, identifiers and credentials. Never persist the raw event.
function denied(engine, entries) {
  const names = new Set(["Read","Write","Edit","Grep","Glob","Bash","PowerShell","WebFetch","WebSearch","Agent","NotebookEdit","Task","command_execution","apply_patch","file_change","mcp_tool_call"]);
  const tools = new Set(), reasons = new Set();
  for (const row of entries) {
    const name = row?.tool_name || row?.toolName || row?.name || row?.type;
    tools.add(names.has(name) ? name : typeof name==="string" && name.startsWith("mcp__") ? "MCP" : "unknown");
    const reason = String(row?.reason?.type || row?.reason || row?.message || "");
    reasons.add(/user.*(?:reject|deni|declin)|declined by user/i.test(reason) ? "user_declined"
      : /sandbox/i.test(reason) ? "sandbox" : /policy|rule/i.test(reason) ? "policy"
      : /approval/i.test(reason) ? "approval_required" : "permission_denied");
  }
  const denial = {engine,tools:[...tools],reasons:[...reasons],count:entries.length};
  const error = new Error(engine+" tool denied: "+denial.tools.join(", ")+" ("+denial.reasons.join(", ")+"). Stop and review permissions.");
  error.denial=denial;
  return error;
}
function checkCodexDenials(events) {
  const items = events.filter(e=>e?.type==="item.completed" && e.item).map(e=>e.item);
  const refused = items.filter(i=>["denied","declined","rejected"].includes(i.status) ||
    (i.type==="command_execution" && i.exit_code !== 0 && /approval request failed|user declined|permission denied|denied by policy|blocked by sandbox/i.test(i.aggregated_output || "")));
  for (const e of events) if (["error","turn.failed"].includes(e?.type) && /denied|user declined|approval request failed/i.test(e.message || e.error?.message || ""))
    refused.push({type:"unknown",reason:e.message || e.error?.message});
  if (refused.length) throw denied("Codex",refused.map(i=>({type:i.type,reason:i.reason || i.aggregated_output})));
}
function claudeOutput(raw, model) {
  const r = JSON.parse(raw);
  if (Array.isArray(r.permission_denials) && r.permission_denials.length) throw denied("Claude", r.permission_denials);
  if (r.is_error || r.subtype !== "success" || typeof r.result !== "string" ||
      !Object.keys(r.modelUsage || {}).some(k => k === model || k === model + "[1m]"))
    throw new Error("Claude model or successful response unconfirmed");
  return r.result;
}
module.exports = {checkCodexDenials,denied,childEnv,guard,call,checkLimits,claudeOutput,nativeClaudeUrl};
