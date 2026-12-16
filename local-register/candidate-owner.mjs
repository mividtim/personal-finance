import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import {isAbsolute} from 'node:path'
import {createHash, createPublicKey} from 'node:crypto'

import {isAccessOwnerEmail} from '../src/auth/access-owner.mjs'

const maxBytes = 8192
const maxLifetimeSeconds = 7 * 24 * 60 * 60
const exact = (value, fields) => value && typeof value === 'object' &&
  Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value,k))
const text = value => typeof value === 'string' && value.length <= 512 && /^[^\s\x00-\x1f\x7f]+$/.test(value)
const time = value => Number.isSafeInteger(value) && value >= 0

// Immutable identity settings; only operator-provisioned keys change at runtime.
export function candidateOwnerConfig(env) {
  const path = env.SCHEDULE_CANDIDATE_KEY_BUNDLE
  const raw = env.SCHEDULE_GATEWAY_CONFIG
  try {
    if (env.SCHEDULE_GATEWAY_OWNER !== '1' || !path || path.length > 4096 || !isAbsolute(path) ||
        !raw || raw.length > 2048) throw new Error()
    const identity = JSON.parse(raw)
    const pinned = exact(identity,['issuer','audience','ownerSubject']) && text(identity.ownerSubject)
    const byEmail = exact(identity,['issuer','audience','ownerEmail']) && isAccessOwnerEmail(identity.ownerEmail)
    if (!(pinned || byEmail) || !text(identity.issuer) || !text(identity.audience) ||
        !identity.issuer.startsWith('https://') || new URL(identity.issuer).origin !== identity.issuer) throw new Error()
    let latest = -1, digest
    // Serialize checks so an older open inode cannot be checked after a newer snapshot.
    let pending = Promise.resolve()
    async function load() {
      try {
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        let bytes
        try {
          const stat = await file.stat()
          if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) return null
          const buffer = Buffer.alloc(maxBytes+1)
          let count = 0
          while (count < buffer.length) {
            const {bytesRead} = await file.read(buffer,count,buffer.length-count,null)
            if (bytesRead === 0) break
            count += bytesRead
          }
          if (count !== stat.size || count > maxBytes) return null
          bytes = buffer.subarray(0,count)
        } finally {
          await file.close()
        }
        const parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
        if (!exact(parsed,['issuedAt','expiresAt','keys'])) return null
        const {issuedAt,expiresAt,keys} = parsed
        const now = Math.floor(Date.now()/1000)
        if (!time(issuedAt) || !time(expiresAt) || issuedAt > now || now >= expiresAt ||
            expiresAt-issuedAt > maxLifetimeSeconds || issuedAt < latest ||
            !Array.isArray(keys) || keys.length < 1 || keys.length > 2) return null
        const hash = createHash('sha256').update(bytes).digest('hex')
        if (issuedAt === latest && hash !== digest) return null
        const publicKeys = new Map()
        for (const entry of keys) {
          if (!exact(entry,['kid','alg','pem','notBefore','notAfter'])) return null
          const {kid,alg,pem,notBefore,notAfter} = entry
          if (typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid) ||
              publicKeys.has(kid) || alg !== 'RS256' || typeof pem !== 'string' ||
              !/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(pem) ||
              !time(notBefore) || !time(notAfter) || notBefore < issuedAt ||
              notBefore >= notAfter || notAfter > expiresAt) return null
          const key = createPublicKey(pem)
          const modulus = key.asymmetricKeyDetails?.modulusLength
          if (key.type !== 'public' || key.asymmetricKeyType !== 'rsa' ||
              !(modulus >= 2048 && modulus <= 4096)) return null
          // Track IDs even outside their eligibility interval to reject duplicates.
          publicKeys.set(kid,notBefore <= now && now < notAfter ? key : null)
        }
        latest = issuedAt
        digest = hash
        return {config:{...identity,publicKeys},now}
      } catch {
        return null
      }
    }
    return () => {
      const next = pending.then(load)
      pending = next.then(() => undefined)
      return next
    }
  } catch {
    throw new Error('Invalid synthetic candidate gateway configuration.')
  }
}
