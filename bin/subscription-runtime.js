"use strict";
const {spawnSync} = require("node:child_process");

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
function guard(env = process.env) {
  for (const k of Object.keys(env))
    if (/^(CLAUDE_BIN$|SAMEBRAIN_OPEN$|ANTHROPIC_|CLAUDE_CODE_(USE_|OAUTH|API_|PROXY)|OPENAI_(API|BASE|CUSTOM)|CODEX_(API|BASE)|AZURE_OPENAI)/i.test(k) && env[k])
      throw new Error("Provider or executable override detected. No automatic execution.");
}
function call(cmd, args, input, timeout = 1200000) {
  const r = spawnSync(cmd, args, {input, encoding:"utf8", windowsHide:true,
    env:childEnv(), timeout, maxBuffer:32*1024*1024});
  if (r.error || r.status !== 0) {
    const reason = (r.stderr + r.stdout).match(/rate limit|usage limit|usage credits|not logged in|authentication|model is not supported|model not found|unknown option|unexpected argument|sandbox setup|quota exceeded|permission denied|provisioning service is unavailable|approval request failed/i);
    throw new Error("CLI stopped: " + (r.error?.code || reason?.[0] || r.status));
  }
  return r.stdout;
}
function checkLimits(q) {
  if (q.id !== "codex" || !["plus","pro","prolite"].includes(q.plan) ||
      q.hasCredits !== false || q.unlimited !== false || q.limited !== false ||
      ![q.session, ...(q.weekly === undefined ? [] : [q.weekly])].every(n => Number.isFinite(n) && n >= 0 && n <= 85))
    throw new Error("Codex plan, credits or remaining quota cannot be confirmed for this run");
}
function claudeOutput(raw, model) {
  const r = JSON.parse(raw);
  if (r.is_error || r.subtype !== "success" || typeof r.result !== "string" ||
      !Object.keys(r.modelUsage || {}).some(k => k === model || k === model + "[1m]"))
    throw new Error("Claude model or successful response unconfirmed");
  return r.result;
}
module.exports = {childEnv,guard,call,checkLimits,claudeOutput};
