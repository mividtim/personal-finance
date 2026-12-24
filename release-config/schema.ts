export type ReleaseConfig = Readonly<{
  database: Readonly<{ connectionUrl: string }>;
  auth: Readonly<{ mode: 'signed-owner'; ownerSubject: string }>;
  assets: Readonly<{ faviconUrl: string }>;
  features: Readonly<{ forecastRead: boolean }>;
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

export function validateReleaseConfig(value: unknown, expectedTarget: string): ReleaseConfig {
  const document = objectWithKeys(value, ['schemaVersion', 'target', 'database', 'auth', 'assets', 'features']);
  if (document.schemaVersion !== 1 || document.target !== expectedTarget) invalid();

  const { connectionUrl } = objectWithKeys(document.database, ['connectionUrl']);
  const connection = syntheticUrl(connectionUrl, 'postgresql:');
  if (typeof connectionUrl !== 'string' || connection.username !== 'finance_runtime' ||
      !connection.password || !/^\/[a-z][a-z0-9_]*$/.test(connection.pathname)) invalid();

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
  if (typeof forecastRead !== 'boolean') invalid();

  return Object.freeze({
    database: Object.freeze({ connectionUrl }),
    auth: Object.freeze({ mode, ownerSubject }),
    assets: Object.freeze({ faviconUrl }),
    features: Object.freeze({ forecastRead })
  });
}
