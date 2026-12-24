import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';
import { validateReleaseConfig } from './schema.ts';

const stages = new Map([
  ['local', new URL('../config/local.sops.json', import.meta.url)],
  ['preview', new URL('../config/preview.sops.json', import.meta.url)],
  ['production', new URL('../config/production.sops.json', import.meta.url)]
]);
const sops = fileURLToPath(new URL('./bin/sops', import.meta.url));
const maxDocumentBytes = 64 * 1024;

/** @returns {import('./schema.ts').ReleaseConfig} */
function loadReleaseConfig() {
  const file = stages.get(process.env.RELEASE_STAGE);
  if (!file) throw new Error('Release configuration stage is missing or unsupported');

  const identity = process.env.SOPS_AGE_KEY?.trim();
  delete process.env.SOPS_AGE_KEY;
  if (!identity || !/^AGE-SECRET-KEY-1[A-Z0-9]{58}$/.test(identity)) {
    throw new Error('Release configuration identity is missing or invalid');
  }

  // Node child-process debug output includes the supplied child environment.
  if (debuglog('child_process').enabled) {
    throw new Error('Release configuration requires child-process debug logging to be disabled');
  }

  let result;
  try {
    const input = readFileSync(file);
    if (input.length > maxDocumentBytes) throw new Error();
    const { sops: metadata } = JSON.parse(input);
    // Accept the pinned format with one native age recipient and the full-document MAC.
    if (!metadata || Object.keys(metadata).length !== 5 ||
        !Array.isArray(metadata.age) || metadata.age.length !== 1 ||
        !/^age1[0-9a-z]{58}$/.test(metadata.age[0]?.recipient ?? '') ||
        typeof metadata.lastmodified !== 'string' || typeof metadata.mac !== 'string' ||
        metadata.unencrypted_suffix !== '_unencrypted' || metadata.version !== '3.12.2') {
      throw new Error();
    }
    // Pass only the supplied identity. SOPS otherwise checks user config and SSH keys.
    result = spawnSync(sops, [
      'decrypt', '--input-type', 'json', '--output-type', 'json',
      '--filename-override', 'release.sops.json'
    ], {
      input,
      env: { SOPS_AGE_KEY: identity },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5_000,
      maxBuffer: maxDocumentBytes
    });
    if (result.error || result.status !== 0) throw new Error();
  } catch {
    throw new Error('Release configuration decryption failed');
  }

  try {
    return validateReleaseConfig(JSON.parse(result.stdout), file.pathname.split('/').at(-1));
  } catch {
    throw new Error('Release configuration validation failed');
  } finally {
    result.stdout.fill(0);
  }
}

// ESM evaluates once per process. A failed import prevents the entry point from starting.
export const releaseConfig = loadReleaseConfig();
