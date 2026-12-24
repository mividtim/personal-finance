import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

import { withHostedAdmission } from '../src/server/hosted-admission.mjs';

const host = 'register.example.test';
const writeOrigin = 'https://register.example.test';
const issuer = 'https://access.example.test';
const audience = 'synthetic-register';
const ownerSubject = 'synthetic-owner-canary';
const now = 1_800_000_000;
const assertionField = 'Cf-Access-Jwt-Assertion';
const writeHeaders = ['Origin', writeOrigin, 'Content-Type', 'application/json'];
const bodyCanary = '{"value":"synthetic-body-canary"}';

function makeAssertion({ privateKey }, kid, sub = ownerSubject) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', kid });
  const claims = encode({
    iss: issuer, aud: [audience], sub, email: 'fictional@example.test',
    type: 'app', iat: now - 30, nbf: now - 30, exp: now + 30,
  });
  const message = header + '.' + claims;
  return message + '.' + sign('sha256', Buffer.from(message), privateKey).toString('base64url');
}

function send(port, method, headers, path = '/register') {
  const body = method === 'GET' ? '' : bodyCanary;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method, path, agent: false, setHost: false,
      headers: [...headers, 'Content-Length', String(Buffer.byteLength(body))],
    }, res => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text, cache: res.headers['cache-control'] }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Synthetic HTTP request timed out.')));
    req.end(body);
  });
}

function expectDenied(response) {
  assert.equal(response.status, 403);
  assert.equal(response.cache, 'no-store');
  assert.ok(response.text === '{"error":"Request denied."}', 'fixed response body');
}

test('hosted admission through a native loopback HTTP server', async t => {
  const firstKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const nextKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const oldOwner = makeAssertion(firstKey, 'first');
  const newOwner = makeAssertion(nextKey, 'next');
  const nonOwner = makeAssertion(firstKey, 'first', 'synthetic-other');
  const snapshot = keys => ({
    config: { issuer, audience, ownerSubject, publicKeys: new Map(keys) }, now,
  });
  const firstTrust = snapshot([['first', firstKey.publicKey]]);
  const nextTrust = snapshot([['next', nextKey.publicKey]]);
  let trust = firstTrust;
  let trustLoads = 0;
  const reads = [];
  const writes = [];
  const admission = withHostedAdmission({
    host, writeOrigin,
    async loadTrust() {
      trustLoads += 1;
      const current = trust;
      await setImmediate();
      if (current instanceof Error) throw current;
      return current;
    },
  }, async (req, res) => {
    if (req.method === 'GET') {
      reads.push(req.url);
    } else {
      let body = '';
      for await (const chunk of req) body += chunk;
      writes.push({ method: req.method, path: req.url, exactBody: body === bodyCanary });
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('synthetic handler reached');
  });

  const requestContext = new AsyncLocalStorage();
  // Exercise missing Host in admission instead of letting Node reject it first.
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    requestContext.run(true, admission, req, res);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const { port } = server.address();
  const ownerHeaders = ['Host', host, assertionField, oldOwner];
  const renewedHeaders = ['Host', host, assertionField, newOwner];

  // Suppress application output without intercepting the test reporter.
  let logWrites = 0;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    t.mock.method(stream, 'write', function (...args) {
      if (!requestContext.getStore()) return write.apply(this, args);
      logWrites += 1;
      return true;
    });
  }

  await t.test('owner GET and exact-origin JSON POST and PUT reach the handler', async () => {
    for (const method of ['GET', 'POST', 'PUT']) {
      const headers = method === 'GET' ? ownerHeaders : [...ownerHeaders, ...writeHeaders];
      const response = await send(port, method, headers);
      assert.equal(response.status, 200);
      assert.equal(response.text, 'synthetic handler reached');
    }
    assert.deepEqual(reads, ['/register']);
    assert.deepEqual(writes, [
      { method: 'POST', path: '/register', exactBody: true },
      { method: 'PUT', path: '/register', exactBody: true },
    ]);
  });

  await t.test('ambiguous or missing request evidence never loads trust or invokes handlers', async () => {
    const rejected = [
      ['GET', ['Host', host]],
      ['GET', ['Host', host, 'X-Vercel-User-Id', ownerSubject]],
      ['GET', [assertionField, oldOwner, 'X-Forwarded-Host', host]],
      ['GET', ['Host', 'other.example.test', assertionField, oldOwner, 'X-Forwarded-Host', host]],
      ['GET', ['Host', host + '.other.example.test', assertionField, oldOwner]],
      ['GET', [...ownerHeaders, 'hOsT', host]],
      ['GET', ['Host', host + ', ' + host, assertionField, oldOwner]],
      ['GET', [...ownerHeaders, 'cf-access-jwt-assertion', oldOwner]],
      ['GET', ['Host', host, assertionField, oldOwner + ', ' + oldOwner]],
      ['GET', [...ownerHeaders, 'Origin', writeOrigin, 'origin', writeOrigin]],
      ['PUT', [...ownerHeaders, 'Content-Type', 'application/json']],
      ['PUT', [...ownerHeaders, 'Origin', 'https://other.example.test', ...writeHeaders.slice(2)]],
      ['PUT', [...ownerHeaders, 'Origin', 'null', ...writeHeaders.slice(2)]],
      ['PUT', [...ownerHeaders, ...writeHeaders, 'origin', writeOrigin]],
      ['PUT', [...ownerHeaders, 'Origin', writeOrigin + ', ' + writeOrigin, ...writeHeaders.slice(2)]],
      ['POST', [...ownerHeaders, 'Origin', writeOrigin]],
      ['POST', [...ownerHeaders, 'Origin', writeOrigin, 'Content-Type', 'text/plain']],
      ['POST', [...ownerHeaders, 'Origin', writeOrigin, 'Content-Type', 'application/json; charset=utf-8']],
      ['POST', [...ownerHeaders, ...writeHeaders, 'content-type', 'application/json']],
      ['POST', [...ownerHeaders, 'Origin', writeOrigin, 'Content-Type', 'application/json, application/json']],
      ['DELETE', [...ownerHeaders, ...writeHeaders]],
      ['GET', ownerHeaders, 'https://other.example.test/register'],
      ['GET', ownerHeaders, '//other.example.test/register'],
    ];
    const previousLoads = trustLoads;
    for (const [method, headers, path] of rejected) {
      expectDenied(await send(port, method, headers, path));
    }
    assert.equal(trustLoads, previousLoads);
    assert.equal(reads.length, 1);
    assert.equal(writes.length, 2);
  });

  await t.test('malformed and non-owner assertions and unavailable trust are silent denials', async () => {
    expectDenied(await send(port, 'GET', ['Host', host, assertionField, 'synthetic.bad.jwt']));
    expectDenied(await send(port, 'PUT', ['Host', host, assertionField, nonOwner, ...writeHeaders]));
    for (const unavailable of [null, { config: firstTrust.config }, new Error(bodyCanary)]) {
      trust = unavailable;
      expectDenied(await send(port, 'GET', ownerHeaders));
    }
    assert.equal(reads.length, 1);
    assert.equal(writes.length, 2);
  });

  await t.test('rotation and concurrent reads, writes and denials use per-request trust', async () => {
    trust = firstTrust;
    expectDenied(await send(port, 'GET', renewedHeaders));
    trust = snapshot([['first', firstKey.publicKey], ['next', nextKey.publicKey]]);
    const overlap = await Promise.all([
      send(port, 'GET', ownerHeaders, '/overlap/old'),
      send(port, 'GET', renewedHeaders, '/overlap/new'),
    ]);
    assert.deepEqual(overlap.map(result => result.status), [200, 200]);

    trust = nextTrust;
    const outcomes = await Promise.all([
      send(port, 'GET', ownerHeaders, '/denied/stale'),
      send(port, 'GET', renewedHeaders, '/current/read'),
      send(port, 'POST', [...renewedHeaders, ...writeHeaders], '/current/write'),
      send(port, 'POST', [...ownerHeaders, ...writeHeaders], '/denied/stale-write'),
      send(port, 'PUT', [...renewedHeaders, ...writeHeaders, 'Origin', writeOrigin], '/denied/origin'),
      send(port, 'GET', ['Host', host], '/denied/missing'),
      send(port, 'GET', ownerHeaders, '/denied/repeated'),
    ]);
    for (const index of [0, 3, 4, 5, 6]) expectDenied(outcomes[index]);
    assert.equal(outcomes[1].status, 200);
    assert.equal(outcomes[2].status, 200);
    assert.deepEqual(reads.slice(1).sort(), ['/current/read', '/overlap/new', '/overlap/old']);
    assert.deepEqual(writes.slice(2), [{ method: 'POST', path: '/current/write', exactBody: true }]);
  });

  t.mock.restoreAll();
  assert.equal(logWrites, 0, 'no application log writes');
});

test('construction requires exact HTTPS policy and a server-owned trust loader', () => {
  const validPolicy = { host, writeOrigin, loadTrust: () => null };
  for (const invalid of [
    { host: '*.example.test' }, { host: host + '/path' }, { host: host + ':443' },
    { writeOrigin: writeOrigin + '/' }, { writeOrigin: 'http://' + host }, { loadTrust: null },
  ]) {
    assert.throws(() => withHostedAdmission({ ...validPolicy, ...invalid }, () => {}), {
      name: 'TypeError', message: 'Invalid hosted admission policy.',
    });
  }
});
