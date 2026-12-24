# Hosted request admission

PER-122 adds `withHostedAdmission(policy, downstream)` in
`src/server/hosted-admission.mjs`. PER-115 should wrap its entire private Node
request handler with this function, before private routing, body reads or
request-scoped database setup. Route handlers must keep GET read-only and
dispatch on the admitted method and path, without method or URL overrides.
The boundary supports GET and the register's current write methods, POST and PUT.

Supply a server-owned policy with the exact canonical HTTPS Host authority
and browser write Origin. Supply `loadTrust()` from the hosting composition
root. It returns the existing Access verifier's issuer, audience, one pinned
owner identity, eligible public keys and a verification time in seconds as
`{ config, now }`. Supply a coherent snapshot per request and return null when
trust is unavailable. Key provisioning, expiry and rotation are the caller's
responsibility. The boundary keeps no keys or authentication results between
requests.

Pass Node's original `rawHeaders` and origin-form request target through the
adapter. Preserve each field occurrence before any platform header
normalization. Refuse requests if the adapter cannot establish header
cardinality. Sole Host and signed `Cf-Access-Jwt-Assertion` are required for
every request. POST and PUT also require the sole exact write Origin and
`Content-Type: application/json`. The boundary rejects duplicate or combined
values for all four fields and ignores forwarded-host and platform-login fields
as evidence. Denials return a fixed, non-cacheable 403 with no request data and
produce no admission logs.

Run `node --test tests/hosted-admission.test.mjs` to exercise the exported
wrapper through a native loopback HTTP listener with generated keys and inert
downstream operations. Vercel's preservation of header cardinality, its runtime
and routing behavior, and live Access identity delivery are unverified. PER-115
must verify them on its chosen adapter and ingress, including direct deployment
URLs, before enabling a private request path. The loopback harness uses plain
HTTP to check application admission with synthetic HTTPS policy values. TLS
termination and provider settings are outside the harness.
