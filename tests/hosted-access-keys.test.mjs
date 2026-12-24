import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { verifyAccessOwner } from '../src/auth/access-owner.mjs';
import { createHostedAccessKeySource } from '../src/auth/hosted-access-keys.mjs';

const audience = 'synthetic-app';
const ownerSubject = 'synthetic-owner';
const ownerEmail = 'owner@example.invalid';
const first = signingPair('first');
const second = signingPair('second');
let tls;
let ca;

function signingPair(kid, modulusLength = 2048) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength });
  return { privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-access-tls-'));
  try {
    const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Synthetic Access CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', 'ca.key', '-out', 'ca.pem');
    openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'server.key', '-out', 'server.csr');
    openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1',
      '-days', '2', '-copy_extensions', 'copy', '-out', 'server.pem');
    ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
    tls = { key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const servers = [];
after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
});

async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function provider(serve) {
  const requests = [];
  const port = await listen(httpsServer(tls, (request, response) => {
    requests.push(request);
    serve(response);
  }));
  const issuer = 'https://127.0.0.1:' + port;
  return { issuer, identity: { issuer, audience, ownerSubject }, requests };
}

function publish(response, keys, headers) {
  response.writeHead(200, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify({
    keys,
    public_cert: { kid: keys.at(-1)?.kid, cert: 'synthetic PEM placeholder' },
    public_certs: keys.map(({ kid }) => ({ kid, cert: 'synthetic PEM placeholder' }))
  }));
}

function assertion(issuer, pair, updates = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = [
    encode({ alg: 'RS256', kid: pair.jwk.kid, ...header }),
    encode({ iss: issuer, aud: [audience], sub: ownerSubject, email: ownerEmail,
      type: 'app', iat: now, nbf: now, exp: now + 60, ...updates })
  ].join('.');
  return body + '.' + sign('sha256', Buffer.from(body), pair.privateKey).toString('base64url');
}

async function allowed(load, token) {
  const trust = await load();
  return trust !== null && verifyAccessOwner(token, trust.config, trust.now);
}

test('hosted trust uses the fixed HTTPS path, pins exact identity, and isolates warm snapshots', async () => {
  const { issuer, identity, requests } = await provider(response => publish(response, [first.jwk]));
  const load = createHostedAccessKeySource(identity, { ca });
  identity.issuer = 'https://other.invalid';
  identity.audience = 'other-app';
  identity.ownerSubject = 'other-owner';
  assert.equal(await allowed(load, assertion(issuer, first)), true);
  const earlier = await load();
  const earlierKey = earlier.config.publicKeys.get(first.jwk.kid);
  earlier.config.publicKeys.clear();
  const later = await load();
  assert.notEqual(later.config.publicKeys.get(first.jwk.kid), earlierKey);
  assert.equal(verifyAccessOwner(assertion(issuer, first), later.config, later.now), true);

  for (const claims of [
    { iss: 'https://other.invalid' }, { aud: ['wrong-app'] }, { sub: 'wrong-owner' },
    { exp: Math.floor(Date.now() / 1000) }
  ]) {
    assert.equal(await allowed(load, assertion(issuer, first, claims)), false);
  }
  for (let index = 0; index < 20; index++) {
    assert.equal(await allowed(load, assertion(issuer, first, {}, { kid: 'unknown-' + index })), false);
  }
  assert.equal(await allowed(load, assertion(issuer, first, {}, { jku: issuer + '/unexpected' })), false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, '/cdn-cgi/access/certs');
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].headers.cookie, undefined);
  assert.equal(requests[0].headers['cf-access-jwt-assertion'], undefined);

  const byEmail = createHostedAccessKeySource({ issuer, audience, ownerEmail }, { ca });
  assert.equal(await allowed(byEmail, assertion(issuer, first)), true);
  assert.equal(await allowed(byEmail, assertion(issuer, first, { email: 'Owner@example.invalid' })), false);
  assert.equal(await allowed(byEmail, assertion(issuer, first, { email: 'wrong@example.invalid' })), false);
});

test('hosted trust accepts rotation overlap, retires removed keys, and denies expired trust during failure', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  let keys = [first.jwk];
  let status = 200;
  const { issuer, identity, requests } = await provider(response => {
    if (status === 200) publish(response, keys);
    else response.writeHead(status).end();
  });
  const load = createHostedAccessKeySource(identity, { ca });
  const oldToken = assertion(issuer, first);
  const newToken = assertion(issuer, second);

  assert.equal(await allowed(load, oldToken), true);
  keys = [first.jwk, second.jwk];
  clock = 59_999;
  assert.equal(await allowed(load, newToken), false);
  assert.equal(requests.length, 1);
  clock = 60_000;
  assert.equal(await allowed(load, oldToken), true);
  assert.equal(await allowed(load, newToken), true);

  clock = 120_000;
  keys = [second.jwk];
  assert.equal(await allowed(load, oldToken), false);
  assert.equal(await allowed(load, newToken), true);

  clock = 180_000;
  status = 503;
  assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => load())), Array(20).fill(null));
  clock = 184_999;
  assert.equal(await allowed(load, newToken), false);
  assert.equal(requests.length, 4);
  clock = 185_000;
  status = 200;
  assert.equal(await allowed(load, newToken), true);
  assert.equal(requests.length, 5);
});

test('hosted trust rejects the entire malformed key set, including duplicate ids and key material', async () => {
  const short = signingPair('weak', 1024);
  let keys;
  const { identity, requests } = await provider(response => publish(response, keys));
  const cases = [
    [],
    [first.jwk, second.jwk, { ...second.jwk, kid: 'third' }],
    [first.jwk, { ...second.jwk, kid: first.jwk.kid }],
    [first.jwk, { ...first.jwk, kid: second.jwk.kid }],
    [first.jwk, { ...second.jwk, kid: 'not a kid' }],
    [first.jwk, { ...second.jwk, kty: 'EC' }],
    [first.jwk, { ...second.jwk, alg: 'PS256' }],
    [first.jwk, { ...second.jwk, use: 'enc' }],
    [first.jwk, { ...second.jwk, alg: undefined }],
    [first.jwk, { ...second.jwk, use: undefined }],
    [first.jwk, { ...second.jwk, d: 'unexpected-private-member' }],
    [first.jwk, { ...second.jwk, n: second.jwk.n + '=' }],
    [first.jwk, { ...second.jwk, e: 'AAEAAQ' }],
    [first.jwk, short.jwk]
  ];
  for (const invalid of cases) {
    keys = invalid;
    assert.equal(await createHostedAccessKeySource(identity, { ca })(), null);
  }
  assert.equal(requests.length, cases.length);
});

test('hosted trust rejects untrusted CA, hostname mismatch, and redirects without contacting the target', async () => {
  let redirectHits = 0;
  const targetPort = await listen(httpServer((_request, response) => {
    redirectHits++;
    response.end();
  }));
  const { issuer, identity, requests } = await provider(response => {
    response.writeHead(302, { Location: 'http://127.0.0.1:' + targetPort + '/other' }).end();
  });
  assert.equal(await createHostedAccessKeySource(identity)(), null);
  // localhost resolves to the same fixture but is not in the certificate SAN.
  assert.equal(await createHostedAccessKeySource({ ...identity, issuer: issuer.replace('127.0.0.1', 'localhost') }, { ca })(), null);
  assert.equal(requests.length, 0);
  assert.equal(await createHostedAccessKeySource(identity, { ca })(), null);
  assert.equal(requests.length, 1);
  assert.equal(redirectHits, 0);

  for (const invalidIssuer of [issuer.replace('https:', 'http:'), issuer + '/',
    issuer + '/other', issuer + '?other', issuer + '#other', issuer.replace('://', '://user@')]) {
    assert.throws(() => createHostedAccessKeySource({ ...identity, issuer: invalidIssuer }), /Invalid hosted Access trust/);
  }
  assert.throws(() => createHostedAccessKeySource({ ...identity, ownerEmail }), /Invalid hosted Access trust/);
});

test('hosted trust bounds headers, streamed body, cache age, and total response duration', async () => {
  let serve;
  const { identity, requests } = await provider(response => serve(response));
  const invalid = [
    response => response.writeHead(200, { 'Content-Length': '16385' }).end(),
    response => response.writeHead(200).write(Buffer.alloc(16_385, 0x20)),
    response => response.writeHead(200, { 'X-Large': 'a'.repeat(8192) }).end(),
    response => response.writeHead(200, { 'Content-Encoding': 'gzip' }).end(),
    response => response.writeHead(200).end(Buffer.from([0xff])),
    response => response.writeHead(200).end('{"keys":'),
    response => publish(response, [first.jwk], { Age: '60' })
  ];
  for (const handler of invalid) {
    serve = handler;
    assert.equal(await createHostedAccessKeySource(identity, { ca })(), null);
  }

  serve = response => {
    response.writeHead(200);
    response.write('{"keys":');
  };
  const load = createHostedAccessKeySource(identity, { ca, timeoutMs: 300 });
  assert.equal(await load(), null);
  assert.equal(await load(), null);
  assert.equal(requests.length, invalid.length + 1);
});

test('hosted trust coalesces cold requests and a canceled caller leaves the shared refresh usable', async () => {
  let received;
  const waiting = new Promise(resolve => { received = resolve; });
  const { issuer, identity, requests } = await provider(received);
  const load = createHostedAccessKeySource(identity, { ca });
  const canceled = new AbortController();
  const abandoned = load(canceled.signal);
  const callers = Array.from({ length: 20 }, () => load());
  const response = await waiting;
  canceled.abort();
  assert.equal(await abandoned, null);
  assert.equal(await load(AbortSignal.abort()), null);
  publish(response, [first.jwk]);

  const token = assertion(issuer, first);
  const results = await Promise.all(callers);
  for (const { config, now } of results) assert.equal(verifyAccessOwner(token, config, now), true);
  assert.equal(new Set(results.map(result => result.config.publicKeys)).size, results.length);
  assert.equal(requests.length, 1);
});
