import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const targets = ['preview', 'production'];
const sha256 = /^[0-9a-f]{64}$/;
const receiptId = /^[0-9a-f]{32}$/;

export function readBoundaries(path, expected) {
  function require(condition, reason) {
    if (!condition) throw new Error('composed:' + reason);
  }

  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new Error('composed:missing-evidence');
  }
  require(createHash('sha256').update(bytes).digest('hex') === expected.receiptsHash, 'evidence-digest');
  let facts;
  try {
    facts = JSON.parse(bytes);
  } catch {
    throw new Error('composed:invalid-evidence');
  }

  function matchesBuild(receipt) {
    return receipt?.sha === expected.sha && receipt.runId === expected.runId &&
      receipt.digest === expected.digest && receipt.manifest === expected.manifest &&
      receipt.artifactId === expected.artifactId;
  }

  const artifact = facts?.artifact;
  require(/^[1-9][0-9]*\.[1-9][0-9]*$/.test(expected.runId) &&
    sha256.test(expected.digest) && sha256.test(expected.manifest) &&
    /^[1-9][0-9]*$/.test(expected.artifactId) && matchesBuild(artifact) &&
    Array.isArray(artifact.targets) && artifact.targets.length === targets.length &&
    targets.every((target, i) => artifact.targets[i] === target), 'artifact');

  const ids = new Set();
  for (const target of targets) {
    const proof = facts.receipts?.[target];
    const database = proof?.database;
    const smoke = proof?.smoke;
    require(matchesBuild(database) && database.target === target && database.ok === true &&
      database.database === 'easywind_release_' + target && database.user === 'easywind_scoped_operator' &&
      database.serverVersion === '180006' && database.tls === true &&
      sha256.test(database.coreReceipt) && sha256.test(database.scopedReceipt) &&
      receiptId.test(database.id), target + ':database');
    require(matchesBuild(smoke) && smoke.target === target && smoke.passed === true &&
      smoke.appDenied === true && smoke.ownerPassed === true && smoke.databaseId === database.id &&
      receiptId.test(smoke.id) && /^[0-9]+(?:\.[0-9]+){3}$/.test(smoke.chromium), target + ':https-smoke');
    ids.add(database.id);
    ids.add(smoke.id);
  }
  require(ids.size === 4, 'reused-receipt');
  return facts;
}
