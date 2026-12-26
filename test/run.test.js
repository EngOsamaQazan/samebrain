"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {sandbox,project,write,SCRIPT} = require("./helpers");
const {routePlan} = require("../bin/samebrain");
const path = require("node:path");
const {spawn,spawnSync} = require("node:child_process");
const {childEnv,guard,readCodex,checksIn,matchesCommand,claudeArgs,codexArgs,promptFor} = require("../bin/subscription-run");
const {call} = require("../bin/subscription-runtime");
const deadPid = () => spawnSync(process.execPath,["-e",""]).pid;

/** A project with automatic routing on, real job handling and a fake native driver steered by the environment. */
function automatic(t) {
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const fake=write(s.home,"auth.js",`
    if(process.argv[2]==="auth") console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",subscriptionType:"max"}));
    else console.log("Logged in using ChatGPT");
  `);
  const stub=write(s.home,"driver.cjs",`
    const mod=require(${JSON.stringify(require.resolve("../bin/subscription-run"))});
    mod.driver=({checkCommand})=>({
      check:async(_request,steps)=>{
        if(process.env.MISSING===steps[0].tool)
          throw Object.assign(Error("missing client"),{code:"CLIENT_MISSING",client:steps[0].tool});
        if(process.env.PREFLIGHT) throw Error(process.env.PREFLIGHT);
      },
      perform:async(s,request,previous,onWorker)=>{
        onWorker(process.pid);
        if(process.env.DENIAL) throw require(${JSON.stringify(require.resolve("../bin/subscription-runtime"))})
          .denied("Claude",[{tool_name:"Bash",reason:"policy secret42",tool_input:{command:"secret42"}}]);
        if(process.env.STOP===s.stage) throw Error(process.env.REASON||"stopped");
        return {result:process.env.ANSWER??s.stage+" ok",receipt:{engine:s.tool,check:checkCommand}};
      }
    });
  `);
  const base={...s.env,CLAUDE_BIN:fake,SAMEBRAIN_OPEN:fake};
  for (const key of Object.keys(base)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_)/i.test(key)) delete base[key];
  const run=(args,env={})=>spawnSync(process.execPath,["--require",stub,SCRIPT,...args],{cwd,env:{...base,...env},encoding:"utf8"});
  const ok=(args,env)=>{const r=run(args,env);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const file=()=>{const root=s.p(".samebrain/projects");return path.join(root,fs.readdirSync(root)[0],"router.json");};
  const edit=change=>{const data=JSON.parse(fs.readFileSync(file(),"utf8"));change(data);fs.writeFileSync(file(),JSON.stringify(data));};
  ok(["router","on","--included","opus,astra,fable","--auto"]);
  return {run,ok,edit};
}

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

test("Claude Desktop's literal default URL is allowed without exempting credentials or alternate endpoints", () => {
  const base="https://api.anthropic.com";
  for (const value of [base,base+"/"]) {
    const env={ANTHROPIC_BASE_URL:value,CLAUDE_CODE_DESKTOP_APP_VERSION:"1"};
    assert.doesNotThrow(()=>guard(env));
    assert.equal(childEnv(env).ANTHROPIC_BASE_URL,value);
    for (const key of ["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_CUSTOM_HEADERS","CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_USE_BEDROCK","OPENAI_API_KEY"])
      assert.throws(()=>guard({...env,[key]:"set"}),/override/);
  }
  for (const value of [base+".invalid",base+"@example.org",base+":8443",base+"/v1",base+"?a=b",base+"#x",base+"\n","http://api.anthropic.com","https://example.org"])
    assert.throws(()=>guard({ANTHROPIC_BASE_URL:value}),/override/);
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
test("a one-file install never keeps the automatic runner of another release",t=>{
  const s=sandbox(); t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  assert.equal(s.run(["install","--no-open","--no-cloud","--no-mcp"]).code,0);
  const single=write(s.home,"tmp/samebrain.js",fs.readFileSync(SCRIPT,"utf8"));
  const r=spawnSync(process.execPath,[single,"install","--no-open","--no-cloud","--no-mcp"],{cwd:s.home,env:s.env,encoding:"utf8"});
  assert.equal(r.status,0,r.stderr+r.stdout);
  assert.deepEqual(fs.readdirSync(s.p(".samebrain/bin")),["samebrain.js"]);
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
  // Only the last run of the given command decides.
  assert.equal(readCodex(stream({...exec,exit_code:1},exec,{...exec,command:"grep x y",exit_code:1}),verify,command).receipt.exit,0);
  assert.throws(()=>readCodex(stream(exec,{...exec,exit_code:1}),verify,command));
  const refused={...exec,exit_code:null,aggregated_output:""}, denied={...exec,exit_code:1,aggregated_output:"Error: EPERM: operation not permitted, lstat 'C:\\x'\n at fs"};
  assert.throws(()=>readCodex(stream(denied,refused),verify,command),/EPERM: operation not permitted, lstat 'C:\\x'$/);
  assert.throws(()=>readCodex(stream(refused),verify,command),/not allowed to run/);
  assert.match(promptFor(verify,"run tests",[]),/Begin with FAILED if any check failed/);
});
test("check commands are recognised in the program position only", () => {
  for (const c of ["npm test","npm run test:unit","pnpm lint","yarn tsc --noEmit","npx jest --ci","npx --yes vitest run","pytest -v","python -m pytest -q",
    "python3 manage.py test","node --test","node --test-reporter=tap --test a.test.cjs","node checks.cjs","bash scripts/verify.sh","./run-tests.sh","cargo check","go test ./...",
    "dotnet build","npm --prefix app test","CI=1 npm test","cd app && npm test 2>&1 | tail -5",'bash -lc "npm run typecheck"',
    `pwsh.exe -NoProfile -Command 'npm run build'`,'"C:\\Program Files\\nodejs\\node.exe" --test',"mvn clean verify","npx eslint ."])
    assert.equal(checksIn(c).length,1,c);
  for (const c of ["grep -r test src",'grep -E "lint|jest" package.json',"cat jest.config.js","echo npm test","ls test","npm install jest","npm ci","tsc --version",
    "node --version","Test-Path package.json","git diff --check","node -e \"console.log(1)\"","rg build",""]) assert.deepEqual(checksIn(c),[],c);
  assert.equal(checksIn("npm test && npm run lint").length,2);
  assert.notDeepEqual(checksIn("cd a && npm test"),checksIn("cd b && npm test"));
});
test("without a check command every recognised check must pass in its last run", () => {
  const verify={stage:"verification"};
  const cmd=(command,exit_code,aggregated_output="")=>({type:"command_execution",command,exit_code,aggregated_output});
  const read=(...items)=>readCodex([...items,{type:"agent_message",text:"Report"}]
    .map(item=>JSON.stringify({type:"item.completed",item})).concat('{"type":"turn.completed"}').join("\n"),verify).receipt;
  assert.throws(()=>read(cmd("npm test",1,"2 failed"),cmd("git status",0)));
  assert.throws(()=>read(cmd("npm run lint",1),cmd("npm test",0)));
  assert.throws(()=>read(cmd("npm test",0),cmd("npm test",1)));
  assert.throws(()=>read(cmd("npm test; echo done",0,"# tests 2\n# pass 1\n# fail 1")));
  assert.throws(()=>read(cmd("npx jest | tail -3",0,"Tests:       1 failed, 3 passed, 4 total")));
  assert.equal(read(cmd("npm test",1),cmd("npm test",0),cmd("grep TODO src",1)).warning,undefined);
  const missing="jest: command not found";
  assert.equal(read(cmd("jest",127,missing),cmd("npm test",0)).exit,0);
  assert.throws(()=>read(cmd("npm test",0),cmd("jest",127,missing)));
  assert.throws(()=>read(cmd("jest",1,"Cannot find module './a'\n1 failed"),cmd("npm test",0)));
  // Nothing recognised: the last exit code decides, with a warning.
  assert.match(read(cmd("ls",0)).warning,/No recognised check/);
  assert.throws(()=>read(cmd("ls",0),cmd("grep x y",1)));
  assert.throws(()=>read());
});
test("the native client call resolves with output and keeps its error texts", async () => {
  let pid;
  const listeners=process.listenerCount("SIGTERM");
  const node=(code,...rest)=>call(process.execPath,["-e",code],...rest);
  assert.equal(await node("process.stdin.on('data',d=>process.stdout.write(process.env.SAMEBRAIN_WORKER+d))","سؤال",undefined,p=>{pid=p;}),"1سؤال");
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  assert.equal(await node("console.log('ok')","",undefined,()=>{throw Error("not stored");}),"ok\n");
  // Codex leaves a helper behind that keeps the output open: the call ends with the client, not with the helper.
  const helper="require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit',detached:true,windowsHide:true}).unref();process.stdout.write('x'.repeat(300000));process.exitCode=";
  const started=Date.now();
  const [text]=await Promise.all([node(helper+"0"),assert.rejects(node(helper+"7"),/CLI stopped: 7$/)]);
  assert.equal(text.length,300000);
  assert.ok(Date.now()-started<10000,"waited for the helper");
  await assert.rejects(node("process.exit(7)",""),/^Error: CLI stopped: 7$/);
  await assert.rejects(node("console.error('Usage limit reached');process.exit(1)",""),/CLI stopped: Usage limit/);
  await assert.rejects(node("setInterval(()=>{},1000)","",300),/CLI stopped: ETIMEDOUT/);
  await assert.rejects(node("process.stdout.write(Buffer.alloc(33*1024*1024))",""),/CLI stopped: ENOBUFS/);
  await assert.rejects(call(path.join(__dirname,"no-such-program"),[],""),/CLI stopped: ENOENT/);
  assert.equal(process.listenerCount("SIGTERM"),listeners);
});
test("a stopped runner stops its worker first",{skip:process.platform==="win32" && "Windows has no SIGTERM handler"},async t=>{
  const s=sandbox();
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const script=write(s.home,"runner.cjs",`
    const {call}=require(${JSON.stringify(require.resolve("../bin/subscription-runtime"))});
    call(process.execPath,["-e","setInterval(()=>{},1000)"],"",undefined,pid=>console.log(pid))
      .catch(e=>{console.error(e.message);process.exitCode=1;});
  `);
  const runner=spawn(process.execPath,[script],{stdio:["ignore","pipe","pipe"]});
  let err=""; runner.stderr.on("data",d=>{err+=d;});
  const closed=new Promise(resolve=>runner.on("close",resolve));
  const worker=Number(await new Promise(resolve=>runner.stdout.once("data",resolve)));
  runner.kill("SIGTERM");
  assert.equal(await closed,1);
  assert.match(err,/interrupted by SIGTERM/);
  assert.throws(()=>process.kill(worker,0),{code:"ESRCH"});
});
test("a failed automatic job is parked with its reason and does not block later requests",t=>{
  const {run,ok}=automatic(t);
  const failed=run(["route","write code"],{STOP:"implementation",REASON:"disk full, password=hunter2"});
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/disk full/);
  assert.doesNotMatch(failed.stderr,/Nothing was changed|hunter2/);
  const [job]=ok(["jobs"]);
  assert.equal(job.state,"failed"); assert.equal(job.parked,true);
  assert.equal(ok(["jobs",job.id,"--wait","5"]).steps[0].result,"disk full, password=[redacted]");
  assert.equal(ok(["route","Review dependencies"]).state,"done");
  const again=ok(["route","write code"]);
  assert.equal(again.id,job.id); assert.equal(again.duplicate,true);
  assert.match(again.hint,/jobs retry/);
  const retried=ok(["jobs","retry",job.id]);
  assert.equal(retried.parked,false); assert.equal(retried.state,"queued");
  assert.match(run(["route","fix another bug"]).stderr,new RegExp("pending job.*"+job.id));
  assert.equal(ok(["run","--included-only","--job",job.id]).state,"done");
  run(["route","fix another bug"],{STOP:"implementation"});
  const other=ok(["jobs"]).at(-1);
  assert.equal(ok(["run","--included-only","--job",other.id]).state,"done");
});
test("a job stopped by its preflight is parked and resumed by the same text",t=>{
  const {run,ok}=automatic(t);
  assert.match(run(["route","--check","npm test","write code and run tests"],{PREFLIGHT:"quota unknown"}).stderr,/quota unknown/);
  const [job]=ok(["jobs"]);
  assert.equal(job.state,"queued"); assert.equal(job.parked,true);
  assert.equal(job.steps[0].result,"quota unknown");
  assert.equal(ok(["route","Review dependencies"]).state,"done");
  const resumed=ok(["route","write code and run tests"]);
  assert.equal(resumed.id,job.id); assert.equal(resumed.state,"done"); assert.equal(resumed.parked,false);
  assert.equal(resumed.steps[1].receipt.check,"npm test");
  assert.equal(run(["route","--check","npm test","write code"]).status,2);
});
test("an interrupted job is parked only after its runner and its worker are gone",t=>{
  const {run,ok,edit}=automatic(t);
  run(["route","write code"],{STOP:"implementation"});
  const {id}=ok(["jobs"])[0];
  const running=ids=>edit(data=>{
    const j=data.jobs[0]; delete j.parked;
    j.runner=ids.runner; Object.assign(j.steps[0],{state:"running",session:"x",...ids});
  });
  for (const ids of [{runner:process.pid,worker:deadPid()},{runner:deadPid(),worker:process.pid}]) {
    running(ids);
    assert.equal(ok(["jobs",id]).state,"running");
    assert.match(run(["route","Review dependencies"]).stderr,new RegExp(id+".*jobs "+id+" --wait 300"));
    assert.match(run(["run","--included-only","--job",id]).stderr,/still running/);
  }
  running({runner:deadPid(),worker:deadPid()});
  assert.equal(ok(["route","Review dependencies"]).state,"done");
  const job=ok(["jobs",id]);
  assert.equal(job.state,"failed"); assert.equal(job.parked,true);
  assert.match(job.steps[0].result,/Interrupted/);
  // A runner that died before its first stage left the job queued.
  edit(data=>{const j=data.jobs[0]; delete j.parked; j.runner=deadPid(); j.steps[0].state="queued";});
  assert.equal(ok(["jobs"])[0].parked,true);
  assert.equal(ok(["route","write code"]).state,"done");
});
test("the text of a finished stage is cleaned, never refused, unless it is empty",t=>{
  const {run,ok}=automatic(t);
  const ANSWER="Done\r\n\x1b[32mgreen\x1b[0m\x07 password: hunter2\n"+"x".repeat(5000);
  const {result}=ok(["route","write code"],{ANSWER}).steps[0];
  assert.ok(result.startsWith("Done\ngreen password: [redacted]\nxxx"));
  assert.equal(result.length,4000);
  assert.match(run(["route","fix the bug"],{ANSWER:" \x07"}).stderr,/empty result/);
  assert.equal(ok(["jobs"])[1].state,"failed");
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
  assert.match(ok(["jobs"])[0].steps[0].result,/excluded/);
  // The first job is parked, so the next request gets its own preflight (stopped here by the fake client).
  assert.match(run(["route","write code"]).err,/override/);
  assert.deepEqual(ok(["jobs"]).map(j=>j.parked),[true,true]);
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

test("session choices survive scheduling and only a missing client can activate the approved alternate",t=>{
  const {ok,run}=automatic(t);
  const spec="analysis:fable+astra";
  const submit=text=>["route","--plan",spec,text];
  const job=ok(submit("Review dependencies"),{MISSING:"claude"});
  assert.equal(job.planner,"session");
  assert.equal(job.state,"done");
  assert.equal(job.steps[0].owner,"astra");
  assert.deepEqual(job.steps[0].reroute,{from:"fable",reason:"client_missing"});
  assert.equal(run(submit("Review code"),{PREFLIGHT:"quota unknown"}).status,1);
  assert.equal(ok(["jobs"]).at(-1).steps[0].owner,"fable");
  ok(["router","on","--included","fable","--auto"]);
  assert.equal(run(submit("Review imports"),{MISSING:"claude"}).status,1);
  assert.equal(ok(["jobs"]).at(-1).steps[0].owner,"fable");
});
test("structured denial stops the queue without replay, leakage or failover",t=>{
  const {ok,run}=automatic(t);
  const args=["route","--plan","analysis:fable+astra,implementation:opus","Review and implement a feature"];
  const r=run(args,{DENIAL:"1"});
  assert.equal(r.status,1);
  assert.match(r.stderr,/SAMEBRAIN_STOP/);
  const [job]=ok(["jobs"]);
  assert.equal(job.stop,true);
  assert.equal(job.steps[1].state,"queued");
  assert.equal(job.steps[0].owner,"fable");
  assert.deepEqual(job.steps[0].denial,{engine:"Claude",tools:["Bash"],reasons:["policy"],count:1});
  assert.doesNotMatch(r.stderr+JSON.stringify(job),/secret42/);
  for (const retry of [args,["jobs","retry",job.id],["run","--included-only","--job",job.id]])
    assert.equal(run(retry).status,1);
  assert.equal(ok(["jobs"]).length,1);
});
test("an existing 4.0.1 denial remains stopped without inventing a tool name",t=>{
  const {run,ok,edit}=automatic(t);
  run(["route","Review files"],{STOP:"analysis",REASON:"A Claude tool was denied"});
  edit(data=>{delete data.jobs[0].steps[0].denial;});
  const [job]=ok(["jobs"]);
  assert.deepEqual(job.steps[0].denial.tools,["unknown"]);
  assert.equal(run(["jobs","retry",job.id]).status,1);
});
test("nonzero native exits preserve structured denials without command text",async()=>{
  const event=JSON.stringify({type:"item.completed",item:{type:"command_execution",status:"declined",command:"private42"}});
  const script="console.log("+JSON.stringify(event)+");process.exitCode=1";
  await assert.rejects(call(process.execPath,["-e",script,"--","--json"],""),
    e=>e.denial?.tools[0]==="command_execution" && !/private42/.test(e.message));
});
