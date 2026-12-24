import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [sha] = process.argv.slice(2);
const evidence = process.env.COMPOSED_RELEASE_EVIDENCE;
assert.ok(evidence && process.env.COMPOSED_RECEIPTS_SHA256);
const original = JSON.parse(readFileSync(evidence));
const scratch = mkdtempSync(join(tmpdir(), 'release-gating-'));
const prior = { preview: 'dpl_previousPreview', production: 'dpl_previousProduction' };

function run({ path = evidence, digest = process.env.COMPOSED_RECEIPTS_SHA256, scenario = 'pass' } = {}) {
  const result = spawnSync(process.execPath, ['release/rehearse.mjs', sha, scenario], {
    encoding: 'utf8', timeout: 10_000, env: {
      ...process.env, COMPOSED_RELEASE_EVIDENCE: path, COMPOSED_RECEIPTS_SHA256: digest,
    },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return {
    status: result.status,
    events: result.stdout.trim().split('\n').map(line => JSON.parse(line)),
  };
}

function reject(reason, options) {
  const { status, events } = run(options);
  assert.equal(status, 1);
  assert.deepEqual(events.at(-1).routes, prior);
  assert.equal(events.at(-1).reason, reason);
  assert.ok(events.every(({ event }) =>
    !['stage', 'smoke', 'alias-preview', 'promote-production'].includes(event)));
  console.log('Blocked before any stage with both prior routes preserved:', reason);
}

try {
  const { status, events } = run();
  assert.equal(status, 0);
  assert.equal(events.at(-1).event, 'passed');
  const artifact = events.find(event => event.event === 'verified-artifact');
  assert.equal(artifact.digest, process.env.COMPOSED_ARCHIVE_SHA256);
  assert.equal(artifact.artifactId, process.env.COMPOSED_ARTIFACT_ID);

  const stages = events.filter(event => event.event === 'stage');
  const smokes = events.filter(event => event.event === 'smoke');
  const authority = events.filter(event => event.event === 'target-authorization');
  const acceptance = events.find(event => event.event === 'preview-acceptance-evidence');
  const alias = events.find(event => event.event === 'alias-preview');
  const promotion = events.find(event => event.event === 'promote-production');
  assert.deepEqual(stages.map(event => event.target), ['preview', 'production']);
  for (const [i, stage] of stages.entries()) {
    assert.equal(stage.digest, artifact.digest);
    assert.equal(stage.smokeId, original.receipts[stage.target].smoke.id);
    assert.equal(smokes[i].id, stage.id);
    assert.equal(smokes[i].smokeId, stage.smokeId);
    assert.ok(events.indexOf(stage) > events.findLastIndex(event => event.event === 'verified-packaged-https'));
  }
  assert.equal(alias.id, smokes[0].id);
  assert.equal(acceptance.receipt.smokeId, smokes[0].smokeId);
  assert.equal(acceptance.receipt.issuer, 'ci:preview-acceptance-job');
  assert.ok(events.indexOf(alias) < events.indexOf(acceptance));
  const productionAuthority = authority.find(event => event.target === 'production');
  assert.ok(events.indexOf(acceptance) < events.indexOf(productionAuthority));
  assert.notEqual(productionAuthority.receipt.identity, authority[0].receipt.identity);
  assert.equal(promotion.id, smokes[1].id);
  assert.ok(events.indexOf(smokes[1]) < events.indexOf(promotion));
  assert.deepEqual(events.at(-1).routes, { preview: alias.id, production: promotion.id });
  for (const event of events) console.log(JSON.stringify(event));

  reject('composed:missing-evidence', { path: join(scratch, 'missing.json') });
  const mutated = join(scratch, 'altered.json');
  writeFileSync(mutated, JSON.stringify({ ...original, added: true }));
  reject('composed:evidence-digest', { path: mutated });

  // Exercise the field checks even if a trusted job pins a misissued receipt bundle.
  for (const [reason, change] of [
    ['artifact', facts => { facts.artifact.runId = '999.1'; }],
    ['artifact', facts => { facts.artifact.digest = '0'.repeat(64); }],
    ['artifact', facts => { facts.artifact.targets.reverse(); }],
    ['preview:database', facts => { facts.receipts.preview.database.ok = false; }],
    ['preview:database', facts => { facts.receipts.preview.database.serverVersion = '180007'; }],
    ['preview:database', facts => { facts.receipts.preview.database.database = 'easywind_release_production'; }],
    ['production:database', facts => { delete facts.receipts.production.database; }],
    ['preview:https-smoke', facts => { facts.receipts.preview.smoke.target = 'production'; }],
    ['production:https-smoke', facts => { facts.receipts.production.smoke.passed = false; }],
    ['production:https-smoke', facts => { facts.receipts.production.smoke.databaseId = facts.receipts.preview.database.id; }],
  ]) {
    const facts = structuredClone(original);
    change(facts);
    const bytes = JSON.stringify(facts);
    writeFileSync(mutated, bytes);
    reject('composed:' + reason, {
      path: mutated, digest: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  for (const scenario of ['preview-acceptance-missing', 'preview-acceptance-replayed',
    'production-cross-authority', 'production-wrong-smoke-id']) {
    const refused = run({ scenario });
    assert.equal(refused.status, 1);
    assert.equal(refused.events.at(-1).routes.production, prior.production);
    assert.ok(refused.events.every(event => event.event !== 'promote-production'));
    if (scenario.startsWith('preview-acceptance')) {
      assert.ok(refused.events.every(event => event.target !== 'production' ||
        event.event.startsWith('verified-')));
    }
    console.log('Blocked with the prior Production route preserved:', scenario);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
