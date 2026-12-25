"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {sandbox,project,write,SCRIPT} = require("./helpers");
const {routePlan} = require("../bin/samebrain");
const {childEnv,guard,readCodex,matchesCommand,claudeArgs,codexArgs,promptFor} = require("../bin/subscription-run");

test("desktop broker state does not escape into the standalone CLI; restrictions remain", () => {
  const env = {CODEX_APP_RUNTIME_CLI_PATH:"desktop",CODEX_APP_TOOLS_PIPE_PATH:"pipe",
    CODEX_WINDOWS_REGISTERED_CORE:"1",CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY:"family",
    CODEX_SESSION_ID:"session",CODEX_THREAD_ID:"thread",CLAUDE_CODE_SESSION_ID:"parent",
    CODEX_HOME:"home",CODEX_SANDBOX_NETWORK_DISABLED:"1",Path:"path"};
  assert.deepEqual(childEnv(env),{CODEX_HOME:"home",CODEX_SANDBOX_NETWORK_DISABLED:"1",Path:"path",SAMEBRAIN_WORKER:"1"});
  assert.equal(env.CODEX_THREAD_ID,"thread");
  for (const key of ["ANTHROPIC_API_KEY","CLAUDE_CODE_USE_VERTEX","OPENAI_API_KEY","CODEX_API_KEY","CLAUDE_BIN","SAMEBRAIN_OPEN"])
    assert.throws(()=>guard({[key]:"set"}),/override/);
});

test("stages use scoped native tools without embedding the user's request in argv", () => {
  const req="Analyze data, implement a backend, design UI and run tests";
  const [a,b,c,d]=routePlan(req);
  assert.equal(claudeArgs(a).includes("Read,Glob,Grep"),true);
  assert.ok(claudeArgs(b).includes("Read,Glob,Grep,Edit,Write"));
  assert.ok(claudeArgs(b).includes("--restricted"));
  assert.ok(codexArgs(c).includes("workspace-write"));
  assert.ok(codexArgs(d).includes("read-only"));
  assert.ok(codexArgs(d).includes('forced_login_method="chatgpt"'));
  assert.ok(!codexArgs(d).includes(req));
  assert.match(promptFor(d,req,["prior handoff"],"pytest -q"),/prior handoff/);
  assert.match(promptFor(d,req,["prior handoff"],"pytest -q"),/pytest -q/);
  assert.equal(routePlan("Draft an agenda")[0].stage,"general");
});
test("checkout install includes the automatic runner and all of its local modules",t=>{
  const s=sandbox();
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const r=s.run(["install","--no-open","--no-cloud","--no-mcp"]);
  assert.equal(r.code,0,r.err);
  const installed=require(s.p(".samebrain/bin/subscription-run.js"));
  assert.equal(typeof installed.driver,"function");
  assert.equal(typeof require(s.p(".samebrain/bin/subscription-trial.js")).driver,"function");
});
test("proof requires a completed turn and the actual requested shell command", () => {
  const verify={stage:"verification"};
  const command="node --test room.test.js";
  const exec={type:"command_execution",exit_code:0,command:'pwsh.exe -Command "node --test room.test.js"',aggregated_output:"# pass 8\n# fail 0"};
  const stream=(...items)=>[...items,{type:"agent_message",text:"Passed"}]
    .map(item=>JSON.stringify({type:"item.completed",item})).concat('{"type":"turn.completed"}').join("\n");
  const ok=readCodex(stream(exec),verify,command);
  assert.equal(ok.receipt.exit,0);
  assert.deepEqual(ok.receipt.summary,["# pass 8","# fail 0"]);
  assert.equal(matchesCommand("bash -lc 'pytest -q'","pytest -q"),true);
  assert.equal(matchesCommand("echo "+command,command),false);
  for (const x of [stream(),stream({...exec,exit_code:null}),stream({...exec,command:"echo ok"}),
    stream({...exec,aggregated_output:"# fail 1"}),stream({...exec,exit_code:5}),
    stream(exec).replace("turn.completed","turn.failed")]) assert.throws(()=>readCodex(x,verify,command));
  assert.equal(readCodex(stream({...exec,command:"go test ./..."}),verify).receipt.exit,0);
});
test("new run requires explicit opt-in; auto mode respects allowlist, preview, pause and pending work",t=>{
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const run=args=>s.run(args,{cwd});
  const ok=args=>{const r=run(args);assert.equal(r.code,0,r.err);return JSON.parse(r.out);};
  assert.equal(run(["run","do something"]).code,2);
  assert.equal(run(["run","--included-only","--job","a","arbitrary"]).code,2);
  assert.equal(run(["run","--included-only","--check","password=x","run tests"]).code,2);
  assert.deepEqual(ok(["jobs"]),[]);
  assert.equal(ok(["router","on","--included","opus","--auto"]).auto,true);
  assert.equal(ok(["route","--dry-run","build UI"]).preview,true);
  assert.deepEqual(ok(["jobs"]),[]);
  assert.match(run(["route","design UI"]).err,/excluded/);
  assert.equal(ok(["jobs"])[0].state,"blocked");
  assert.match(run(["route","write code"]).err,/pending/);
  assert.equal(ok(["jobs"]).length,1);
  assert.equal(ok(["router","off"]).auto,false);
  assert.equal(ok(["route","write code"]).state,"blocked");
  assert.deepEqual(fs.readFileSync(s.p("claude-calls.txt"),"utf8"),"");
});
test("automatic route starts only enabled stages in order and passes each report once",t=>{
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const fake=write(s.home,"auth.js",`
    if(process.argv[2]==="auth") console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",subscriptionType:"max"}));
    else console.log("Logged in using ChatGPT");
  `);
  const stub=write(s.home,"driver.cjs",`
    const mod=require(${JSON.stringify(require.resolve("../bin/subscription-run"))});
    mod.driver=()=>({
      check:async()=>{},
      perform:async(s,request,previous)=>{
        if(previous.length!==s.step-1) throw Error("handoff length");
        return {result:s.stage+" ok",receipt:{engine:s.tool}};
      }
    });
  `);
  const env={...s.env,CLAUDE_BIN:fake,SAMEBRAIN_OPEN:fake};
  for (const key of Object.keys(env)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_)/i.test(key)) delete env[key];
  const cli=(...args)=>{
    const r=require("node:child_process").spawnSync(process.execPath,["--require",stub,SCRIPT,...args],{cwd,env,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const job=cli("run","--included-only","Draft a memo");
  assert.equal(job.state,"done");
  assert.deepEqual(job.steps.map(s=>s.stage),["general"]);
  assert.equal(cli("router").auto,false);
  cli("router","on","--included","opus,astra,fable","--auto");
  const result=cli("route","حلل المتطلبات وطور دالة وصمم واجهة وشغل الاختبارات");
  assert.equal(result.state,"done");
  assert.deepEqual(result.steps.map(s=>s.owner),["fable","opus","astra","astra"]);
  assert.ok(result.steps.every(s=>s.startedAt && s.finishedAt && s.receipt.engine===s.tool));
  assert.equal(cli("router").next,null);
  assert.equal(cli("route","Review dependencies").state,"done");
  cli("router","off");
  assert.equal(cli("route","Review dependencies").state,"blocked");
});
