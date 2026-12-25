"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {sandbox,project,read,write}=require("./helpers");

function setup(t) {
  const s=sandbox(), a=project(s.home,"a"), b=project(s.home,"b");
  t.after(()=>fs.rmSync(s.home,{recursive:true,force:true}));
  const run=(cwd,...args)=>{
    const r=s.run(args,{cwd});
    assert.equal(r.code,0,r.err);
    return JSON.parse(r.out);
  };
  const on=()=>run(s.home,"router","--global","on","--included","fable,opus,astra","--auto");
  return {s,a,b,run,on};
}
test("global defaults apply to old and new projects, with no task or consent copied",t=>{
  const {s,a,b,run,on}=setup(t);
  assert.equal(run(a,"router").auto,false);
  const job=run(a,"route","Review code");
  assert.equal(job.state,"blocked");
  on();
  assert.equal(run(a,"router").auto,true);
  assert.equal(run(a,"jobs",job.id).state,"queued");
  assert.equal(run(b,"router").scope,"inherited");
  assert.equal(run(project(s.home,"future"),"router").auto,true);
  assert.equal(run(a,"router","off").auto,false);
  assert.equal(run(b,"router").auto,true);
  assert.equal(run(a,"router").scope,"project");
  run(a,"router","inherit");
  assert.equal(run(a,"router").auto,true);
  run(s.home,"router","--global","off");
  assert.equal(run(a,"jobs",job.id).state,"blocked");
  assert.equal(run(b,"router").auto,false);
  assert.deepEqual(run(b,"jobs"),[]);
  assert.equal(read(s.home,"claude-calls.txt"),"");
});
test("all three session hooks and installed coordinator instructions cover automatic routing",t=>{
  const {s,a,run,on}=setup(t);
  assert.equal(s.run(["install","--no-mcp","--no-cloud","--no-open"]).code,0);
  on();
  for (const [tool,file] of [["claude",".claude/CLAUDE.md"],["codex",".codex/AGENTS.md"],["cursor",".cursor/rules/samebrain-routing.mdc"]]) {
    assert.match(read(s.home,file),/route --stdin/);
    const hook=()=>s.hook("session-start",tool,{cwd:a,session_id:tool,source:"compact"}).out;
    assert.match(hook(),/SAMEBRAIN_AUTO/);
    assert.match(hook(),/route --stdin/);
    run(a,"router","off");
    assert.doesNotMatch(hook(),/SAMEBRAIN_AUTO/);
    run(a,"router","inherit");
  }
  write(s.home,".cursor/rules/samebrain-routing.mdc","custom\n");
  s.run(["install","--no-open"]);
  s.run(["uninstall"]);
  assert.equal(read(s.home,".cursor/rules/samebrain-routing.mdc"),"custom\n");
});
test("a child cannot recursively submit or turn on automatic routing",t=>{
  const {s,a,run,on}=setup(t);
  on();
  const env={SAMEBRAIN_WORKER:"1"};
  for (const cmd of [["run","--included-only","fix it"],["route","fix it"],["router","off"]])
    assert.match(s.run(cmd,{cwd:a,env}).err,/nested routing/);
  assert.deepEqual(JSON.parse(s.run(["hook","session-start","--tool","codex"],{cwd:a,env,input:"{}"}).out),{});
  assert.deepEqual(run(a,"jobs"),[]);
  assert.ok(run(a,"router").auto);
});
test("damaged global defaults cannot trigger work",t=>{
  const {s,a}=setup(t);
  write(s.home,".samebrain/state/router-defaults.json","{");
  assert.match(s.run(["route","implement a function"],{cwd:a}).err,/unreadable/);
  assert.equal(read(s.home,"claude-calls.txt"),"");
});
