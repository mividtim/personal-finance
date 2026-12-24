import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const source = fileURLToPath(new URL('../', import.meta.url));
const tools = resolve(process.argv[2] ?? '');
const writeCanonical = process.argv[3] === '--write-canonical';
const fixtures = [
  { stage: 'local', variant: 'birch', forecastRead: true },
  { stage: 'preview', variant: 'cedar', forecastRead: false },
  { stage: 'production', variant: 'maple', forecastRead: true }
];

function run(tool, args, { input, cwd, env = {} } = {}) {
  return spawnSync(tool, args, { input, cwd, env, encoding: 'utf8', timeout: 10_000, maxBuffer: 128 * 1024 });
}

function generateIdentity() {
  const result = run(join(tools, 'age-keygen'), []);
  assert(result.status === 0, 'age-keygen must succeed');
  const recipient = result.stdout.match(/^# public key: (age1[0-9a-z]{58})$/m)?.[1];
  const identity = result.stdout.match(/^AGE-SECRET-KEY-1[A-Z0-9]{58}$/m)?.[0];
  assert(recipient && identity, 'age-keygen must return one native identity and recipient');
  return { recipient, identity };
}

function encrypt(document, recipient, filename = 'release.sops.json') {
  const result = run(join(tools, 'sops'), [
    ...(recipient ? ['encrypt', '--age', recipient] : ['--config', join(source, '.sops.yaml'), 'encrypt']),
    '--input-type', 'json', '--output-type', 'json', '--filename-override', filename
  ], { cwd: recipient ? tmpdir() : source, input: JSON.stringify(document) });
  assert(result.status === 0, 'real SOPS encryption must succeed');
  return result.stdout;
}

function assertEncrypted(bytes, expectedLeaves, recipient) {
  const { sops, ...fields } = JSON.parse(bytes);
  assert(sops?.age?.length === 1 && /^age1[0-9a-z]{58}$/.test(sops.age[0].recipient),
    'ciphertext must have a single age recipient');
  if (recipient) assert.equal(sops.age[0].recipient, recipient);
  assert(/^ENC\[AES256_GCM,/.test(sops.mac), 'ciphertext must have a SOPS MAC');
  assert.equal(sops.version, '3.12.2');
  assert.equal(sops.unencrypted_suffix, '_unencrypted');

  function check(actual, expected) {
    if (typeof expected === 'object') {
      assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
      for (const key of Object.keys(expected)) check(actual[key], expected[key]);
    } else {
      assert(/^ENC\[AES256_GCM,/.test(actual), 'all configuration leaves must be encrypted');
    }
  }
  check(fields, expectedLeaves);
  return sops.age[0].recipient;
}

test('verified SOPS and per-stage identities boot only validated in-memory config in a Node package', async t => {
  const work = mkdtempSync(join(tmpdir(), 'per-119-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bundle = join(work, 'bundle');
  const stages = join(bundle, 'config');
  const runtime = join(bundle, 'release-config');
  mkdirSync(stages, { recursive: true });
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  const files = ['bootstrap.mjs', 'schema.ts'];
  for (const file of files) copyFileSync(join(source, 'release-config', file), join(runtime, file));
  copyFileSync(join(tools, 'sops'), join(runtime, 'bin', 'sops'));

  const migration = generateIdentity();
  const items = fixtures.map(({ stage, variant, forecastRead }) => {
    const filename = stage + '.sops.json';
    const key = generateIdentity();
    const config = {
      database: { connectionUrl: `postgresql://finance_runtime:synthetic-fixture-${variant}@store-${variant}.invalid/ledger` },
      auth: { mode: 'signed-owner', ownerSubject: `synthetic:owner-${variant}` },
      assets: { faviconUrl: `https://assets.invalid/icons/${variant}.svg` },
      features: { forecastRead }
    };
    const document = { schemaVersion: 1, target: filename, ...config };
    const ciphertext = encrypt(document, key.recipient);
    assertEncrypted(ciphertext, document, key.recipient);
    return { stage, filename, key, config, document, ciphertext };
  });

  assert.equal(new Set([...items.map(item => item.key.recipient), migration.recipient]).size, 4);
  const canonical = join(source, 'config');
  if (!writeCanonical) {
    assert.deepEqual(readdirSync(canonical).sort(), items.map(item => item.filename).sort());
    const recipients = items.map(({ filename, document }) => {
      const recipient = assertEncrypted(readFileSync(join(canonical, filename)), document);
      const fromCreationRule = encrypt(document, undefined, `config/${filename}`);
      assertEncrypted(fromCreationRule, document, recipient);
      return recipient;
    });
    assert.equal(new Set(recipients).size, 3);
  }

  const canaries = [migration.identity, ...items.flatMap(({ key, config }) => [
    key.identity, config.database.connectionUrl, config.auth.ownerSubject, config.assets.faviconUrl
  ])];
  function checkForLeaks(data) {
    for (const canary of canaries) assert(!data.includes(canary), 'plaintext canary escaped');
  }

  // Build the artifact using the source ciphertext and verified executable alone.
  // The package test substitutes disposable ciphertext at those same paths.
  for (const item of items) {
    if (!writeCanonical) {
      copyFileSync(join(canonical, item.filename), join(stages, item.filename));
      checkForLeaks(readFileSync(join(stages, item.filename)));
    }
    writeFileSync(join(stages, item.filename), item.ciphertext);
  }

  const startup = `
    import { releaseConfig } from './bootstrap.mjs';
    const expected = JSON.parse(await new Promise(resolve => {
      let input = '';
      process.stdin.setEncoding('utf8').on('data', chunk => input += chunk).on('end', () => resolve(input));
    }));
    process.exitCode = process.env.SOPS_AGE_KEY === undefined &&
      JSON.stringify(releaseConfig) === JSON.stringify(expected) &&
      Object.isFrozen(releaseConfig) && Object.values(releaseConfig).every(Object.isFrozen) &&
      (await import('./bootstrap.mjs')).releaseConfig === releaseConfig ? 0 : 1;
  `;
  const boot = (env, expected) => {
    const child = run(process.execPath, ['--input-type=module', '--eval', startup], {
      cwd: runtime, env, input: JSON.stringify(expected ?? null)
    });
    checkForLeaks(child.stdout ?? '');
    checkForLeaks(child.stderr ?? '');
    return child;
  };
  function succeeds(env, expected) {
    const result = boot(env, expected);
    assert.equal(result.status, 0, 'Node must start with the exact expected immutable config');
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
  function fails(env, message) {
    const result = boot(env);
    assert.equal(result.status, 1, 'Node must fail before consumers run');
    assert.equal(result.stdout, '');
    assert(result.stderr?.includes(message), 'bootstrap must report the expected sanitized error');
  }

  await t.test('fails closed with no runtime credentials, unsupported selectors and missing/wrong keys', () => {
    const [first] = items;
    for (const stage of [undefined, '', 'toString', '../production', 'production.sops.json', '/production', 'PRODUCTION']) {
      const env = stage === undefined ? {} : { RELEASE_STAGE: stage };
      fails({ ...env, SOPS_AGE_KEY: first.key.identity }, 'stage is missing or unsupported');
    }
    for (const key of [undefined, 'invalid', first.key.identity + '\n' + migration.identity]) {
      const env = key === undefined ? {} : { SOPS_AGE_KEY: key };
      fails({ RELEASE_STAGE: first.stage, ...env }, 'identity is missing or invalid');
    }
    for (const item of items) {
      for (const key of [...items.filter(other => other !== item).map(other => other.key), migration]) {
        fails({ RELEASE_STAGE: item.stage, SOPS_AGE_KEY: key.identity }, 'decryption failed');
      }
      succeeds({ RELEASE_STAGE: item.stage, SOPS_AGE_KEY: item.key.identity }, item.config);
    }
  });

  await t.test('fails before spawning SOPS when Node would log the child environment', () => {
    const [item] = items;
    fails({
      RELEASE_STAGE: item.stage,
      SOPS_AGE_KEY: item.key.identity,
      NODE_DEBUG: 'child_process'
    }, 'requires child-process debug logging to be disabled');
  });

  await t.test('keeps the migration identity and ciphertext outside the runtime package', () => {
    const ciphertext = encrypt({ role: 'finance_migration' }, migration.recipient);
    const args = [
      'decrypt', '--input-type', 'json', '--output-type', 'json', '--filename-override', 'migration.enc.json'
    ];
    const decrypt = key => run(join(tools, 'sops'), args, {
      env: { SOPS_AGE_KEY: key.identity }, input: ciphertext
    });
    const result = decrypt(migration);
    assert(result.status === 0 && JSON.parse(result.stdout).role === 'finance_migration',
      'migration identity must decrypt its own synthetic document');
    for (const { key } of items) {
      const runtime = decrypt(key);
      assert(runtime.status !== 0 && runtime.stdout === '', 'runtime identity must not decrypt migration material');
    }
  });

  await t.test('rejects missing, tampered, swapped and invalid documents', () => {
    const [item, other] = items;
    const path = join(stages, item.filename);
    const env = { RELEASE_STAGE: item.stage, SOPS_AGE_KEY: item.key.identity };
    rmSync(path);
    fails(env, 'decryption failed');
    writeFileSync(path, 'not JSON');
    fails(env, 'decryption failed');

    const altered = JSON.parse(item.ciphertext);
    altered.assets.faviconUrl = altered.assets.faviconUrl.replace(
      /data:([A-Za-z0-9])/, (_, first) => 'data:' + (first === 'A' ? 'B' : 'A')
    );
    assert.notEqual(altered.assets.faviconUrl, JSON.parse(item.ciphertext).assets.faviconUrl);
    writeFileSync(path, JSON.stringify(altered));
    fails(env, 'decryption failed');

    writeFileSync(path, other.ciphertext);
    fails({ RELEASE_STAGE: item.stage, SOPS_AGE_KEY: other.key.identity }, 'validation failed');
    for (const changes of [
      { schemaVersion: 2 },
      { database: {} },
      { database: { connectionUrl: 'postgresql://finance_migration:synthetic@store.invalid/ledger' } },
      { auth: { mode: 'anonymous', ownerSubject: 'synthetic:owner' } },
      { assets: { faviconUrl: 'javascript:alert(1)' } },
      { assets: { faviconUrl: '//assets.invalid/icons/icon.svg' } },
      { assets: { faviconUrl: '/icons/../outside.svg' } },
      { assets: { faviconUrl: '/icons/easy-wind-preview-v1.svg?cache=1' } },
      { features: { forecastRead: 'false' } },
      { migration: { role: 'finance_migration' } }
    ]) {
      writeFileSync(path, encrypt({ ...item.document, ...changes }, item.key.recipient));
      fails(env, 'validation failed');
    }
    writeFileSync(path, item.ciphertext);
  });

  await t.test('reads the favicon field after changing it within the same stage', () => {
    const [item] = items;
    const path = join(stages, item.filename);
    const env = { RELEASE_STAGE: item.stage, SOPS_AGE_KEY: item.key.identity };
    for (const faviconUrl of [
      'https://assets.invalid/icons/fern.ico',
      '/icons/easy-wind-local-v1.svg',
      '/icons/easy-wind-preview-v1.svg',
      '/icons/easy-wind-production-v1.svg'
    ]) {
      const assets = { faviconUrl };
      writeFileSync(path, encrypt({ ...item.document, assets }, item.key.recipient));
      succeeds(env, { ...item.config, assets });
    }
    writeFileSync(path, item.ciphertext);
  });

  await t.test('package contains only code, the verified executable and encrypted JSON after cold starts', () => {
    const expectedFiles = [
      ...files.map(file => `release-config/${file}`),
      'release-config/bin/sops',
      ...items.map(item => `config/${item.filename}`)
    ].sort();
    const packagedFiles = readdirSync(bundle, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(bundle.length + 1)).sort();
    assert.deepEqual(packagedFiles, expectedFiles);
    assert.deepEqual(readdirSync(work), ['bundle']);
    for (const file of packagedFiles) checkForLeaks(readFileSync(join(bundle, file)));
  });

  if (writeCanonical) {
    for (const item of items) writeFileSync(join(canonical, item.filename), item.ciphertext, {
      flag: 'wx', mode: constants.S_IRUSR | constants.S_IWUSR
    });
    const rules = items.map(({ stage, key }) =>
      `  - path_regex: ^config/${stage}\\.sops\\.json$\n    age: ${key.recipient}\n`
    ).join('');
    writeFileSync(join(source, '.sops.yaml'), 'creation_rules:\n' + rules);
  }
});
