"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { parseToml, tomlEditServers } = require("../bin/samebrain.js");

const SRC = `# top comment
model = "gpt-5"   # trailing
project_doc_max_bytes = 65_536
when = 1979-05-27 07:32:00Z

[sandbox_workspace_write]
writable_roots = [
  "/home/u/work",   # comment inside array
  'C:\\Users\\me',
]

# comment that belongs to gmail
[mcp_servers.gmail]
command = "cmd"
args = ["/c", "npx", "-y", "gmail-mcp"]
startup_timeout_sec = 20.0

[mcp_servers.gmail.env]
TOKEN = "abc\\"def"
"weird key" = 'lit'

[mcp_servers.gmail.tools.send]
approval_mode = "prompt"

[mcp_servers.figma]
url = "https://mcp.figma.com/mcp"
http_headers = { "X-Region" = "us" }
desc = """
multi
[mcp_servers.fake]
line"""

[[hooks.SessionStart]]
matcher = "^compact$"

[projects.'C:\\laragon\\www\\app']
trust_level = "trusted"
`;

test("parses the TOML Codex users write", () => {
  const { data } = parseToml(SRC);
  assert.strictEqual(data.model, "gpt-5");
  assert.deepStrictEqual(data.sandbox_workspace_write.writable_roots, ["/home/u/work", "C:\\Users\\me"]);
  assert.strictEqual(data.mcp_servers.gmail.env.TOKEN, 'abc"def');
  assert.strictEqual(data.mcp_servers.gmail.env["weird key"], "lit");
  assert.strictEqual(data.mcp_servers.gmail.startup_timeout_sec.__raw, "20.0");
  assert.strictEqual(data.mcp_servers.figma.desc, "multi\n[mcp_servers.fake]\nline");
  assert.strictEqual(data.mcp_servers.fake, undefined);
  assert.strictEqual(data.projects["C:\\laragon\\www\\app"].trust_level, "trusted");
});

test("edits only the [mcp_servers.*] tables it is asked to", () => {
  const { data } = parseToml(SRC);
  const gmail = { ...data.mcp_servers.gmail, args: ["/c", "npx", "-y", "new-pkg"] };
  const out = tomlEditServers(SRC, { gmail, ctx7: { command: "npx", args: ["-y", "ctx7"], env_vars: ["A"] } }, ["figma"]);
  const q = parseToml(out).data;
  assert.deepStrictEqual(q.mcp_servers.gmail.args, ["/c", "npx", "-y", "new-pkg"]);
  assert.strictEqual(q.mcp_servers.gmail.tools.send.approval_mode, "prompt");
  assert.strictEqual(q.mcp_servers.figma, undefined);
  assert.deepStrictEqual(q.mcp_servers.ctx7.env_vars, ["A"]);
  assert.strictEqual(q.model, "gpt-5");
  assert.ok(out.includes("# comment inside array"));
  assert.ok(out.indexOf("[mcp_servers.gmail]") < out.indexOf("[[hooks.SessionStart]]"), "edited table stays in place");
});

test("keeps CRLF and rejects broken input", () => {
  const out = tomlEditServers(SRC.replace(/\n/g, "\r\n"), { x: { command: "a" } }, []);
  assert.ok(!/[^\r]\n/.test(out));
  assert.strictEqual(parseToml(out).data.mcp_servers.x.command, "a");
  assert.throws(() => parseToml('a = "unterminated\n'));
  assert.throws(() => parseToml("[bad\nx=1"));
});
