const test = require('node:test');
const assert = require('node:assert/strict');
const { build, scripts } = require('../package.json');
const original = structuredClone(build);
const staged = require('./stage-updates.cjs');

test('staging changes only the feed repository and output folder', () => {
  const expected = structuredClone(original);
  expected.publish[0].repo = 'herzallah-releases';
  expected.directories.output = 'out/update-staging';
  assert.deepEqual(staged, expected);
  assert.deepEqual(build, original);
  assert.notEqual(staged.directories.output, build.directories.output);
  assert.equal(staged.publish[0].owner, 'mmashharawi2021-cell');
});

test('staging packages locally without invoking a release command', () => {
  assert.match(scripts['stage:updates'], /--config scripts\/stage-updates\.cjs --publish never$/);
  assert.doesNotMatch(scripts['stage:updates'], /release:github|--publish always/);
});
