"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {spawnSync} = require("node:child_process");
const {sandbox,project,write,SCRIPT} = require("./helpers");
const {sessionPlan,adbStatus} = require("../bin/samebrain");
const {claudeOutput} = require("../bin/subscription-runtime");
const {readCodex,codexArgs} = require("../bin/subscription-run");

const request="عبر ADB على هاتف Android 17 متصل: عطّل الشريحة الثانية (slot 1)، قيّد com.example.app في الخلفية، أوقف إشعارات صفحة الاختبار وتطبيقين، وافحص IcAuthenticationResults=false دون تعديل أي بيانات مصادقة. لا تحذف بيانات ولا تطبيقات.";
test("Arabic device constraints never select a repository analysis or a backend change",()=>{
  for (const plan of [undefined,"device:astra","device:opus"]) {
    const steps=sessionPlan(request,plan);
    assert.deepEqual(steps.map(s=>[s.stage,s.owner,s.tool,s.needs]),[["device","astra","codex","adb"]]);
  }
  for (const spec of ["analysis:fable","implementation:opus","verification:astra","device:astra,verification:astra"])
    assert.throws(()=>sessionPlan(request,spec));
  assert.equal(sessionPlan("Build an Android notifications UI")[0].stage,"frontend");
  assert.equal(sessionPlan("adb devices")[0].stage,"device");
});
test("session intent selects stages but cannot grant tools or promote a review to edits",()=>{
  const plan=sessionPlan("جهزلي الحاسبة","analysis:opus,implementation:fable,frontend:astra,verification:opus");
  assert.deepEqual(plan.map(s=>s.owner),["opus","fable","astra","astra"]);
  assert.equal(plan[3].reroute.reason,"incompatible_tools");
  assert.ok(codexArgs(sessionPlan("Review code","analysis:astra")[0]).includes("read-only"));
  for(const spec of ["","__proto__:opus","verification:astra,analysis:fable","analysis:fable+opus",
    "analysis:fable,analysis:opus","general:opus+astra","analysis:fable;echo","analysis:astra\n","frontend:unknown"])
    assert.throws(()=>sessionPlan("work",spec));
  assert.throws(()=>sessionPlan("Review only, do not edit","implementation:opus"),/read-only/);
});
test("denial diagnostics keep only recognized tools and reason categories",()=>{
  assert.throws(()=>claudeOutput(JSON.stringify({is_error:true,permission_denials:[
    {tool_name:"Bash",reason:"user declined secret",tool_input:{command:"secret"}},
    {tool_name:"mcp__secret",reason:"sandbox secret"}]})),e=>{
      assert.deepEqual(e.denial.tools,["Bash","MCP"]);
      assert.deepEqual(e.denial.reasons,["user_declined","sandbox"]);
      return !/secret/.test(e.message+JSON.stringify(e));
    });
  assert.throws(()=>readCodex(JSON.stringify({type:"item.completed",item:{
    type:"command_execution",exit_code:1,aggregated_output:"denied by policy secret"}}),{}),
    e=>e.denial.tools[0]==="command_execution" && !/secret/.test(e.message));
});
test("only one ready ADB target is accepted",()=>{
  for (const [list,reason] of [["","no_device"],["a\tdevice","ready"],["a\tunauthorized","device_unauthorized"],
    ["a\toffline","device_unavailable"],["a\tdevice\nb\toffline","multiple_devices"]])
    assert.equal(adbStatus("List of devices attached\r\n"+list+"\r\n"),reason);
  assert.equal(adbStatus("unexpected"),"adb_response_unknown");
});
function deviceFixture(t) {
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  for(const key of Object.keys(s.env)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_|ANDROID_|ADB_|PATH$)/i.test(key)) delete s.env[key];
  const log=write(s.home,"calls","");
  const login=write(s.home,"login.js",'if(process.argv.slice(2).join(" ")!=="login status")process.exit(1);console.log("Logged in using ChatGPT")');
  const sdk=s.p("sdk");
  const adb=write(sdk,"platform-tools/"+(process.platform==="win32"?"adb.exe":"adb"),"");
  fs.chmodSync(adb,0o755);
  const pre=write(s.home,"pre.cjs",[
    'const cp=require("node:child_process"),spawn=cp.spawnSync;',
    'cp.spawnSync=(cmd,args,opt)=>{',
    'const fs=require("node:fs"),path=require("node:path");',
    'if(!["adb","adb.exe"].includes(path.basename(cmd)))return spawn(cmd,args,opt);',
    // On Windows the temporary folder can be spelled RUNNER~1 or runneradmin.
    'if(fs.realpathSync.native(cmd)!==fs.realpathSync.native('+JSON.stringify(adb)+'))throw Error("Unexpected ADB executable");',
    'require("node:fs").appendFileSync('+JSON.stringify(log)+',args.join(" ")+"\\n");',
    'return {status:0,stdout:"List of devices attached\\nPRIVATE\\t"+(process.env.TARGET||"device")+"\\n"};};'
  ].join("\n"));
  const run=(args,env={},input)=>spawnSync(process.execPath,["--require",pre,SCRIPT,...args],{
    cwd,env:{...s.env,PATH:cwd,ANDROID_HOME:sdk,SAMEBRAIN_OPEN:login,...env},encoding:"utf8",input});
  const ok=(...a)=>{const r=run(...a);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const session=id=>{
    const hook=s.hook("session-start","codex",{session_id:id,cwd,model:"gpt-6.3-astra"});
    assert.equal(hook.code,0,hook.err);
    return {CODEX_THREAD_ID:id};
  };
  return {ok,run,session,calls:()=>fs.readFileSync(log,"utf8")};
}
test("no device command on preview, queue, missing adb, excluded model or unattended resume",t=>{
  const {ok,run,calls}=deviceFixture(t);
  const args=["route","--plan","device:astra","--stdin"];
  assert.equal(ok([...args,"--dry-run"],{},request).planner,"session");
  assert.deepEqual(ok(["jobs"]),[]);
  ok(["router","on","--included","opus,fable","--auto"]);
  const r=run(args,{},request),job=JSON.parse(r.stdout);
  assert.equal(job.steps[0].result,"astra_excluded");
  assert.match(r.stderr,/SAMEBRAIN_STOP/);
  ok(["router","on","--included","astra","--auto"]);
  const blocked=JSON.parse(run(args,{ANDROID_HOME:""},request).stdout);
  assert.equal(blocked.id,job.id);
  assert.equal(blocked.steps[0].result,"adb_missing");
  assert.equal(blocked.state,"blocked");
  assert.equal(ok(args,{},request).handoff,"live_codex");
  assert.equal(run(["worker","--job",job.id]).status,1);
  assert.match(run(["run","--included-only","--job",job.id]).stderr,/live/);
  assert.equal(calls(),"");
});
test("live device claim checks login and target, binds the session and stops on refusal",t=>{
  const {ok,run,session,calls}=deviceFixture(t);
  ok(["router","on","--included","astra","--auto"]);
  const a=session("one"),b=session("two");
  const job=ok(["route","--stdin"],{},request);
  assert.equal(job.handoff,"live_codex");
  const claim=["worker","--job",job.id];
  assert.equal(ok(["worker"],a).state,"idle");
  assert.equal(run(claim,{...a,OPENAI_API_KEY:"paid"}).status,1);
  assert.equal(calls(),"");
  assert.match(run(claim,{...a,TARGET:"unauthorized"}).stderr,/device_unauthorized/);
  assert.equal(run(claim,a).status,1);
  assert.equal(calls(),"devices\n");
  assert.equal(ok(["jobs","retry",job.id]).handoff,"live_codex");
  assert.equal(ok(claim,a).request,request);
  assert.equal(run(["finish",job.id,"1","done"],b).status,1);
  const denied=ok(["finish",job.id,"1","--denied"],a);
  assert.equal(denied.stop,true);
  assert.equal(denied.state,"failed");
  assert.deepEqual(denied.steps[0].denial.tools,["adb"]);
  assert.doesNotMatch(JSON.stringify(denied),/PRIVATE/);
  assert.equal(run(["jobs","retry",job.id]).status,1);
  assert.equal(calls(),"devices\ndevices\n");
});
