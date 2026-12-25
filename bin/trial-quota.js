"use strict";
// Read provider-reported limits through the signed-in CLI. No turns or token access.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

function limits(command, env = process.env) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, ["app-server", "--forced-login-method", "chatgpt"], {
      windowsHide: true, env, stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => end(), 25000);
    function end(result) {
      clearTimeout(timer);
      p.kill();
      if (result) resolve(result);
      else reject(new Error("Codex subscription limits unavailable"));
    }
    function send(message) { p.stdin.write(JSON.stringify(message) + "\n"); }
    p.on("error", () => end());
    p.once("exit", () => end());
    p.stdin.on("error", () => end());
    createInterface({ input: p.stdout }).on("line", line => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1 && m.result) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: {} });
      }
      if (m.id === 2) {
        const r = m.result?.rateLimitsByLimitId?.codex || m.result?.rateLimits;
        if (!r) return end();
        end({ id: r.limitId, plan: r.planType, session: r.primary?.usedPercent,
          weekly: r.secondary?.usedPercent, hasCredits: r.credits?.hasCredits,
          unlimited: r.credits?.unlimited, limited: !!r.rateLimitReachedType });
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "samebrain", version: "4" } } });
  });
}
module.exports = { limits };
if (require.main === module) limits("codex").then(console.log, e => { console.error(e.message); process.exitCode = 1; });
