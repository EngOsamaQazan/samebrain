"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { sandbox, write, json, read } = require("./helpers");
const { parseClaudeList, parseToml } = require("../bin/samebrain.js");

const LIST = [
  "claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 (HTTP) - ✓ Connected",
  "claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp (HTTP) - ✓ Connected",
  "claude.ai Canva: https://mcp.canva.com/mcp (HTTP) - ✓ Connected",
  "claude.ai Booking.com: https://demandapi-mcp.booking.com/v1/mcp/1 (HTTP) - √ Connected",
  "claude.ai Graphify: https://api.graphify.com/mcp (HTTP) - ! Needs authentication",
].join("\n") + "\n";

test("parses claude mcp list, including connectors that only work inside claude.ai", () => {
  const l = parseClaudeList("Checking MCP server health…\n\n" + LIST + "local: npx x - ✓ Connected\n");
  assert.deepStrictEqual(l.map((x) => x.slug), ["gmail", "claude-docs", "canva", "booking-com", "graphify"]);
  assert.deepStrictEqual(l.filter((x) => x.hosted).map((x) => x.slug), ["gmail", "claude-docs"]);
});

test("connectors reach Cursor and Codex but are never written into Claude Code", () => {
  const s = sandbox(); fs.writeFileSync(s.listFile, LIST);
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{"own":{"command":"x"}}}');
  s.run(["mcp", "sync"]);
  s.run(["mcp", "exclude", "graphify"]);
  const out = s.run(["cloud", "refresh"]).out;
  assert.match(out, /\+ canva → cursor, codex \(from claude\.ai\)/);
  const cur = json(s.home, ".cursor/mcp.json").mcpServers;
  assert.ok(cur.canva && cur["booking-com"]);
  assert.ok(!cur.gmail && !cur["claude-docs"], "sign-in bound to claude.ai");
  assert.ok(!cur.graphify, "excluded");
  assert.ok(!json(s.home, ".claude.json").mcpServers.canva, "Claude Code already has it natively");
  assert.ok(parseToml(read(s.home, ".codex/config.toml")).data.mcp_servers.canva);
});

test("a connector removed on claude.ai is removed from the tools; an empty list is not trusted", () => {
  const s = sandbox(); fs.writeFileSync(s.listFile, LIST);
  write(s.home, ".cursor/mcp.json", '{"mcpServers":{"own":{"command":"x"}}}');
  s.run(["mcp", "sync"]); s.run(["cloud", "refresh"]);
  fs.writeFileSync(s.listFile, LIST.split("\n").filter((l) => !l.includes("Canva")).join("\n"));
  s.run(["cloud", "refresh"]);
  assert.ok(!json(s.home, ".cursor/mcp.json").mcpServers.canva);
  fs.writeFileSync(s.listFile, "");
  assert.match(s.run(["cloud", "refresh"]).out, /kept the previous list/);
  assert.ok(json(s.home, ".cursor/mcp.json").mcpServers["booking-com"]);
});

test("cloud push publishes a remote server and hands it to the connector", () => {
  const s = sandbox();
  write(s.home, ".cursor/mcp.json", JSON.stringify({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" }, local: { command: "node", args: ["x.js"] } } }));
  s.run(["mcp", "sync"]);
  assert.ok(json(s.home, ".claude.json").mcpServers.linear);
  const out = s.run(["cloud", "push", "linear"]).out;
  assert.match(out, /now a claude\.ai connector/);
  assert.ok(!json(s.home, ".claude.json").mcpServers.linear, "local copy removed so it does not hide the connector");
  s.run(["mcp", "sync"]);
  assert.ok(json(s.home, ".cursor/mcp.json").mcpServers.linear, "not deleted from the other tools");
  assert.match(s.run(["cloud", "push", "--dry-run"]).out, /local: local \(stdio\) server/);
});
