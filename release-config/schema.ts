type FixtureHosting = Readonly<{
  origin: string;
  issuer: string;
  audience: string;
  kid: string;
  publicKey: string;
  expiresAt: number;
  editConnectionUrl: string;
  databaseCa: string;
}>;

export type ReleaseConfig = Readonly<{
  database: Readonly<{ connectionUrl: string }>;
  auth: Readonly<{ mode: 'signed-owner'; ownerSubject: string }>;
  assets: Readonly<{ faviconUrl: string }>;
  features: Readonly<{ forecastRead: boolean }>;
  fixtureHosting?: FixtureHosting;
}>;

function invalid(): never {
  throw new Error('Invalid release configuration');
}

function objectWithKeys(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  const object = value as Record<string, unknown>;
  if (Object.keys(object).length !== keys.length || !keys.every(key => Object.hasOwn(object, key))) {
    invalid();
  }
  return object;
}

function syntheticUrl(value: unknown, protocol: string): URL {
  if (typeof value !== 'string' || /[\s\\?#]/.test(value)) invalid();
  const url = URL.parse(value);
  if (!url || url.protocol !== protocol || !url.hostname.endsWith('.invalid')) invalid();
  return url;
}

function fixtureConnection(value: unknown): URL {
  if (typeof value !== 'string' || /[\s\\?#]/.test(value)) invalid();
  const url = URL.parse(value);
  if (!url || url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
      !/^[1-9][0-9]{0,4}$/.test(url.port) || Number(url.port) > 65535 ||
      !/^easywind_candidate_[a-z0-9_]{1,32}$/.test(url.username) || !url.password ||
      !/^\/easywind_synthetic$/.test(url.pathname)) invalid();
  try {
    const password = decodeURIComponent(url.password);
    if (password.length > 1024 || password.includes('\0')) invalid();
  } catch { invalid(); }
  return url;
}

function fixtureHosting(value: unknown, readConnection: unknown): FixtureHosting {
  const settings = objectWithKeys(value, [
    'origin', 'issuer', 'audience', 'kid', 'publicKey', 'expiresAt', 'editConnectionUrl', 'databaseCa',
  ]);
  const {origin, issuer, audience, kid, publicKey, expiresAt, editConnectionUrl, databaseCa} = settings;
  if (typeof origin !== 'string' || syntheticUrl(origin, 'https:').origin !== origin ||
      typeof issuer !== 'string' || syntheticUrl(issuer, 'https:').origin !== issuer ||
      typeof audience !== 'string' || !/^synthetic-[a-z0-9-]{1,128}$/.test(audience) ||
      typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid) ||
      typeof publicKey !== 'string' || publicKey.length > 2048 ||
      !/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?$/.test(publicKey) ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 1 ||
      typeof editConnectionUrl !== 'string' || typeof databaseCa !== 'string' ||
      databaseCa.length > 4096 ||
      !/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/.test(databaseCa)) invalid();

  const read = fixtureConnection(readConnection);
  const edit = fixtureConnection(editConnectionUrl);
  if (read.username === edit.username || read.host !== edit.host) invalid();

  return Object.freeze({origin, issuer, audience, kid, publicKey, expiresAt, editConnectionUrl, databaseCa});
}

export function validateReleaseConfig(value: unknown, expectedTarget: string): ReleaseConfig {
  const hosted = typeof value === 'object' && value !== null &&
    'schemaVersion' in value && value.schemaVersion === 2;
  const fields = ['schemaVersion', 'target', 'database', 'auth', 'assets', 'features'];
  const document = objectWithKeys(value, hosted ? [...fields, 'fixtureHosting'] : fields);
  if (document.schemaVersion !== (hosted ? 2 : 1) || document.target !== expectedTarget) invalid();

  const { connectionUrl } = objectWithKeys(document.database, ['connectionUrl']);
  if (typeof connectionUrl !== 'string') invalid();
  const hosting = hosted ? fixtureHosting(document.fixtureHosting, connectionUrl) : undefined;
  if (!hosted) {
    const connection = syntheticUrl(connectionUrl, 'postgresql:');
    if (connection.username !== 'finance_runtime' || !connection.password ||
        !/^\/[a-z][a-z0-9_]*$/.test(connection.pathname)) invalid();
  }

  const { mode, ownerSubject } = objectWithKeys(document.auth, ['mode', 'ownerSubject']);
  if (mode !== 'signed-owner' || typeof ownerSubject !== 'string' ||
      !/^synthetic:[a-z][a-z0-9-]*$/.test(ownerSubject)) invalid();

  const { faviconUrl } = objectWithKeys(document.assets, ['faviconUrl']);
  if (typeof faviconUrl !== 'string') invalid();
  if (!/^\/icons\/[a-z0-9-]+\.(?:ico|svg)$/.test(faviconUrl)) {
    const favicon = syntheticUrl(faviconUrl, 'https:');
    if (favicon.username || favicon.password ||
        !/^\/[a-z0-9/-]+\.(?:ico|svg)$/.test(favicon.pathname)) invalid();
  }

  const { forecastRead } = objectWithKeys(document.features, ['forecastRead']);
  if (typeof forecastRead !== 'boolean' || (hosted && forecastRead)) invalid();

  return Object.freeze({
    database: Object.freeze({ connectionUrl }),
    auth: Object.freeze({ mode, ownerSubject }),
    assets: Object.freeze({ faviconUrl }),
    features: Object.freeze({ forecastRead }),
    ...(hosting ? {fixtureHosting: hosting} : {})
  });
}
