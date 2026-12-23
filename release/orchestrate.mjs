// The adapters supply evidence. This module owns the order and rejects mismatches.
export const fullSha = /^[0-9a-f]{40}$/;

export async function rehearseRelease({ checkoutSha, reviewedSha, policy, adapter }) {
  function require(condition, code) {
    if (!condition) throw new Error(code);
  }

  async function verifySource() {
    const source = await adapter.source();
    require(fullSha.test(reviewedSha) && checkoutSha === reviewedSha &&
      source.mainSha === reviewedSha && source.approvedSha === reviewedSha &&
      source.ref === 'refs/heads/main' && source.protected === true, 'source');
  }

  async function releaseTarget(target) {
    const expected = policy[target];
    const hosting = await adapter.hosting(target);
    require(hosting.project === expected.project && hosting.initialized === true &&
      hosting.gitUnlinked === true && hosting.allDeploymentsProtected === true &&
      hosting.manualRouting === true && hosting.binding === expected.hostingBinding,
      `${target}:hosting`);
    const db = await adapter.migrationTarget(target);
    require(db.identity === expected.migrationTarget &&
      db.binding === expected.migrationBinding && db.directTls === true,
    `${target}:migration-target`);

    const artifact = await adapter.build(target, reviewedSha);
    require(artifact.sha === reviewedSha && artifact.target === target &&
      /^[0-9a-f]{64}$/.test(artifact.digest), `${target}:artifact`);
    const qa = await adapter.test(artifact);
    require(qa.passed === true && qa.digest === artifact.digest &&
      qa.sha === reviewedSha && qa.target === target, `${target}:qa`);

    await verifySource();
    const migration = await adapter.migrate(target, db);
    require(migration.ok === true && migration.identity === expected.migrationTarget,
      `${target}:migration`);

    const deployment = await adapter.stage(artifact, expected.project);
    require(deployment.ready === true && deployment.protected === true &&
      deployment.assigned === false && deployment.target === target &&
      deployment.project === expected.project && deployment.sha === reviewedSha &&
      deployment.digest === artifact.digest && /^dpl_[a-zA-Z0-9]+$/.test(deployment.id),
    `${target}:stage`);

    const smoke = await adapter.smoke(deployment);
    require(smoke.passed === true && smoke.id === deployment.id &&
      smoke.sha === reviewedSha && smoke.runtime === expected.runtimeTarget &&
      smoke.providerDenied === true && smoke.appDenied === true &&
      smoke.ownerPassed === true, `${target}:smoke`);

    await verifySource();
    const published = target === 'preview'
      ? await adapter.alias(deployment.id, expected.domain)
      : await adapter.promote(deployment.id, expected.domain);
    require(published.id === deployment.id && published.domain === expected.domain,
      `${target}:routing`);
  }

  await adapter.withReleaseLock(async () => {
    await verifySource();
    require(['hostingBinding', 'migrationTarget', 'migrationBinding', 'runtimeTarget', 'domain'].every(
      (key) => policy.preview[key] && policy.production[key] &&
        policy.preview[key] !== policy.production[key]), 'isolation');
    await releaseTarget('preview');
    await releaseTarget('production');
  });
}
