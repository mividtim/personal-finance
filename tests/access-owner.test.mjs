import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { verifyAccessOwner } from '../src/auth/access-owner.mjs';

const issuer = 'https://fictional-gateway.invalid';
const audience = 'fictional-audience';
const ownerSubject = 'fictional-owner-subject';
const now = 2_000_000_000;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const alternate = generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = 'fictional-kid';
const config = { issuer, audience, ownerSubject, publicKeys: new Map([[kid, publicKey], ['rotating-kid', alternate.publicKey]]) };
const header = { alg: 'RS256', typ: 'JWT', kid };
const claims = { iss: issuer, aud: [audience], exp: now + 60, iat: now, nbf: now,
  type: 'app', sub: ownerSubject, email: 'owner@example.invalid', country: 'US' };
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function signed(payload = claims, meta = header, signingKey = privateKey) {
  const input = [encode(meta), encode(payload)].join('.');
  return input + '.' + sign('sha256', Buffer.from(input), signingKey).toString('base64url');
}

test('verified owner at the inclusive start and before expiry; trust multiple offline keys by kid', () => {
  assert.equal(verifyAccessOwner(signed(), config, now), true);
  assert.equal(verifyAccessOwner(signed(), config, now + 59), true);
  assert.equal(verifyAccessOwner(signed({ ...claims, aud: ['other-app', audience] },
    { ...header, kid: 'rotating-kid' }, alternate.privateKey), config, now), true);
});

test('missing, plain identity, malformed, oversized and tampered assertions fail closed', () => {
  const [h, p, s] = signed().split('.');
  const denied = [undefined, null, { 'Cf-Access-Authenticated-User-Email': claims.email },
    claims.email, [signed()], '', signed() + ',', 'x'.repeat(16_385), h + '..' + s,
    [h, encode({ ...claims, exp: now + 3600 }), s].join('.'), [h, p, s + '='].join('.'),
    signed(claims, header, alternate.privateKey)];
  for (const assertion of denied) assert.equal(verifyAccessOwner(assertion, config, now), false);
});

test('only recognized RS256 kid and trusted RSA public key qualify', () => {
  for (const meta of [{ ...header, alg: 'none' }, { ...header, alg: 'HS256' },
    { ...header, alg: 'PS256' }, { ...header, kid: undefined }, { ...header, typ: 'other' },
    { ...header, kid: 'unknown' }, { ...header, jku: 'https://other.invalid' }]) {
    assert.equal(verifyAccessOwner(signed(claims, meta), config, now), false);
  }
  for (const key of [undefined, {}, privateKey, generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey]) {
    assert.equal(verifyAccessOwner(signed(), { ...config, publicKeys: new Map([[kid, key]]) }, now), false);
  }
});

test('signed, wrong issuer/audience/window/type and non-owner claims never qualify', () => {
  const cases = { 'issuer': { iss: 'https://other.invalid' }, 'audience': { aud: ['other'] },
    'scalar audience': { aud: audience }, 'mixed audience': { aud: [audience, null] },
    'expired': { exp: now - 1 }, 'expiry boundary': { exp: now }, 'early': { nbf: now + 1 },
    'future issuance': { iat: now + 1 }, 'missing expiry': { exp: undefined },
    'missing issuance': { iat: undefined }, 'missing not before': { nbf: undefined },
    'not a number': { exp: String(now + 60) }, 'fractional time': { nbf: now - 0.5 },
    'different subject, same email': { sub: 'other-subject' }, 'empty service subject': { sub: '' },
    'no email': { email: undefined }, 'wrong token type': { type: 'org' } };
  for (const [label, change] of Object.entries(cases)) {
    assert.equal(verifyAccessOwner(signed({ ...claims, ...change }), config, now), false, label);
  }
});

test('configuration failures and signed parser errors deny without printing anything', () => {
  const moduleURL = new URL('../src/auth/access-owner.mjs', import.meta.url).href;
  // Child output is checked for emptiness, not echoed in failing assertions.
  const script = [
    'import { verifyAccessOwner } from ' + JSON.stringify(moduleURL) + ';',
    'import { createPublicKey } from "node:crypto";',
    'const token = ' + JSON.stringify(signed()) + ';',
    'const publicKeys = new Map([[' + JSON.stringify(kid) + ',createPublicKey(' +
      JSON.stringify(publicKey.export({ type: 'spki', format: 'pem' })) + ')]]);',
    'const now = ' + now + ';',
    'const config = { ...' + JSON.stringify({ issuer, audience, ownerSubject }) + ', publicKeys };',
    'const result = [verifyAccessOwner(token), verifyAccessOwner(token, { get publicKeys() { throw Error("opaque fixture"); } }),',
    'verifyAccessOwner(token, config, NaN), verifyAccessOwner(token, {...config, issuer:"invalid"}, now),',
    'verifyAccessOwner(' + JSON.stringify(signed('not an object')) + ', config, now),',
    'verifyAccessOwner("fictional malformed assertion", config, now),',
    'verifyAccessOwner(' + JSON.stringify(signed({ ...claims, sub: 'other-subject' })) + ', config, now)];',
    'if (!result.every(value => value === false)) process.exitCode = 1;'
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout?.length, 0);
  assert.equal(result.stderr?.length, 0);
});

test('both application JWT format marker shapes verify for a fictional owner', () => {
  const withoutMarker = { alg: 'RS256', kid };
  const emailConfig = { issuer, audience, ownerEmail: claims.email, publicKeys: config.publicKeys };
  for (const caller of [config, emailConfig]) {
    assert.equal(verifyAccessOwner(signed(claims, header), caller, now), true, 'JWT marker');
    assert.equal(verifyAccessOwner(signed(claims, withoutMarker), caller, now), true, 'omitted marker');
  }
});

test('omitting the format marker leaves header, signature, claims and owner checks intact', () => {
  const withoutMarker = { alg: 'RS256', kid };
  const emailConfig = { issuer, audience, ownerEmail: claims.email, publicKeys: config.publicKeys };
  const denied = [
    ['wrong signature', signed(claims, withoutMarker, alternate.privateKey)],
    ['wrong issuer', signed({ ...claims, iss: 'https://other.invalid' }, withoutMarker)],
    ['wrong audience', signed({ ...claims, aud: ['other-app'] }, withoutMarker)],
    ['future issue', signed({ ...claims, iat: now + 1 }, withoutMarker)],
    ['before validity', signed({ ...claims, nbf: now + 1 }, withoutMarker)],
    ['at expiry', signed({ ...claims, exp: now }, withoutMarker)],
    ['wrong application type', signed({ ...claims, type: 'org' }, withoutMarker)],
    ['service identity', signed({ ...claims, common_name: 'fictional-service', sub: '', email: undefined }, withoutMarker)],
    ['wrong owner', signed({ ...claims, email: 'other@example.invalid', sub: 'other-subject' }, withoutMarker)],
    ['wrong algorithm', signed(claims, { ...withoutMarker, alg: 'PS256' })],
    ['unknown key', signed(claims, { ...withoutMarker, kid: 'unknown' })],
    ['unrecognized header member', signed(claims, { ...withoutMarker, extra: true })],
    ['nonobject header', signed(claims, [withoutMarker])]
  ];
  for (const [label, assertion] of denied) {
    for (const caller of [config, emailConfig]) {
      assert.equal(verifyAccessOwner(assertion, caller, now), false, label);
    }
  }
  assert.equal(verifyAccessOwner(signed({ ...claims, common_name: 'fictional-service' }, withoutMarker),
    emailConfig, now), false, 'service common_name with matching email and nonempty subject');
  for (const typ of [null, 0, false, '', 'jwt', 'JWT ', 'application/jwt', [], {}]) {
    assert.equal(verifyAccessOwner(signed(claims, { ...withoutMarker, typ }), emailConfig, now), false);
  }
});
