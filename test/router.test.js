"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { sandbox, write, project, SCRIPT } = require("./helpers");
const { routePlan } = require("../bin/samebrain");
const runAsync = promisify(execFile);
const request = "حلّل المشروع، طوّر API للفواتير وصمّم واجهة ثم شغّل الاختبارات";
const models = { fable: "claude-fable-5-2", opus: "claude-opus-5-6", astra: "gpt-6.3-astra" };
const claudeLogin = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max", apiKeySource: "none" };
function fixture(t) {
  const s = sandbox(), cwd = project(s.home);
  t.after(() => fs.rmSync(s.home, { recursive: true, force: true }));
  for (const key of Object.keys(s.env)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_)/i.test(key)) delete s.env[key];
  const calls = write(s.home, "auth.log", "");
  const fake = write(s.home, "auth.js", `
    const args = process.argv.slice(2).join(" ");
    require("fs").appendFileSync(${JSON.stringify(calls)}, args+"\\n");
    if(args==="login status") console.error(process.env.LOGIN || "Logged in using ChatGPT");
    else if(args==="auth status") console.log(process.env.LOGIN || JSON.stringify(${JSON.stringify(claudeLogin)}));
    else process.exit(88);
  `);
  s.env.CLAUDE_BIN = fake; s.env.SAMEBRAIN_OPEN = "0";
  const run = (args, env = {}, input) => s.run(args, { cwd, env: { SAMEBRAIN_OPEN: fake, ...env }, input });
  const ok = (args, env, input) => {
    const r = run(args, env, input);
    assert.equal(r.code, 0, r.err); return JSON.parse(r.out);
  };
  const enable = (list = "opus,astra,fable") => ok(["router", "on", "--included", list]);
  const session = (owner, sid = owner) => {
    const tool = owner === "astra" ? "codex" : "claude";
    s.hook("session-start", tool, { session_id: sid, cwd, model: models[owner] });
    return { [tool === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: sid };
  };
  const asyncRun = (args, env) => runAsync(process.execPath, [SCRIPT, ...args], {
    cwd, env: { ...s.env, SAMEBRAIN_OPEN: fake, ...env }, timeout: 15000,
  }).then((r) => JSON.parse(r.stdout));
  return { s, cwd, run, ok, enable, session, asyncRun, calls: () => fs.readFileSync(calls, "utf8") };
}
test("Arabic and English route by stage, preserve read-only reviews and target High", () => {
  for (const text of [request, "Analyze dependencies, implement the API, design the frontend and run tests"]) {
    const steps = routePlan(text);
    assert.deepEqual(steps.map((s) => s.owner), ["fable", "opus", "astra", "astra"]);
    assert.ok(steps.every((s) => s.effort === "high" && s.model === models[s.owner]));
  }
  assert.deepEqual(routePlan("Fix the bug and run tests").map((s) => s.owner), ["opus", "astra"]);
  assert.deepEqual(routePlan("راجع الكود وأصلح الخطأ وشغّل الاختبارات").map((s) => s.owner), ["fable", "opus", "astra"]);
  for (const [text, model] of [["راجع معمارية قاعدة البيانات فقط", "fable"], ["Review API dependencies", "fable"],
    ["صمّم واجهة عربية", "astra"], ["استخدم التيرمنال", "astra"], ["Refactor Prisma", "opus"], ["Fix this typo", "opus"]])
    assert.deepEqual(routePlan(text).map((s) => s.owner), [model]);
});
test("mixed implementation and UI requests keep both owners without turning a review into edits", () => {
  const stages = (q) => routePlan(q).map((s) => s.stage);
  for (const q of [
    "راجعلي المشروع ونفّذ دالة تلخيص المهام وصمم واجهة وشغل الاختبارات",
    "افهم المشروع واعمللي منطق حساب الأقساط وصفحة تقارير وجربها على التيرمنال",
    "Review dependencies, implement a function, design a reports page and run tests",
  ]) assert.deepEqual(stages(q), ["analysis", "implementation", "frontend", "verification"]);
  assert.deepEqual(stages("راجع دالة تلخيص المهام وصفحة التقارير فقط"), ["analysis"]);
  assert.deepEqual(stages("نفذ واجهة عربية"), ["frontend"]);
  assert.deepEqual(stages("صمم صفحة تسجيل الدخول"), ["frontend"]);
});
test("read-only requests get no write stage, negated verbs are not changes", () => {
  const stages = (q) => routePlan(q).map((s) => s.stage);
  for (const q of [
    "Review the login page and do not change anything", "Review the API, don't edit or create files", "Review the dashboard without modifying the code",
    "Audit the database schema. No changes.", "Explain the login function, never write files", "Explain the dashboard, change nothing",
    "Review the design of the reports page", "Review the last update to the API",
    "راجع الواجهة ولا تعدل شيئاً", "راجع صفحة الدخول بدون أي تعديل", "حلّل دالة الحساب دون تغيير الكود", "راجع الواجهة من غير ما تعدل",
    "راجع قاعدة البيانات واكتبلي ملاحظاتك بدون تعديل الملفات", "Review the API and write a short report", "راجع المشروع وما تغيّر شي", "راجع الدوال غير المستخدمة وغير ذلك",
    "راجع قاعدة البيانات بلا تنفيذ", "حلّل خطورة الثغرات في الواجهة", "راجع معدل الأخطاء في الصفحة", "راجع طبقات الواجهة بناءً على المعايير",
  ]) assert.deepEqual(stages(q), ["analysis"], q);
  for (const q of ["Review the code and run the tests, do not change anything", "راجع الكود وشغّل الاختبارات بدون تعديل"])
    assert.deepEqual(stages(q), ["analysis", "verification"], q);
  assert.deepEqual(stages("Review the code, do not run tests"), ["analysis"]);
  assert.deepEqual(stages("Run tests without modifying files"), ["verification"]);
});
test("a limit on one part keeps the requested change, Arabic stems match only at word starts", () => {
  const stages = (q) => routePlan(q).map((s) => s.stage);
  for (const q of ["Fix the login but do not change the API", "أصلح تسجيل الدخول ولا تعدل الـ API"]) assert.deepEqual(stages(q), ["implementation"], q);
  assert.deepEqual(stages("Make the dashboard nicer without changing the code"), ["frontend"]);
  assert.deepEqual(stages("Design the dashboard, do not touch any other files"), ["frontend"]);
  // تراجع is not راجع, نواجه is not واجه, معدل is not عدل, خطورة is not طور
  for (const q of ["تراجع الأداء اليوم", "نواجه بطئاً", "معدل الدوران", "خطورة الوضع"]) assert.deepEqual(stages(q), ["general"], q);
  for (const q of ["وطوّر الخدمة", "فعدّل الإعدادات", "أصلح الخطأ"]) assert.deepEqual(stages(q), ["implementation"], q);
  // A review that also asks for an edit is not read-only.
  for (const q of ["راجع الكود وغيّر أسماء المتغيرات", "راجع الكود واحذف الدوال غير المستخدمة", "راجع الخدمة وحسّنها", "Review the code and remove dead functions", "Review the data and create a report component"])
    assert.deepEqual(stages(q), ["analysis", "implementation"], q);
  for (const q of ["وصمّم الواجهة", "صمم واجهات", "صمم شعاراً للواجهة", "وصمم بالصفحات"]) assert.deepEqual(stages(q), ["frontend"], q);
  assert.deepEqual(stages("طوّر API للفواتير"), ["implementation"]);
});
test("ordinary text with field names is accepted, credential values are not", (t) => {
  const f = fixture(t);
  for (const text of ["Add password: string to the form", "Add password: varchar(255), access_token: text", "Set api_key: null by default",
    "Read api_key=process.env.API_KEY here", "Use password=<your password> as example", "Fix `if (password === other)`", "Use postgres://user:<password>@host"])
    assert.ok(f.ok(["route", "--dry-run", text]).preview, text);
  assert.equal(f.ok(["route", "--stdin"], {}, "Fix one\r\nand two\r\n").state, "blocked");
  assert.equal(f.ok(["jobs"]).length, 1);
  assert.equal(f.ok(["route", "--stdin"], {}, "Fix one\nand two").duplicate, true);
  for (const text of ["Use password=hunter2", 'Use password: "hunter2"', "Use api_key=process.env.KEY||'hunter2'", "Use postgres://user:hunter2@host", "Fix\u0007 it"])
    assert.equal(f.run(["route", text]).code, 2, text);
  assert.equal(f.run(["route", "--check", "x --password=hunter2", "run tests"]).code, 2);
  assert.equal(f.ok(["route", "--dry-run", "--check", "npm test", "run tests"]).check, "npm test");
  assert.equal(f.run(["route", "--check", "npm test", "write code"]).code, 2);
});
test("preview and queue are offline, deduplicate pending work, never run user text or inject it at startup", (t) => {
  const f = fixture(t), text = 'design UI $(touch Surprise) "quoted"';
  assert.ok(f.ok(["route", "--dry-run", "--stdin"], {}, text).preview);
  assert.equal(fs.existsSync(f.s.p(".samebrain")), false);
  const job = f.ok(["route", text]);
  assert.equal(job.state, "blocked");
  assert.equal(f.ok(["route", text]).id, job.id);
  f.enable();
  for (const tool of ["cursor", "codex", "claude"]) {
    const ctx = f.s.hook("session-start", tool, { cwd: f.cwd, session_id: tool }).out;
    assert.match(ctx, /samebrain route --stdin/);
    assert.doesNotMatch(ctx, /Surprise/);
  }
  assert.equal(fs.existsSync(path.join(f.cwd, "Surprise")), false);
  assert.equal(f.calls(), "");
});
test("ordered 3-model handoff, same-session reporting, no inference command, no change to task index", (t) => {
  const f = fixture(t); f.enable();
  const a = f.session("astra"), b = f.session("opus"), c = f.session("fable");
  const index = write(f.cwd, "docs/ops/WORK_QUEUE.md", "private original");
  const job = f.ok(["route", request]);
  assert.equal(f.ok(["worker"], b).state, "idle");
  for (const [i, env] of [c, b, a, a].entries()) {
    const w = f.ok(["worker"], env);
    assert.equal(w.id, job.id); assert.equal(w.step, i + 1);
    assert.equal(w.previousResults.length, i);
    assert.equal(f.ok(["worker"], env).state, "idle");
    assert.notEqual(f.run(["finish", w.id, String(w.step), "wrong session"], env === a ? b : a).code, 0);
    const r = f.ok(["finish", w.id, String(w.step), "--stdin"], env, "result-" + i);
    assert.equal(r.state, i === 3 ? "done" : "queued");
  }
  assert.equal(f.ok(["jobs", job.id]).steps[3].result, "result-3");
  assert.equal(f.calls(), "auth status\nauth status\nlogin status\nlogin status\n");
  assert.equal(fs.readFileSync(index, "utf8"), "private original");
  assert.equal(fs.existsSync(path.join(f.cwd, "docs/ops/router.json")), false);
});
test("disabled or unknown models, missing sessions and paid overrides fail closed", (t) => {
  const f = fixture(t), c = f.session("fable");
  f.enable("opus,astra"); const job = f.ok(["route", "Analyze architecture"]);
  assert.notEqual(f.run(["worker"], c).code, 0);
  assert.equal(f.calls(), "");
  f.enable();
  for (const env of [{}, f.session("unknown"), { ...c, CODEX_THREAD_ID: "also" },
    { ...c, ANTHROPIC_API_KEY: "paid" }, { ...c, CLAUDE_CODE_USE_BEDROCK: "1" }])
    assert.notEqual(f.run(["worker"], env).code, 0);
  assert.equal(f.calls(), "");
  for (const LOGIN of ["not-json", ...[{ authMethod: "api_key" }, { apiProvider: "gateway" }, { loggedIn: false },
    { subscriptionType: null }, { apiKeySource: "helper" }].map((x) => JSON.stringify({ ...claudeLogin, ...x }))])
    assert.notEqual(f.run(["worker"], { ...c, LOGIN }).code, 0);
  assert.equal(f.ok(["jobs", job.id]).state, "queued");
  f.ok(["router", "off"]);
  assert.equal(f.ok(["jobs", job.id]).state, "blocked");
});
test("Claude native desktop endpoint still needs a real subscription login", t => {
  const f=fixture(t); f.enable();
  const session={...f.session("fable"),ANTHROPIC_BASE_URL:"https://api.anthropic.com"};
  const j=f.ok(["route","Review architecture"]);
  for(const extra of [{ANTHROPIC_BASE_URL:"https://proxy.invalid"},{ANTHROPIC_API_KEY:"set"},
    {LOGIN:JSON.stringify({...claudeLogin,authMethod:"api_key"})},
    {LOGIN:JSON.stringify({...claudeLogin,loggedIn:false})},
    {LOGIN:JSON.stringify({...claudeLogin,subscriptionType:"pro"})}])
    assert.notEqual(f.run(["worker"],{...session,...extra}).code,0);
  assert.equal(f.ok(["worker"],session).id,j.id);
});
test("Codex rejects API key login, ambiguous output and missing client", (t) => {
  const f = fixture(t); f.enable();
  const a = f.session("astra"); f.ok(["route", "Run tests"]);
  for (const overrides of [{ OPENAI_API_KEY: "paid" }, { CODEX_API_KEY: "paid" }, { SAMEBRAIN_OPEN: "0" },
    { LOGIN: "Logged in using ChatGPT\nAPI key" }, { LOGIN: "Logged in using an API key" }])
    assert.notEqual(f.run(["worker"], { ...a, ...overrides }).code, 0);
  assert.equal(f.ok(["worker"], a).step, 1);
});
test("failed and interrupted stages block later jobs until explicit recovery", (t) => {
  const f = fixture(t); f.enable();
  const b = f.session("opus"), a = f.session("astra"), j = f.ok(["route", "Implement API; run tests"]);
  f.ok(["route", "design a frontend"]);
  f.ok(["worker"], b);
  assert.equal(f.ok(["finish", j.id, "1", "--failed", "quota"], b).state, "failed");
  assert.equal(f.ok(["worker"], a).state, "idle");
  f.ok(["jobs", "retry", j.id]); f.ok(["worker"], b);
  assert.notEqual(f.run(["jobs", "remove", j.id]).code, 0);
  f.ok(["jobs", "remove", j.id, "--stopped"]);
  assert.equal(f.ok(["worker"], a).step, 1);
  assert.notEqual(f.run(["finish", j.id, "1", "late"], b).code, 0);
});
test("a waiting worker picks up new work, competing claims never receive it twice", async (t) => {
  const f = fixture(t); f.enable();
  const a = f.session("astra"), b = f.session("astra", "second");
  const waiting = f.asyncRun(["worker", "--wait", "5"], a);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const j = f.ok(["route", "frontend"]);
  assert.equal((await waiting).id, j.id);
  const report = f.asyncRun(["jobs", j.id, "--wait", "5"]);
  f.ok(["finish", j.id, "1", "UI ready"], a);
  assert.equal((await report).state, "done");
  const next = f.ok(["route", "Run tests"]);
  const results = await Promise.allSettled([a, b].map((env) => f.asyncRun(["worker"], env)));
  assert.equal(results.filter((r) => r.value?.id === next.id).length, 1);
});
test("invalid flags and secret-like prompts are rejected, corrupted state is preserved", (t) => {
  const f = fixture(t);
  for (const args of [["route", "--api", "x"], ["route", "api_key=secret"], ["router", "on", "--included", "unknown"],
    ["worker", "--wait", "Infinity"], ["route", "--stdin", "other"], ["router", "on"]])
    assert.equal(f.run(args).code, 2);
  f.enable();
  const root = f.s.p(".samebrain/projects"), file = path.join(root, fs.readdirSync(root)[0], "router.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "{");
  assert.notEqual(f.run(["route", "Fix bug"]).code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});
test("checkout isolation and cross-project claim rejection", (t) => {
  const f = fixture(t); f.enable();
  const b = f.session("opus"), other = project(f.s.home, "other");
  f.ok(["route", "Implement API"]);
  assert.deepEqual(JSON.parse(f.s.run(["jobs"], { cwd: other }).out), []);
  assert.notEqual(f.s.run(["worker"], { cwd: other, env: b }).code, 0);
});
