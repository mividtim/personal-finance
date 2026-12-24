// @ts-check
import { createPublicKey } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { get } from 'node:https';
import { isAccessOwnerEmail } from './access-owner.mjs';

const certsPath = '/cdn-cgi/access/certs';
const maxBytes = 16 * 1024;
const maxKeys = 2;
const maxFreshnessMs = 60_000;
const maxTimeoutMs = 3_000;
const retryDelayMs = 5_000;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const jwkFields = ['kid', 'kty', 'alg', 'use', 'n', 'e'];

/** @typedef {{issuer: string, audience: string} & ({ownerSubject: string, ownerEmail?: never} | {ownerEmail: string, ownerSubject?: never})} AccessIdentity */
/** @typedef {{ca?: string, freshnessMs?: number, timeoutMs?: number}} HostedKeyOptions */
/** @typedef {{config: AccessIdentity & {publicKeys: Map<string, import('node:crypto').KeyObject>}, now: number}} AccessTrust */
/** @typedef {(signal?: AbortSignal) => Promise<AccessTrust | null>} HostedKeySource */
/** @typedef {{keys: Map<string, string>, expiresAt: number}} KeySnapshot */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function identityText(value) {
  return typeof value === 'string' && value.length <= 512 && /^[^\s\p{Cc}\p{Cf}]+$/u.test(value);
}

/** @param {Buffer} bytes @returns {Map<string, string>} */
function readKeys(bytes) {
  const payload = JSON.parse(utf8.decode(bytes));
  if (!object(payload) || !Object.hasOwn(payload, 'keys') || !Array.isArray(payload.keys) ||
      payload.keys.length < 1 || payload.keys.length > maxKeys) throw new Error();

  // Cloudflare documents the public JWKs in keys and also sends PEM representations.
  // Trust the JWK set as a whole, including both keys during rotation.
  const keys = new Map();
  const moduli = new Set();
  for (const jwk of payload.keys) {
    if (!object(jwk) || Object.keys(jwk).length !== jwkFields.length ||
        !jwkFields.every(field => Object.hasOwn(jwk, field))) throw new Error();
    const { kid, kty, alg, use, n, e } = jwk;
    if (typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid) || keys.has(kid) ||
        kty !== 'RSA' || alg !== 'RS256' || use !== 'sig' || e !== 'AQAB' ||
        typeof n !== 'string' || !/^[A-Za-z0-9_-]{342,683}$/.test(n) || moduli.has(n)) throw new Error();
    const modulus = Buffer.from(n, 'base64url');
    if (modulus[0] === 0 || modulus.toString('base64url') !== n ||
        (modulus[modulus.length - 1] & 1) === 0) throw new Error();
    const key = createPublicKey({ key: { kty, n, e }, format: 'jwk' });
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (key.type !== 'public' || key.asymmetricKeyType !== 'rsa' || bits < 2048 || bits > 4096) throw new Error();
    moduli.add(n);
    // Cache immutable material so neither callers' Maps nor KeyObjects are shared.
    keys.set(kid, key.export({ type: 'spki', format: 'pem' }));
  }
  return keys;
}

/**
 * @param {URL} endpoint
 * @param {string | undefined} ca
 * @param {AbortSignal} signal
 * @returns {Promise<{keys: Map<string, string>, ageMs: number}>}
 */
function fetchKeys(endpoint, ca, signal) {
  return new Promise((resolve, reject) => {
    const request = get(endpoint, {
      agent: false,
      ca,
      rejectUnauthorized: true,
      signal,
      maxHeaderSize: 8192,
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' }
    }, response => {
      async function read() {
        const { 'content-encoding': encoding, 'content-length': length, age } = response.headers;
        if (response.statusCode !== 200 || (encoding !== undefined && encoding !== 'identity') ||
            (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) ||
            (age !== undefined && (!/^\d+$/.test(age) || !Number.isSafeInteger(Number(age))))) {
          response.destroy();
          throw new Error();
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maxBytes) throw new Error();
          chunks.push(chunk);
        }
        if (!response.complete) throw new Error();
        return { keys: readKeys(Buffer.concat(chunks, size)), ageMs: Number(age ?? 0) * 1000 };
      }
      read().then(resolve, reject);
    });
    request.on('error', reject);
  });
}

/** @template T @param {Promise<T>} pending @param {AbortSignal | undefined} signal @returns {Promise<T | null>} */
async function waitForRefresh(pending, signal) {
  if (!signal) return pending;
  /** @type {Disposable | undefined} */
  let listener;
  /** @type {Promise<null>} */
  const canceled = new Promise(resolve => { listener = addAbortListener(signal, () => resolve(null)); });
  try {
    return await Promise.race([pending, canceled]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/**
 * Construct once per trusted Access application. The loader supplies the same
 * {config, now} trust input as the local adapter for the existing owner verifier.
 * Load a new trust result for each verification. Its sole per-request input is
 * an optional cancellation signal. Cancellation
 * ends that caller's wait while the bounded shared refresh can finish.
 *
 * Published JWKs carry no per-key validity timestamps. Membership in the most
 * recent authenticated snapshot and the local freshness deadline govern trust.
 * @see https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 * @param {AccessIdentity} identity
 * @param {HostedKeyOptions} [options]
 * @returns {HostedKeySource}
 */
export function createHostedAccessKeySource(identity, { ca, freshnessMs = maxFreshnessMs, timeoutMs = maxTimeoutMs } = {}) {
  /** @type {Readonly<AccessIdentity>} */
  let trustedIdentity;
  /** @type {URL} */
  let endpoint;
  try {
    const { issuer, audience, ownerSubject, ownerEmail } = identity;
    const subjectMode = Object.hasOwn(identity, 'ownerSubject');
    const emailMode = Object.hasOwn(identity, 'ownerEmail');
    if (!Object.hasOwn(identity, 'issuer') || !Object.hasOwn(identity, 'audience') ||
        subjectMode === emailMode || Object.keys(identity).length !== 3 ||
        !identityText(issuer) || !identityText(audience) ||
        !Number.isInteger(freshnessMs) || freshnessMs < 1 || freshnessMs > maxFreshnessMs ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs ||
        (ca !== undefined && (typeof ca !== 'string' || !ca))) throw new Error();
    const origin = new URL(issuer);
    if (origin.protocol !== 'https:' || origin.origin !== issuer) throw new Error();
    endpoint = new URL(certsPath, origin);
    if (subjectMode && identityText(ownerSubject)) {
      trustedIdentity = Object.freeze({ issuer, audience, ownerSubject });
    } else if (emailMode && typeof ownerEmail === 'string' && isAccessOwnerEmail(ownerEmail)) {
      trustedIdentity = Object.freeze({ issuer, audience, ownerEmail });
    } else {
      throw new Error();
    }
  } catch {
    throw new Error('Invalid hosted Access trust configuration.');
  }

  /** @type {KeySnapshot | null} */
  let snapshot = null;
  /** @type {Promise<KeySnapshot | null> | null} */
  let pending = null;
  let retryAt = 0;

  async function refresh() {
    const started = performance.now();
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const { keys, ageMs } = await fetchKeys(endpoint, ca, signal);
      const expiresAt = started + freshnessMs - ageMs;
      const received = performance.now();
      if (signal.aborted || received >= started + timeoutMs || received >= expiresAt) throw new Error();
      snapshot = { keys, expiresAt };
      return snapshot;
    } catch {
      retryAt = performance.now() + retryDelayMs;
      return null;
    } finally {
      pending = null;
    }
  }

  return async signal => {
    if (signal?.aborted) return null;
    let current = snapshot;
    if (!current || performance.now() >= current.expiresAt) {
      snapshot = null;
      // Only the snapshot deadline or a bounded failure retry permits refresh.
      // The caller never supplies a kid or assertion to the source.
      if (performance.now() < retryAt) return null;
      pending ??= refresh();
      current = await waitForRefresh(pending, signal);
    }
    if (!current || signal?.aborted || performance.now() >= current.expiresAt) return null;
    const publicKeys = new Map();
    for (const [kid, pem] of current.keys) publicKeys.set(kid, createPublicKey(pem));
    if (performance.now() >= current.expiresAt) return null;
    return { config: { ...trustedIdentity, publicKeys }, now: Math.floor(Date.now() / 1000) };
  };
}
