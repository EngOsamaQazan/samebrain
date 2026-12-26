"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { checkLimits, claudeOutput, codexOutput, tapSummary } = require("../bin/subscription-trial");
const { sandbox, project, write } = require("./helpers");
const fs = require("node:fs");
const path = require("node:path");
const quota = { id:"codex", plan:"prolite", session:75, hasCredits:false, unlimited:false, limited:false };
test("host TAP review requires all four named cases with no failures or skips", () => {
  const report = ["TAP version 13","ok 1 - six tickets","ok 2 - empty queue","ok 3 - repeat state",
    "ok 4 - Arabic RTL page","1..4","# tests 4","# pass 4","# fail 0","# skipped 0","# todo 0","# cancelled 0"].join("\r\n");
  assert.match(tapSummary(report),/# pass 4/);
  for (const line of ["ok 3 - repeat state","# fail 0","# skipped 0","1..4"]) assert.throws(()=>tapSummary(report.replace(line,"")));
  assert.throws(()=>tapSummary(report+"\nnot ok 5"));
});
test("trial refuses ambiguous limits and credits", () => {
  checkLimits(quota);
  for (const q of [{session:90},{plan:"enterprise"},{weekly:100},{limited:true},{session:null},{hasCredits:true},{hasCredits:undefined},{unlimited:true}])
    assert.throws(() => checkLimits({...quota,...q}));
});
test("trial rejects substitutions and unverified tests", () => {
  const r = JSON.stringify({subtype:"success",modelUsage:{"claude-fable-5-2":{}},result:"contract"});
  assert.equal(claudeOutput(r,"claude-fable-5-2"), "contract");
  assert.throws(() => claudeOutput(r,"claude-opus-5-6"));
  const events = [{type:"item.completed",item:{type:"agent_message",text:"success"}},{type:"turn.completed"}];
  const stream = () => events.map(e=>JSON.stringify(e)).join("\n");
  assert.throws(() => codexOutput(stream(),true));
  events.unshift({type:"item.completed",item:{type:"command_execution",command:"node --test checks.test.cjs",exit_code:0,aggregated_output:"pass 4\nfail 0"}});
  assert.equal(codexOutput(stream(),true),"success");
});
test("one-shot driver locks, hands off results, stops on failure and leaves router off", t => {
  const s = sandbox(), cwd = project(s.home);
  t.after(() => fs.rmSync(s.home,{recursive:true,force:true}));
  for (const key of Object.keys(s.env)) if (/^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CODEX_|AZURE_OPENAI_)/i.test(key)) delete s.env[key];
  const fake = write(s.home,"auth.js", "if(process.argv[2]==='auth') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:process.env.PLAN||'max'})); else console.log('Logged in using ChatGPT')");
  const run = (args,env={}) => s.run(args,{cwd,env:{CLAUDE_BIN:fake,SAMEBRAIN_OPEN:fake,...env}});
  const ok = args => {const r=run(args);assert.equal(r.code,0,r.err);return JSON.parse(r.out);};
  const j = ok(["route","Analyze tasks.json, implement a function, design UI and run tests"]);
  assert.equal(run(["trial",j.id]).code,2);
  const script = write(s.home,"run.cjs",[
    "const {runTrial}=require("+JSON.stringify(path.resolve(__dirname,"../bin/samebrain.js"))+");",
    "runTrial(process.argv[2],async()=>{},async (s,q,p)=>{",
    "if(s.stage===process.env.STOP) throw Error('stop');",
    "if(p.length!==s.step-1) throw Error('lost handoff');",
    "return s.owner+'-'+s.step;",
    "}).then(j=>console.log(JSON.stringify(j))).catch(e=>{console.error(e.message);process.exitCode=1})",
  ].join("\n"));
  const attempt = env=>require("node:child_process").spawnSync(process.execPath,[script,j.id],{cwd,encoding:"utf8",env:{...s.env,CLAUDE_BIN:fake,SAMEBRAIN_OPEN:fake,...env}});
  assert.notEqual(attempt({PLAN:"pro"}).status,0);
  assert.equal(ok(["jobs",j.id]).steps[0].state,"queued");
  assert.notEqual(attempt({STOP:"implementation"}).status,0);
  assert.deepEqual(ok(["jobs",j.id]).steps.map(s=>s.state),["done","failed","queued","queued"]);
  assert.equal(ok(["jobs",j.id]).parked,true);
  assert.equal(ok(["jobs",j.id]).steps[1].result,"stop");
  ok(["jobs","retry",j.id]);
  const result=attempt({});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).steps.map(s=>s.result),["fable-1","opus-2","astra-3","astra-4"]);
  assert.deepEqual(ok(["router"]).included,[]);
  assert.notEqual(attempt({}).status,0);
});
