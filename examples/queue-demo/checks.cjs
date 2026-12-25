const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { summarize } = require('./summary.cjs');
const rows = require('./tasks.json');
test('six tickets', () => {
  const frozen = Object.freeze(rows.map(r => Object.freeze({...r})));
  assert.deepEqual(summarize(frozen), {total:6,queued:2,running:1,done:2,failed:1});
});
test('empty queue', () => {
  assert.deepEqual(summarize([]), {total:0,queued:0,running:0,done:0,failed:0});
});
test('repeat state', () => {
  assert.deepEqual(summarize([{id:7,state:'failed'},{id:8,state:'failed'}]), {total:2,queued:0,running:0,done:0,failed:2});
});
test('Arabic RTL page', () => {
  const html=fs.readFileSync('index.html','utf8');
  assert.match(html, /<html[^>]+dir=["']rtl["']/i);
  assert.match(html, /<html[^>]+lang=["']ar(?:-[a-z]+)?["']/i);
  assert.match(html, /[\u0620-\u064a]{3,}/);
});
