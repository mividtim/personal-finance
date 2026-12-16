import { constants, KeyObject, verify } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const base64url = /^[A-Za-z0-9_-]+$/;
const text = (value) => typeof value === 'string' && value.length > 0 && !/\s/.test(value);
const time = (value) => Number.isSafeInteger(value) && value >= 0;

function decode(segment) {
  if (!base64url.test(segment)) throw new Error();
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new Error();
  return bytes;
}

function decodeObject(segment) {
  const value = JSON.parse(utf8.decode(decode(segment)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  // Read only JSON's own properties, not anything from Object.prototype.
  return Object.assign(Object.create(null), value);
}

/**
 * Verify the sole compact Cf-Access-Jwt-Assertion, independent of HTTP.
 * Configuration must come from the trusted caller, never from request input:
 * issuer (exact HTTPS origin), audience, ownerSubject, and publicKeys (Map of
 * kid to public RSA KeyObject). Provision keys from the configured issuer
 * separately; this module performs no lookup, I/O, or logging.
 * See https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
 */
export function verifyAccessOwner(assertion, config, now = Math.floor(Date.now() / 1000)) {
  try {
    if (typeof assertion !== 'string' || assertion.length > 16_384 || !time(now)) return false;
    const { issuer, audience, ownerSubject, publicKeys } = config;
    if (!text(issuer) || !text(audience) || !text(ownerSubject) || !(publicKeys instanceof Map)) return false;
    const origin = new URL(issuer);
    if (origin.protocol !== 'https:' || origin.origin !== issuer) return false;
    const parts = assertion.split('.');
    if (parts.length !== 3) return false;
    const [protectedHeader, claims, signature] = parts;
    const header = decodeObject(protectedHeader);
    if (header.alg !== 'RS256' || header.typ !== 'JWT' || !text(header.kid) ||
        Object.keys(header).some((key) => !['alg', 'typ', 'kid'].includes(key))) return false;
    const key = Map.prototype.get.call(publicKeys, header.kid);
    if (!(key instanceof KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== 'rsa' ||
        !(key.asymmetricKeyDetails?.modulusLength >= 2048)) return false;
    if (!verify('sha256', Buffer.from(protectedHeader + '.' + claims, 'ascii'),
      { key, padding: constants.RSA_PKCS1_PADDING }, decode(signature))) return false;

    const { iss, aud, sub, email, type, iat, nbf, exp } = decodeObject(claims);
    return iss === issuer && Array.isArray(aud) && aud.every(text) && aud.includes(audience) &&
      type === 'app' && text(email) && /^[^@]+@[^@]+$/.test(email) && sub === ownerSubject &&
      time(iat) && time(nbf) && time(exp) && iat <= now && nbf <= now && now < exp;
  } catch {
    return false;
  }
}
