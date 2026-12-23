import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const otherSha = sha === '0'.repeat(40) ? '1'.repeat(40) : '0'.repeat(40);
const previous = { preview: 'dpl_previousPreview', production: 'dpl_previousProduction' };

function run(scenario, reviewedSha = sha) {
  const result = spawnSync(process.execPath, ['release/rehearse.mjs', reviewedSha, scenario], {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  const trace = result.stdout.trim().split('\n').map(JSON.parse);
  for (const entry of trace) {
    assert.equal(entry.mode, 'synthetic');
    assert.equal(entry.checkoutSha, sha);
    assert.equal(entry.reviewedSha, reviewedSha);
    assert.equal(entry.scenario, scenario);
  }
  return { status: result.status, trace, result: trace.at(-1) };
}

test('a release tests each build and publishes only its exact staged deployment', () => {
  const rehearsal = run('pass');
  assert.equal(rehearsal.status, 0);
  assert.equal(rehearsal.result.event, 'passed');
  assert.deepEqual(rehearsal.result.routes, {
    preview: 'dpl_newPreview', production: 'dpl_newProduction',
  });
  assert.deepEqual(rehearsal.trace.map(({ event }) => event), [
    'lock-acquired', 'source-evidence',
    'inspect-hosting', 'inspect-migration-target', 'build', 'qa', 'source-evidence', 'migrate', 'stage', 'smoke',
    'source-evidence', 'alias-preview',
    'inspect-hosting', 'inspect-migration-target', 'build', 'qa', 'source-evidence', 'migrate', 'stage', 'smoke',
    'source-evidence', 'promote-production', 'lock-released', 'passed',
  ]);
  const builds = [];
  for (const [target, publication, stageCommand] of [
    ['preview', 'alias-preview', 'vercel deploy --prebuilt --environment=preview'],
    ['production', 'promote-production', 'vercel deploy --prebuilt --prod --skip-domain'],
  ]) {
    const receipt = rehearsal.trace.find(({ event, target: lane }) => event === 'qa' && lane === target);
    const staged = rehearsal.trace.find(({ event, target: lane }) => event === 'stage' && lane === target);
    const smoke = rehearsal.trace.find(({ event, target: lane }) => event === 'smoke' && lane === target);
    const publish = rehearsal.trace.find(({ event }) => event === publication);
    assert.equal(staged.command, stageCommand);
    assert.equal(staged.sha, sha);
    assert.equal(staged.digest, receipt.digest);
    assert.equal(smoke.id, staged.id);
    assert.equal(publish.id, smoke.id);
    builds.push(staged.digest);
  }
  assert.notEqual(...builds);
});

for (const [scenario, reason, reviewedSha] of [
  ['pass', 'source', otherSha], ['approval', 'source'], ['unprotected', 'source'],
  ['wrong-ref', 'source'], ['shared-database', 'isolation'],
]) {
  test(`${scenario === 'pass' ? 'checkout SHA mismatch' : scenario} blocks before build`, () => {
    const rehearsal = run(scenario, reviewedSha);
    assert.equal(rehearsal.status, 1);
    assert.equal(rehearsal.result.event, 'blocked');
    assert.equal(rehearsal.result.reason, reason);
    assert.deepEqual(rehearsal.trace.map(({ event }) => event), [
      'lock-acquired', 'source-evidence', 'lock-released', 'blocked',
    ]);
    assert.deepEqual(rehearsal.result.routes, previous);
  });
}

const gates = ['inspect-migration-target', 'build', 'qa', 'migrate', 'stage', 'smoke'];
for (const target of ['preview', 'production']) {
  for (const [fault, reason, last] of [
    ['uninitialized', 'hosting', -1], ['git-linked', 'hosting', -1],
    ['unprotected-hosting', 'hosting', -1], ['automatic-routing', 'hosting', -1],
    ['wrong-hosting-binding', 'hosting', -1],
    ['wrong-db', 'migration-target', 0], ['wrong-binding', 'migration-target', 0],
    ['build', 'build', 1], ['wrong-artifact', 'artifact', 1],
    ['qa', 'qa', 2], ['wrong-qa-artifact', 'qa', 2], ['migration', 'migration', 3],
    ['stage', 'stage', 4], ['wrong-stage', 'stage', 4], ['auto-assigned', 'stage', 4],
    ['smoke', 'smoke', 5], ['wrong-runtime', 'smoke', 5], ['wrong-smoke-id', 'smoke', 5],
    ['app-open', 'smoke', 5], ['provider-open', 'smoke', 5], ['owner-denied', 'smoke', 5],
  ]) {
    test(`${target}: ${fault} stops the release before its routing command`, () => {
      const rehearsal = run(`${target}-${fault}`);
      assert.equal(rehearsal.status, 1);
      assert.equal(rehearsal.result.event, 'blocked');
      assert.equal(rehearsal.result.reason, `${target}:${reason}`);
      assert.deepEqual(rehearsal.trace.filter((entry) => entry.target === target)
        .map(({ event }) => event), ['inspect-hosting', ...gates.slice(0, last + 1)]);
      assert.equal(rehearsal.trace.some(({ event }) => event === 'promote-production'), false);
      assert.equal(rehearsal.trace.some(({ event }) => event === 'alias-preview'), target === 'production');
      assert.deepEqual(rehearsal.result.routes, {
        preview: target === 'production' || fault === 'auto-assigned' ? 'dpl_newPreview' : previous.preview,
        production: target === 'production' && fault === 'auto-assigned'
          ? 'dpl_newProduction' : previous.production,
      });
      assert.equal(rehearsal.trace.at(-2).event, 'lock-released');
    });
  }
}

test('a change to main after the production smoke prevents promotion', () => {
  const rehearsal = run('stale-before-promote');
  assert.equal(rehearsal.status, 1);
  assert.equal(rehearsal.result.reason, 'source');
  assert.deepEqual(rehearsal.trace.slice(-4).map(({ event }) => event), [
    'smoke', 'source-evidence', 'lock-released', 'blocked',
  ]);
  assert.equal(rehearsal.result.routes.production, previous.production);
});

test('an incorrect publish receipt stops the release without retrying publication', () => {
  for (const [target, event] of [['preview', 'alias-preview'], ['production', 'promote-production']]) {
    const rehearsal = run(`${target}-route-receipt`);
    assert.equal(rehearsal.status, 1);
    assert.equal(rehearsal.result.reason, `${target}:routing`);
    assert.deepEqual(rehearsal.trace.slice(-3).map((entry) => entry.event), [event, 'lock-released', 'blocked']);
    assert.equal(rehearsal.trace.filter((entry) => entry.event === event).length, 1);
  }
});

test('a runner cannot proceed or release a lock held by another runner', () => {
  const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8' }).trim();
  const lock = join(gitDir, 'per-116-rehearsal.lock');
  mkdirSync(lock);
  try {
    const rehearsal = run('pass');
    assert.equal(rehearsal.status, 1);
    assert.equal(rehearsal.result.reason, 'release-lock-busy');
    assert.deepEqual(rehearsal.trace.map(({ event }) => event), ['blocked']);
    assert.deepEqual(rehearsal.result.routes, previous);
  } finally {
    rmdirSync(lock);
  }
  assert.equal(run('pass').status, 0);
});

test('the CLI rejects unknown scenarios and extra arguments', () => {
  for (const args of [[sha, 'live'], [sha, 'pass', 'extra'], ['abcdef1']]) {
    const result = spawnSync(process.execPath, ['release/rehearse.mjs', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^Usage:/);
    assert.equal(result.stdout, '');
  }
});
