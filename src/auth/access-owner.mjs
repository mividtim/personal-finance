import { constants, KeyObject, verify } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const base64url = /^[A-Za-z0-9_-]+$/;
const text = (value) => typeof value === 'string' && value.length > 0 && !/\s/.test(value);
// Deliberately conservative: one exact address, no trimming, aliasing or case folding.
export const isAccessOwnerEmail = (value) => typeof value === 'string' && value.length <= 254 && !/\s/.test(value) &&
  /^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/.test(value);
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
 * issuer (exact HTTPS origin), audience, exactly one of ownerSubject or ownerEmail, and publicKeys (Map of
 * kid to public RSA KeyObject). Provision keys from the configured issuer
 * separately; this module performs no lookup, I/O, or logging.
 * See https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
 */
export function verifyAccessOwner(assertion, config, now = Math.floor(Date.now() / 1000)) {
  return accessOwnerResult(assertion, config, now) === 'allow';
}

// Internal fixed results only. No inputs or exception text leave this function.
export function accessOwnerResult(assertion, config, now) {
  try {
    if (typeof assertion !== 'string' || assertion.length > 16_384 || !time(now)) return 'verification';
    const { issuer, audience, ownerSubject, ownerEmail, publicKeys } = config;
    const pinned = Object.hasOwn(config, 'ownerSubject'), emailMode = Object.hasOwn(config, 'ownerEmail');
    if (!text(issuer) || !text(audience) || !(publicKeys instanceof Map) ||
        pinned === emailMode || !(pinned ? text(ownerSubject) : isAccessOwnerEmail(ownerEmail))) return 'verification';
    const origin = new URL(issuer);
    if (origin.protocol !== 'https:' || origin.origin !== issuer) return 'verification';
    const parts = assertion.split('.');
    if (parts.length !== 3) return 'verification';
    const [protectedHeader, claims, signature] = parts;
    const header = decodeObject(protectedHeader);
    // RFC 7519 §5.1 makes typ optional. When present, require exact JWT.
    if (header.alg !== 'RS256' || (Object.hasOwn(header, 'typ') && header.typ !== 'JWT') || !text(header.kid) ||
        Object.keys(header).some((key) => !['alg', 'typ', 'kid'].includes(key))) return 'verification';
    const key = Map.prototype.get.call(publicKeys, header.kid);
    if (!(key instanceof KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== 'rsa' ||
        !(key.asymmetricKeyDetails?.modulusLength >= 2048)) return 'verification';
    if (!verify('sha256', Buffer.from(protectedHeader + '.' + claims, 'ascii'),
      { key, padding: constants.RSA_PKCS1_PADDING }, decode(signature))) return 'verification';

    const payload = decodeObject(claims);
    const { iss, aud, sub, email, type, iat, nbf, exp } = payload;
    if (!(iss === issuer && Array.isArray(aud) && aud.every(text) && aud.includes(audience) &&
      type === 'app' && time(iat) && time(nbf) && time(exp) && iat <= now && nbf <= now && now < exp)) return 'verification';
    if (pinned) {
      if (!text(email) || !/^[^@]+@[^@]+$/.test(email)) return 'verification';
      return sub === ownerSubject ? 'allow' : 'owner';
    }
    // Cloudflare's human app tokens carry an IdP-verified top-level email and
    // nonempty user ID. Service tokens carry common_name and an empty subject.
    if (!text(sub) || /[\p{Cc}\p{Cf}]/u.test(sub) || Object.hasOwn(payload, 'common_name')) {
      return 'verification';
    }
    return email === ownerEmail ? 'allow' : 'owner';
  } catch {
    return 'verification';
  }
}
