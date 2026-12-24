// The adapters supply evidence. This module owns the order and rejects mismatches.
export const fullSha = /^[0-9a-f]{40}$/;

export async function rehearseRelease({ checkoutSha, reviewedSha, runId, policy, adapter }) {
  function require(condition, code) {
    if (!condition) throw new Error(code);
  }

  async function verifySource() {
    const source = await adapter.source();
    require(fullSha.test(reviewedSha) && checkoutSha === reviewedSha &&
      source.mainSha === reviewedSha && source.independentReviewSha === reviewedSha &&
      source.ref === 'refs/heads/main' && source.protected === true, 'source');
  }

  async function verifyAuthorization(target) {
    const authority = await adapter.authorization(target);
    require(authority?.granted === true && authority.target === target &&
      authority.identity === policy[target].authority && authority.sha === reviewedSha &&
      authority.runId === runId, `${target}:authority`);
  }

  async function releaseTarget(target) {
    const expected = policy[target];
    await verifyAuthorization(target);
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

    await verifyAuthorization(target);
    await verifySource();
    const migration = await adapter.migrate(target, db);
    require(migration.ok === true && migration.identity === expected.migrationTarget,
      `${target}:migration`);

    const deployment = await adapter.stage(artifact, expected.project);
    require(deployment.ready === true && deployment.protected === true &&
      deployment.assigned === false && deployment.target === target &&
      deployment.project === expected.project && deployment.sha === reviewedSha &&
      deployment.digest === artifact.digest && deployment.smokeId === artifact.smokeId && /^dpl_[a-zA-Z0-9]+$/.test(deployment.id),
    `${target}:stage`);

    const smoke = await adapter.smoke(deployment);
    require(smoke.passed === true && smoke.id === deployment.id &&
      smoke.sha === reviewedSha && smoke.receiptId === artifact.smokeId && smoke.runtime === expected.runtimeTarget &&
      smoke.providerDenied === true && smoke.appDenied === true &&
      smoke.ownerPassed === true, `${target}:smoke`);

    await verifyAuthorization(target);
    await verifySource();
    const published = target === 'preview'
      ? await adapter.alias(deployment.id, expected.domain)
      : await adapter.promote(deployment.id, expected.domain);
    require(published.id === deployment.id && published.domain === expected.domain,
      `${target}:routing`);
    return Object.freeze({
      id: deployment.id, digest: artifact.digest, smokeId: artifact.smokeId,
      project: expected.project, domain: expected.domain,
    });
  }

  async function verifyPreviewAcceptance(preview) {
    const receipt = await adapter.previewAcceptance();
    require(receipt?.accepted === true && receipt.target === 'preview' &&
      receipt.issuer === policy.preview.acceptanceIssuer && receipt.runId === runId &&
      receipt.sha === reviewedSha && receipt.id === preview.id && receipt.digest === preview.digest &&
      receipt.project === preview.project && receipt.domain === preview.domain && receipt.smokeId === preview.smokeId,
    'production:preview-acceptance');
  }

  await adapter.withReleaseLock(async () => {
    await verifySource();
    const isolatedBindings = ['authority', 'hostingBinding', 'migrationTarget',
      'migrationBinding', 'runtimeTarget', 'domain'];
    require(runId && policy.preview.acceptanceIssuer && isolatedBindings.every(
      (key) => policy.preview[key] && policy.production[key] &&
        policy.preview[key] !== policy.production[key]), 'isolation');
    await adapter.verifyBoundaries?.();
    const preview = await releaseTarget('preview');
    await verifyPreviewAcceptance(preview);
    await verifySource();
    await releaseTarget('production');
  });
}
