import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readBoundaries } from './boundaries.mjs';
import { fullSha, rehearseRelease } from './orchestrate.mjs';

const [reviewedSha, scenario = 'pass', ...extra] = process.argv.slice(2);
const faults = [
  'approval', 'unprotected', 'wrong-ref', 'shared-database', 'stale-before-promote',
  'shared-authority', 'production-cross-authority', 'production-revoked-before-promote',
  'preview-acceptance-missing', 'preview-acceptance-stale', 'preview-acceptance-mismatch',
  'preview-acceptance-wrong-artifact', 'preview-acceptance-failed',
  'preview-acceptance-cross-target', 'preview-acceptance-untrusted', 'preview-acceptance-replayed',
  ...['preview', 'production'].flatMap((target) =>
    ['missing-authority', 'stale-authority', 'denied-authority', 'wrong-authority',
      'uninitialized', 'git-linked', 'unprotected-hosting', 'automatic-routing', 'wrong-hosting-binding',
      'wrong-db', 'wrong-binding', 'build', 'wrong-artifact', 'qa', 'wrong-qa-artifact',
      'migration', 'stage', 'wrong-stage', 'auto-assigned', 'smoke', 'wrong-runtime',
      'wrong-smoke-id', 'app-open', 'provider-open', 'owner-denied', 'route-receipt']
      .map((fault) => `${target}-${fault}`)),
];

if (!fullSha.test(reviewedSha) || extra.length || !['pass', ...faults].includes(scenario)) {
  console.error('Usage: node release/rehearse.mjs <full checkout SHA> [synthetic scenario]');
  process.exit(2);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const checkoutSha = git('rev-parse', 'HEAD');
const lock = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'per-116-rehearsal.lock');
const otherSha = checkoutSha === '0'.repeat(40) ? '1'.repeat(40) : '0'.repeat(40);
const evidencePath = process.env.COMPOSED_RELEASE_EVIDENCE;
const runId = evidencePath ? process.env.COMPOSED_RELEASE_RUN : randomUUID();
let boundaries;
const log = (event, fields = {}) => console.log(JSON.stringify({
  mode: evidencePath ? 'synthetic-provider-with-local-verification' : 'synthetic', checkoutSha, reviewedSha, scenario, runId, event, ...fields,
}));

// These stand in for protected configuration and independently resolved
// connection inputs. Neither comes from a URL, secret, or the process env.
const policy = {
  preview: {
    project: 'prj_fixture', domain: 'finance-preview.invalid', hostingBinding: 'preview-ci-deploy',
    authority: 'ci:preview-environment', acceptanceIssuer: 'ci:preview-acceptance-job',
    migrationTarget: 'finance_migrator@preview-db.invalid:5432/finance_preview',
    migrationBinding: 'preview-ci-migrator', runtimeTarget: 'preview-runtime',
  },
  production: {
    project: 'prj_fixture', domain: 'finance.invalid', hostingBinding: 'production-ci-deploy',
    authority: 'ci:production-environment',
    migrationTarget: 'finance_migrator@production-db.invalid:5432/finance_production',
    migrationBinding: 'production-ci-migrator', runtimeTarget: 'production-runtime',
  },
};
const connections = {
  preview: {
    identity: 'finance_migrator@preview-db.invalid:5432/finance_preview',
    binding: 'preview-ci-migrator', directTls: true,
  },
  production: {
    identity: 'finance_migrator@production-db.invalid:5432/finance_production',
    binding: 'production-ci-migrator', directTls: true,
  },
};
const routes = { preview: 'dpl_previousPreview', production: 'dpl_previousProduction' };
if (scenario === 'shared-database') policy.production.migrationTarget = policy.preview.migrationTarget;
if (scenario === 'shared-authority') policy.production.authority = policy.preview.authority;

const authorizations = {
  preview: Object.freeze({ target: 'preview', identity: 'ci:preview-environment',
    sha: checkoutSha, runId, granted: true }),
  production: Object.freeze({ target: 'production', identity: 'ci:production-environment',
    sha: checkoutSha, runId, granted: true }),
};
const previewEvidence = {};
let productionSmoked = false;
const failed = (target, fault) => scenario === `${target}-${fault}`;
const adapter = {
  verifyBoundaries() {
    if (!evidencePath) return;
    boundaries = readBoundaries(evidencePath, {
      sha: checkoutSha, runId, digest: process.env.COMPOSED_ARCHIVE_SHA256,
      manifest: process.env.COMPOSED_MANIFEST_SHA256, artifactId: process.env.COMPOSED_ARTIFACT_ID,
      receiptsHash: process.env.COMPOSED_RECEIPTS_SHA256,
    });
    const { sha, digest, manifest, artifactId, targets } = boundaries.artifact;
    log('verified-artifact', { sha, digest, manifest, artifactId, targets });
    for (const target of boundaries.artifact.targets) {
      const { database, smoke } = boundaries.receipts[target];
      log('verified-managed-postgresql', { target, id: database.id, version: database.serverVersion,
        tls: database.tls, ok: database.ok, database: database.database, digest: database.digest,
        coreReceipt: database.coreReceipt, scopedReceipt: database.scopedReceipt });
      log('verified-packaged-https', { target, id: smoke.id, databaseId: smoke.databaseId,
        chromium: smoke.chromium, passed: smoke.passed, digest: smoke.digest });
    }
  },
  async withReleaseLock(run) {
    try {
      await mkdir(lock);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('release-lock-busy');
      throw new Error('release-lock-unavailable');
    }
    log('lock-acquired');
    try {
      await run();
    } finally {
      await rmdir(lock);
      log('lock-released');
    }
  },
  source() {
    const source = {
      mainSha: scenario === 'stale-before-promote' && productionSmoked ? otherSha : checkoutSha,
      independentReviewSha: scenario === 'approval' ? otherSha : checkoutSha,
      ref: scenario === 'wrong-ref' ? 'refs/heads/feature' : 'refs/heads/main',
      protected: scenario !== 'unprotected',
    };
    log('source-evidence', source);
    return source;
  },
  authorization(target) {
    const receipt = scenario === 'production-cross-authority' && target === 'production'
      ? authorizations.preview : authorizations[target];
    const revoked = failed(target, 'revoked-before-promote') && productionSmoked;
    const resolution = failed(target, 'missing-authority') ? undefined : Object.freeze({
      ...receipt,
      identity: failed(target, 'wrong-authority') ? 'ci:untrusted' : receipt.identity,
      sha: failed(target, 'stale-authority') ? otherSha : receipt.sha,
      granted: receipt.granted && !revoked && !failed(target, 'denied-authority'),
    });
    log('target-authorization', { target, receipt: resolution });
    return resolution;
  },
  previewAcceptance() {
    // The fixed CI fixture reconstructs the receipt from its own observations
    // of stage, smoke and alias. The release cannot supply acceptance fields.
    const { deployment, smoke, alias } = previewEvidence;
    const receipt = deployment && smoke && alias && scenario !== 'preview-acceptance-missing'
      ? Object.freeze({
        runId: scenario === 'preview-acceptance-replayed' ? 'previous-run' : runId,
        target: scenario === 'preview-acceptance-cross-target' ? 'production' : deployment.target,
        issuer: scenario === 'preview-acceptance-untrusted' ? 'ci:untrusted' : 'ci:preview-acceptance-job',
        sha: scenario === 'preview-acceptance-stale' ? otherSha : deployment.sha,
        id: scenario === 'preview-acceptance-mismatch' ? 'dpl_unrelated' : deployment.id,
        digest: scenario === 'preview-acceptance-wrong-artifact' ? '0'.repeat(64) : deployment.digest,
        project: deployment.project,
        domain: alias.domain,
        ...(deployment.smokeId ? { smokeId: deployment.smokeId } : {}),
        accepted: deployment.ready && deployment.protected && smoke.passed &&
          smoke.providerDenied && smoke.appDenied && smoke.ownerPassed &&
          smoke.runtime === 'preview-runtime' && smoke.sha === deployment.sha &&
          smoke.id === deployment.id && smoke.receiptId === deployment.smokeId && alias.id === deployment.id &&
          routes.preview === deployment.id && scenario !== 'preview-acceptance-failed',
      }) : undefined;
    log('preview-acceptance-evidence', { receipt });
    return receipt;
  },
  hosting(target) {
    log('inspect-hosting', { target });
    return {
      project: 'prj_fixture', initialized: !failed(target, 'uninitialized'),
      gitUnlinked: !failed(target, 'git-linked'),
      allDeploymentsProtected: !failed(target, 'unprotected-hosting'),
      manualRouting: !failed(target, 'automatic-routing'),
      binding: failed(target, 'wrong-hosting-binding') ? 'unexpected-binding' : `${target}-ci-deploy`,
    };
  },
  migrationTarget(target) {
    log('inspect-migration-target', { target });
    const db = { ...connections[target] };
    if (failed(target, 'wrong-db')) db.identity = connections[target === 'preview' ? 'production' : 'preview'].identity;
    if (failed(target, 'wrong-binding')) db.binding = 'unexpected-binding';
    return db;
  },
  build(target, sha) {
    if (boundaries) {
      const proof = boundaries.receipts[target];
      return Object.freeze({ target, sha: proof.database.sha, digest: proof.database.digest,
        artifactId: proof.database.artifactId, databaseId: proof.database.id, smokeId: proof.smoke.id });
    }
    log('build', { target, command: target === 'preview'
      ? 'vercel build --environment=preview' : 'vercel build --prod' });
    if (failed(target, 'build')) throw new Error(`${target}:build`);
    const digest = createHash('sha256').update(`synthetic prebuilt ${target} ${sha}`).digest('hex');
    return Object.freeze({ target, sha: failed(target, 'wrong-artifact') ? otherSha : sha, digest });
  },
  test(artifact) {
    const { target, sha, digest } = artifact;
    const verified = boundaries?.receipts[target];
    log('qa', { target, sha, digest, smokeId: verified?.smoke.id });
    if (verified) return verified.smoke;
    return { target, sha, digest: failed(target, 'wrong-qa-artifact') ? '0'.repeat(64) : digest,
      passed: !failed(target, 'qa') };
  },
  migrate(target, db) {
    if (boundaries) {
      const { database } = boundaries.receipts[target];
      log('verify-installed-database', { target, id: database.id, coreReceipt: database.coreReceipt,
        scopedReceipt: database.scopedReceipt });
      return { ok: database.ok, identity: db.identity };
    }
    log('migrate', { target, command: 'python migrations/run.py' });
    return { ok: !failed(target, 'migration'), identity: db.identity };
  },
  stage(artifact, project) {
    const { target, sha, digest } = artifact;
    const id = artifact.smokeId ? 'dpl_' + target + artifact.smokeId
      : target === 'preview' ? 'dpl_newPreview' : 'dpl_newProduction';
    log('stage', { target, id, sha, digest, smokeId: artifact.smokeId, command: target === 'preview'
      ? 'vercel deploy --prebuilt --environment=preview'
      : 'vercel deploy --prebuilt --prod --skip-domain' });
    const assigned = failed(target, 'auto-assigned');
    if (assigned) routes[target] = id;
    const receipt = Object.freeze({
      id, project, sha, digest, target: failed(target, 'wrong-stage') ? 'development' : target,
      ready: !failed(target, 'stage'), protected: true, assigned,
      ...(artifact.smokeId ? { smokeId: artifact.smokeId } : {}),
    });
    if (target === 'preview') previewEvidence.deployment = receipt;
    return receipt;
  },
  smoke({ target, id, sha, digest, smokeId }) {
    const verified = boundaries?.receipts[target].smoke;
    log('smoke', { target, id, sha, smokeId, surface: verified
      ? 'simulated-deployment-bound-to-verified-local-https' : 'generated-deployment-url' });
    if (target === 'production') productionSmoked = true;
    const runtime = target === 'production' ? 'production-runtime' : 'preview-runtime';
    const receipt = Object.freeze({
      sha, id: failed(target, 'wrong-smoke-id') ? 'dpl_unrelated' : id, receiptId: verified?.id,
      runtime: failed(target, 'wrong-runtime') ? 'unexpected-runtime' : runtime,
      passed: (!boundaries || verified?.id === smokeId && verified.digest === digest &&
        verified.sha === sha && verified.passed) && !failed(target, 'smoke'),
      providerDenied: !failed(target, 'provider-open'),
      appDenied: (verified?.appDenied ?? true) && !failed(target, 'app-open'),
      ownerPassed: (verified?.ownerPassed ?? true) && !failed(target, 'owner-denied'),
    });
    if (target === 'preview') previewEvidence.smoke = receipt;
    return receipt;
  },
  alias(id, domain) {
    log('alias-preview', { id, domain, command: 'vercel alias set <staged-preview-url> <preview-domain>' });
    routes.preview = id;
    previewEvidence.alias = Object.freeze({
      id: failed('preview', 'route-receipt') ? 'dpl_unrelated' : id, domain,
    });
    return previewEvidence.alias;
  },
  promote(id, domain) {
    log('promote-production', { id, domain, command: 'vercel promote <staged-production-id>' });
    routes.production = id;
    return { id: failed('production', 'route-receipt') ? 'dpl_unrelated' : id, domain };
  },
};

try {
  await rehearseRelease({ checkoutSha, reviewedSha, runId, policy, adapter });
  log('passed', { routes });
} catch (error) {
  log('blocked', { reason: error.message, routes });
  process.exitCode = 1;
}
