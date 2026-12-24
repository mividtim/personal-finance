import { accessOwnerResult } from '../auth/access-owner.mjs';

/** @typedef {import('node:crypto').KeyObject} KeyObject */
/** @typedef {{issuer: string, audience: string, publicKeys: Map<string, KeyObject | null>}} AccessKeys */
/** @typedef {AccessKeys & ({ownerSubject: string, ownerEmail?: never} | {ownerEmail: string, ownerSubject?: never})} AccessTrust */
/** @typedef {{config: AccessTrust, now: number}} TrustSnapshot */
/**
 * @typedef {object} HostedAdmissionPolicy
 * @property {string} host Exact canonical HTTPS authority as sent in Host
 * @property {string} writeOrigin Exact canonical HTTPS browser Origin
 * @property {() => TrustSnapshot | null | Promise<TrustSnapshot | null>} loadTrust
 *   Server-owned Access configuration, eligible public keys and verification time
 */

const admissionHeaders = new Set(['host', 'cf-access-jwt-assertion', 'origin', 'content-type']);

/** @param {string[]} rawHeaders */
function singleHeaders(rawHeaders) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return null;
  const headers = new Map();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (typeof name !== 'string' || typeof value !== 'string') return null;
    const field = name.toLowerCase();
    if (!admissionHeaders.has(field)) continue;
    if (headers.has(field) || !value || /[,\r\n]/.test(value)) return null;
    headers.set(field, value);
  }
  return headers;
}

function isHttpsOrigin(value) {
  if (typeof value !== 'string' || value.includes('*')) return false;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.origin === value;
}

/** @param {import('node:http').ServerResponse} res */
function deny(res) {
  res.writeHead(403, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end('{"error":"Request denied."}');
}

/**
 * Wrap the entire protected Node HTTP handler. Downstream owns routing,
 * body parsing and application errors after admission.
 * @param {HostedAdmissionPolicy} policy
 * @param {import('node:http').RequestListener} downstream
 * @returns {import('node:http').RequestListener}
 */
export function withHostedAdmission({ host, writeOrigin, loadTrust }, downstream) {
  if (typeof host !== 'string' || !isHttpsOrigin('https://' + host) ||
      !isHttpsOrigin(writeOrigin) || typeof loadTrust !== 'function' || typeof downstream !== 'function') {
    throw new TypeError('Invalid hosted admission policy.');
  }

  return async function hostedAdmission(req, res) {
    const write = req.method === 'POST' || req.method === 'PUT';
    if ((!write && req.method !== 'GET') ||
        typeof req.url !== 'string' || !/^\/(?!\/)[^\\#\s]*$/.test(req.url)) {
      return deny(res);
    }

    const headers = singleHeaders(req.rawHeaders);
    if (!headers) return deny(res);
    const assertion = headers.get('cf-access-jwt-assertion');
    if (!assertion || headers.get('host') !== host ||
        (write && (headers.get('origin') !== writeOrigin || headers.get('content-type') !== 'application/json'))) {
      return deny(res);
    }

    let trust;
    try {
      trust = await loadTrust();
    } catch {
      return deny(res);
    }
    if (!trust || accessOwnerResult(assertion, trust.config, trust.now) !== 'allow') return deny(res);

    return downstream(req, res);
  };
}
