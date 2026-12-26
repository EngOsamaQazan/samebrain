"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {spawnSync} = require("node:child_process");
const {sandbox,project,write,SCRIPT} = require("./helpers");
const {claudeDenials,call} = require("../bin/subscription-runtime");
const {readClaude,promptFor} = require("../bin/subscription-run");

const stage = {stage:"implementation",model:"claude-opus-5-6"};
const denied = {tool_name:"Edit",tool_input:{file_path:"src/page.kt",old_string:"private text"}};
const response = {modelUsage:{[stage.model]:{}},subtype:"success",num_turns:4,
  permission_denials:[denied],result:"DONE\r\nUpdated src/page.kt"};
const read = overrides => readClaude(JSON.stringify({...response,...overrides}),stage);

test("an optional denied tool does not discard a confirmed Claude handoff",()=>{
  assert.deepEqual(read({}),{answer:"Updated src/page.kt",receipt:{engine:"claude",model:stage.model,
    turns:4,permissionDenials:{count:1,items:[{tool:"Edit",path:"src/page.kt"}]}}});
  assert.equal(read({permission_denials:[],result:"Original format"}).answer,"Original format");
  for (const first of ["**DONE**","# DONE","DONE."]) assert.equal(read({result:first+"\nUpdated it"}).answer,"Updated it");
  assert.throws(()=>read({result:"DONE except the tests\nUpdated it"}),/did not confirm completion/);
  for (const overrides of [{result:"BLOCKED missing file"},{result:"DONE\n**BLOCKED**"},{result:"DONE\nFAILED"},
    {result:"DONE\n"},{result:""},{result:"incomplete"},{is_error:true},{subtype:"error"},{modelUsage:{other:{}}}])
    assert.throws(()=>read(overrides),e=>e.denials?.items[0].tool==="Edit");
  for (const raw of ["invalid private text",'"private text"',"null"])
    assert.throws(()=>readClaude(raw,stage),/^Error: Invalid Claude response$/);
  assert.match(promptFor({...stage,tool:"claude"},"write code",[]),/put DONE alone on the first line/);
  assert.doesNotMatch(promptFor({...stage,tool:"codex"},"write code",[]),/DONE/);
});

test("a blocker keeps its reason unless the report could quote a denied action",()=>{
  assert.throws(()=>read({permission_denials:[],result:"BLOCKED missing file"}),
    e=>e.message==="implementation reported a blocker: BLOCKED missing file" && !("denials" in e));
  assert.throws(()=>read({result:"BLOCKED could not write private text"}),/^Error: implementation incomplete or blocked$/);
});

test("a confirmed report does not carry the denied inputs it quotes",()=>{
  const inputs = [{command:"curl -d private host"},{pattern:"page"},{file_path:"/elsewhere/user/notes"},{old_string:"private text"}];
  const {answer,receipt} = read({permission_denials:inputs.map(tool_input=>({tool_name:"Bash",tool_input})),
    result:"DONE\nSkipped `curl -d private host`, /elsewhere/user/notes and private text. Searched page. Updated src/page.kt"});
  assert.equal(answer,"Skipped `[denied input]`, [external] and [denied input]. Searched [denied input]. Updated src/page.kt");
  assert.doesNotMatch(JSON.stringify(receipt),/private|elsewhere|curl/);
});

test("denial diagnostics hide external paths, sensitive files and tool input on Windows and POSIX",()=>{
  const entry = path=>({tool_name:"Grep",tool_input:{path,pattern:"private text"}});
  const paths = (root, ...list)=>claudeDenials({permission_denials:list.map(entry)},root).items.map(d=>d.path);
  assert.deepEqual(paths("C:\\work\\app","C:\\work\\app\\src\\ملف.kt","C:\\work\\app2\\data","..\\user","D:\\other","\\\\host\\data"),
    ["src/ملف.kt","[external]","[external]","[external]","[external]"]);
  assert.deepEqual(paths("/work","/work/app/a.js","/other/users","https://private","./.env.local",
    "token.txt","cert.pem","src/a\nb","api_key=test","sk-abcdefghijklmnopqrst"),
    ["app/a.js","[external]","[external]",...Array(6).fill("[redacted]")]);
  const details = claudeDenials({permission_denials:[{tool_name:"Bash",tool_input:{command:"private text"}},
    {tool_name:"private text"},null,...Array(30).fill(denied)]});
  assert.equal(details.items.length,20);
  assert.equal(details.count,33);
  assert.doesNotMatch(JSON.stringify(details),/private text/);
  for (const none of [null,{},{permission_denials:[]}]) assert.equal(claudeDenials(none),undefined);
});

test("nonzero Claude exit stays failed and preserves only safe diagnostics",async()=>{
  const code = "console.log(JSON.stringify("+JSON.stringify(response)+"));process.exitCode=1";
  await assert.rejects(call(process.execPath,["-e",code,"--","--output-format","json"],""),
    e=>e.message==="CLI stopped: 1" && e.denials?.items[0].path==="src/page.kt" && !JSON.stringify(e).includes("private text"));
  await assert.rejects(call(process.execPath,["-e",code],""),e=>e.message==="CLI stopped: 1" && !("denials" in e));
  await assert.rejects(call(process.execPath,["-e","console.log('{');process.exitCode=1","--","--output-format","json"],""),
    e=>e.message==="CLI stopped: 1" && !e.denials);
});

test("automatic routing stops on a blocker, retains diagnostics on retry and advances after recovery",t=>{
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const auth=write(s.home,"auth.js",'console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",subscriptionType:"max"}))');
  const stub=write(s.home,"worker.cjs",[
    "const runtime=require("+JSON.stringify(require.resolve("../bin/subscription-runtime"))+");",
    "runtime.guard=()=>{};",
    "runtime.call=async(_,args,prompt,timeout,onWorker)=>{",
    "  onWorker(process.pid);",
    "  if(!prompt.includes('DONE')) throw Error('missing completion instructions');",
    "  const model=args[args.indexOf('--model')+1];",
    "  const second=model.includes('opus');",
    "  if(second && !prompt.includes('contract ready')) throw Error('missing handoff');",
    "  return JSON.stringify({subtype:'success',modelUsage:{[model]:{}},",
    "    permission_denials:second?[]:["+JSON.stringify(denied)+"],",
    "    result:second?'DONE\\nImplemented':process.env.REPORT});",
    "};",
    "const mod=require("+JSON.stringify(require.resolve("../bin/subscription-run"))+");",
    "const driver=mod.driver; mod.driver=opts=>({...driver(opts),check:async()=>{}});"
  ].join("\n"));
  const env={...s.env,CLAUDE_BIN:auth};
  for (const key of Object.keys(env)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_)/i.test(key)) delete env[key];
  const cli=(...args)=>spawnSync(process.execPath,["--require",stub,SCRIPT,...args],{cwd,env,encoding:"utf8"});
  const ok=(...args)=>{const r=cli(...args);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const summary={count:1,items:[{tool:"Edit",path:"src/page.kt"}]};
  ok("router","on","--auto","--included","fable,opus");
  env.REPORT="BLOCKED cannot replace private text";
  const failure=cli("route","Analyze requirements and implement a function");
  assert.notEqual(failure.status,0);
  assert.match(failure.stderr,/src\/page.kt/);
  const [{id}]=ok("jobs"), job=ok("jobs",id);
  assert.equal(job.parked,true);
  assert.deepEqual(job.steps.map(s=>s.state),["failed","queued"]);
  assert.deepEqual(job.steps[0].receipt,{engine:"claude",model:"claude-fable-5-2",permissionDenials:summary});
  assert.match(job.steps[0].result,/Inspect permissionDenials and the workspace/);
  assert.ok(!job.steps[0].runner && !job.steps[0].worker && !job.steps[1].receipt);
  assert.doesNotMatch(JSON.stringify(job)+failure.stderr,/private text/);
  const retry=ok("jobs","retry",id).steps[0];
  assert.deepEqual(retry.previousDenials,summary);
  assert.ok(!retry.startedAt && !retry.finishedAt && !retry.receipt);
  env.REPORT="DONE\ncontract ready";
  const recovered=cli("run","--included-only","--job",id);
  assert.equal(recovered.status,0,recovered.stderr);
  assert.match(recovered.stderr,/completion with tool denials: .*src\/page.kt/);
  const result=ok("jobs",id);
  assert.equal(result.state,"done");
  assert.deepEqual(result.steps[0].receipt.permissionDenials,summary);
  assert.deepEqual(result.steps[0].previousDenials,summary);
  assert.equal(result.steps[1].result,"Implemented");
  // Naming a failed job requeues it as well, and rebuilding its plan keeps the earlier denials.
  env.REPORT="contract unclear";
  assert.match(cli("route","Analyze requirements and implement a function again").stderr,/did not confirm completion/);
  const second=ok("jobs").at(-1);
  assert.equal(second.steps[0].state,"failed");
  env.REPORT="DONE\ncontract ready";
  const resumed=ok("run","--included-only","--job",second.id);
  assert.equal(resumed.state,"done");
  assert.deepEqual(resumed.steps[0].previousDenials,summary);
});

test("a router file that another program holds for a moment does not fail the command",t=>{
  const s=sandbox(),cwd=project(s.home);
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const held=write(s.home,"held.cjs",[
    "const fs=require('node:fs');let left=Number(process.env.HELD);",
    "for(const name of ['renameSync','mkdirSync','rmdirSync']){const real=fs[name];let n=left;",
    "  fs[name]=(...a)=>{if(String(a[0]).includes('router.json')&&n-->0)throw Object.assign(new Error('EPERM: held'),{code:'EPERM'});return real(...a);};}"
  ].join("\n"));
  const run=(count,...args)=>spawnSync(process.execPath,["--require",held,SCRIPT,...args],{cwd,env:{...s.env,HELD:String(count)},encoding:"utf8"});
  const ok=run(3,"router","on","--included","opus");
  assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(JSON.parse(run(0,"router").stdout).included,["opus"]);
  assert.notEqual(run(1e9,"router","off").status,0);
  assert.deepEqual(JSON.parse(run(0,"router").stdout).included,["opus"]);
});
