import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fullSha, rehearseRelease } from './orchestrate.mjs';

const [reviewedSha, scenario = 'pass', ...extra] = process.argv.slice(2);
const faults = [
  'approval', 'unprotected', 'wrong-ref', 'shared-database', 'stale-before-promote',
  ...['preview', 'production'].flatMap((target) =>
    ['uninitialized', 'git-linked', 'unprotected-hosting', 'automatic-routing', 'wrong-hosting-binding',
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
const log = (event, fields = {}) => console.log(JSON.stringify({
  mode: 'synthetic', checkoutSha, reviewedSha, scenario, event, ...fields,
}));

// These stand in for protected configuration and independently resolved
// connection inputs. Neither comes from a URL, secret, or the process env.
const policy = {
  preview: {
    project: 'prj_fixture', domain: 'finance-preview.invalid', hostingBinding: 'preview-ci-deploy',
    migrationTarget: 'finance_migrator@preview-db.invalid:5432/finance_preview',
    migrationBinding: 'preview-ci-migrator', runtimeTarget: 'preview-runtime',
  },
  production: {
    project: 'prj_fixture', domain: 'finance.invalid', hostingBinding: 'production-ci-deploy',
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

let productionSmoked = false;
const failed = (target, fault) => scenario === `${target}-${fault}`;
const adapter = {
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
      approvedSha: scenario === 'approval' ? otherSha : checkoutSha,
      ref: scenario === 'wrong-ref' ? 'refs/heads/feature' : 'refs/heads/main',
      protected: scenario !== 'unprotected',
    };
    log('source-evidence', source);
    return source;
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
    log('build', { target, command: target === 'preview'
      ? 'vercel build --environment=preview' : 'vercel build --prod' });
    if (failed(target, 'build')) throw new Error(`${target}:build`);
    const digest = createHash('sha256').update(`synthetic prebuilt ${target} ${sha}`).digest('hex');
    return Object.freeze({ target, sha: failed(target, 'wrong-artifact') ? otherSha : sha, digest });
  },
  test(artifact) {
    const { target, sha, digest } = artifact;
    log('qa', { target, sha, digest });
    return { target, sha, digest: failed(target, 'wrong-qa-artifact') ? '0'.repeat(64) : digest,
      passed: !failed(target, 'qa') };
  },
  migrate(target, db) {
    log('migrate', { target, command: 'python migrations/run.py' });
    return { ok: !failed(target, 'migration'), identity: db.identity };
  },
  stage(artifact, project) {
    const { target, sha, digest } = artifact;
    const id = target === 'preview' ? 'dpl_newPreview' : 'dpl_newProduction';
    log('stage', { target, id, sha, digest, command: target === 'preview'
      ? 'vercel deploy --prebuilt --environment=preview'
      : 'vercel deploy --prebuilt --prod --skip-domain' });
    const assigned = failed(target, 'auto-assigned');
    if (assigned) routes[target] = id;
    return Object.freeze({
      id, project, sha, digest, target: failed(target, 'wrong-stage') ? 'development' : target,
      ready: !failed(target, 'stage'), protected: true, assigned,
    });
  },
  smoke({ target, id, sha }) {
    log('smoke', { target, id, sha, surface: 'generated-deployment-url' });
    if (target === 'production') productionSmoked = true;
    const runtime = target === 'production' ? 'production-runtime' : 'preview-runtime';
    return {
      sha, id: failed(target, 'wrong-smoke-id') ? 'dpl_unrelated' : id,
      runtime: failed(target, 'wrong-runtime') ? 'unexpected-runtime' : runtime,
      passed: !failed(target, 'smoke'), providerDenied: !failed(target, 'provider-open'),
      appDenied: !failed(target, 'app-open'), ownerPassed: !failed(target, 'owner-denied'),
    };
  },
  alias(id, domain) {
    log('alias-preview', { id, domain, command: 'vercel alias set <staged-preview-url> <preview-domain>' });
    routes.preview = id;
    return { id: failed('preview', 'route-receipt') ? 'dpl_unrelated' : id, domain };
  },
  promote(id, domain) {
    log('promote-production', { id, domain, command: 'vercel promote <staged-production-id>' });
    routes.production = id;
    return { id: failed('production', 'route-receipt') ? 'dpl_unrelated' : id, domain };
  },
};

try {
  await rehearseRelease({ checkoutSha, reviewedSha, policy, adapter });
  log('passed', { routes });
} catch (error) {
  log('blocked', { reason: error.message, routes });
  process.exitCode = 1;
}
