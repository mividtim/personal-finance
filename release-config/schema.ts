type FixtureForecast = Readonly<{
  connectionUrl: string;
  account: 'fictional-checking';
  firstClose: string;
  lastDay: string;
}>;

type FixtureHosting = Readonly<{
  origin: string;
  issuer: string;
  audience: string;
  kid: string;
  publicKey: string;
  expiresAt: number;
  editConnectionUrl: string;
  databaseCa: string;
  forecast?: FixtureForecast;
  statementImport?: Readonly<{connectionUrl: string}>;
}>;

type DateBounds = Readonly<{firstDay: string; lastDay: string}>;
type ForecastBounds = Readonly<{firstClose: string; lastDay: string; maxDays: number}>;
type ImportBounds = DateBounds & Readonly<{maxDays: number; csvLabel: string}>;
export type PublicRegisterScope = Readonly<{
  version: 1;
  accountId: string;
  displayLabel: string;
  currency: 'USD';
  reserveCents: string;
  opening: 'approved-closes' | 'unavailable';
  register: DateBounds;
  edit: DateBounds | null;
  forecast: ForecastBounds | null;
  statementImport: ImportBounds | null;
}>;

type HostedLogin = Readonly<{host: string; port: string; database: string; user: string; password: string}>;
type HostedProfile = Readonly<{
  account: string;
  ledgerIncarnation: string;
  publicProfile: PublicRegisterScope & {edit: DateBounds; forecast: ForecastBounds};
  databaseCa: string;
  read: HostedLogin;
  edit: HostedLogin;
  forecast: HostedLogin;
  statementImport?: HostedLogin;
  host: string;
  origin: string;
  issuer: string;
  audience: string;
  issuerCa?: string;
}>;

export type ReleaseConfig = Readonly<{
  database: Readonly<{ connectionUrl: string }>;
  auth: Readonly<{ mode: 'signed-owner'; ownerSubject: string }>;
  assets: Readonly<{ faviconUrl: string }>;
  features: Readonly<{ forecastRead: boolean }>;
  fixtureHosting?: FixtureHosting;
  hostedProfile?: HostedProfile;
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

function isDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function fixtureForecast(value: unknown, read: URL, edit: URL): FixtureForecast {
  const {connectionUrl, account, firstClose, lastDay} = objectWithKeys(value, [
    'connectionUrl', 'account', 'firstClose', 'lastDay',
  ]);
  if (typeof connectionUrl !== 'string' || account !== 'fictional-checking' ||
      !isDay(firstClose) || !isDay(lastDay) || firstClose >= lastDay) invalid();
  const forecast = fixtureConnection(connectionUrl);
  if (forecast.host !== read.host || [read.username, edit.username].includes(forecast.username)) invalid();
  return Object.freeze({connectionUrl, account, firstClose, lastDay});
}

function fixtureHosting(value: unknown, readConnection: unknown, forecastRead: boolean): FixtureHosting {
  const fields = [
    'origin', 'issuer', 'audience', 'kid', 'publicKey', 'expiresAt', 'editConnectionUrl', 'databaseCa',
  ];
  const hasImport = typeof value === 'object' && value !== null && Object.hasOwn(value, 'statementImport');
  if (hasImport && !forecastRead) invalid();
  if (forecastRead) fields.push('forecast');
  if (hasImport) fields.push('statementImport');
  const settings = objectWithKeys(value, fields);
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

  const forecast = forecastRead ? fixtureForecast(settings.forecast, read, edit) : undefined;
  let statementImport: FixtureHosting['statementImport'];
  if (forecast && hasImport) {
    const {connectionUrl} = objectWithKeys(settings.statementImport, ['connectionUrl']);
    if (typeof connectionUrl !== 'string') invalid();
    const importer = fixtureConnection(connectionUrl);
    const usernames = [read.username, edit.username, fixtureConnection(forecast.connectionUrl).username];
    if (importer.host !== read.host || usernames.includes(importer.username)) invalid();
    statementImport = Object.freeze({connectionUrl});
  }
  return Object.freeze({origin, issuer, audience, kid, publicKey, expiresAt, editConnectionUrl, databaseCa,
    ...(forecast ? {forecast} : {}), ...(statementImport ? {statementImport} : {})});
}

function hostedOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512 || value.includes('*')) invalid();
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.origin !== value) invalid();
  return value;
}

function certificate(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 ||
      !/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/.test(value)) invalid();
  return value;
}

function hostedLogin(raw: unknown): HostedLogin {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\s\\?#]/.test(raw)) invalid();
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'postgresql:' || url.href !== raw ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname) ||
      !/^[1-9][0-9]{0,4}$/.test(url.port) || Number(url.port) > 65535 ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(url.username) ||
      !/^\/[a-z][a-z0-9_]{0,62}$/.test(url.pathname)) invalid();
  let password;
  try {
    password = decodeURIComponent(url.password);
  } catch { invalid(); }
  if (!password || password.length > 1024 || password.includes('\0')) invalid();
  return Object.freeze({host: url.hostname, port: url.port, user: url.username, database: url.pathname.slice(1), password});
}

function bounds(value: unknown, firstKey: string): DateBounds {
  const {[firstKey]: firstDay, lastDay} = objectWithKeys(value, [firstKey, 'lastDay']);
  if (!isDay(firstDay) || firstDay < '0001-01-02' || !isDay(lastDay) || firstDay > lastDay) invalid();
  return Object.freeze({firstDay, lastDay});
}

function publicLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 128 || value.trim() !== value ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) invalid();
  return value;
}

function dayLimit(value: unknown, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) invalid();
  return value;
}

function configuredHosting(value: unknown, readUrl: string): HostedProfile {
  const hasImport = typeof value === 'object' && value !== null && Object.hasOwn(value, 'statementImport');
  const fields = ['account', 'ledgerIncarnation', 'accountId', 'displayLabel', 'currency', 'reserveCents', 'register', 'edit',
    'forecast', 'databaseCa', 'editConnectionUrl', 'access'];
  const {account, ledgerIncarnation, accountId, displayLabel, currency, reserveCents, register, edit: editDates,
    forecast, databaseCa, editConnectionUrl, access, statementImport} =
    objectWithKeys(value, hasImport ? [...fields, 'statementImport'] : fields);
  if (typeof account !== 'string' || !/^[^\s\p{Cc}\p{Cf}\p{Cs}]{1,512}$/u.test(account) ||
      currency !== 'USD' || typeof reserveCents !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(reserveCents) ||
      BigInt(reserveCents) > 9223372036854775807n) invalid();
  if (accountId === account || displayLabel === account) invalid();
  if (typeof ledgerIncarnation !== 'string' || ledgerIncarnation.length !== 36 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ledgerIncarnation)) invalid();
  const hasIssuerCa = typeof access === 'object' && access !== null && Object.hasOwn(access, 'issuerCa');
  const accessFields = ['host', 'origin', 'issuer', 'audience'];
  const {host, origin, issuer, audience, issuerCa} =
    objectWithKeys(access, hasIssuerCa ? [...accessFields, 'issuerCa'] : accessFields);
  const writeOrigin = hostedOrigin(origin);
  const pinnedIssuer = hostedOrigin(issuer);
  if (host !== new URL(writeOrigin).host || pinnedIssuer === writeOrigin ||
      typeof audience !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(audience)) invalid();

  const read = hostedLogin(readUrl);
  const edit = hostedLogin(editConnectionUrl);
  const forecastConfig = objectWithKeys(forecast, ['connectionUrl', 'firstClose', 'lastDay', 'maxDays']);
  const forecastLogin = hostedLogin(forecastConfig.connectionUrl);
  const forecastBounds = bounds({firstClose: forecastConfig.firstClose, lastDay: forecastConfig.lastDay}, 'firstClose');
  if (forecastBounds.firstDay === forecastBounds.lastDay) invalid();
  const registerBounds = bounds(register, 'firstDay');
  const editBounds = bounds(editDates, 'firstDay');
  if (editBounds.firstDay < registerBounds.firstDay || editBounds.lastDay > registerBounds.lastDay) invalid();
  let importLogin;
  let importBounds: ImportBounds | null = null;
  if (hasImport) {
    const {connectionUrl, firstDay, lastDay, maxDays, csvLabel} =
      objectWithKeys(statementImport, ['connectionUrl', 'firstDay', 'lastDay', 'maxDays', 'csvLabel']);
    if (csvLabel === account) invalid();
    importLogin = hostedLogin(connectionUrl);
    importBounds = Object.freeze({...bounds({firstDay, lastDay}, 'firstDay'),
      maxDays: dayLimit(maxDays, 62), csvLabel: publicLabel(csvLabel)});
  }
  const logins = [read, edit, forecastLogin, ...(importLogin ? [importLogin] : [])];
  if (new Set(logins.map(login => login.user)).size !== logins.length ||
      logins.some(login => login.host !== read.host || login.port !== read.port || login.database !== read.database)) invalid();
  const publicProfile = Object.freeze({
    version: 1 as const, accountId: publicLabel(accountId), displayLabel: publicLabel(displayLabel),
    currency, reserveCents, opening: 'approved-closes' as const, register: registerBounds, edit: editBounds,
    forecast: Object.freeze({firstClose: forecastBounds.firstDay, lastDay: forecastBounds.lastDay,
      maxDays: dayLimit(forecastConfig.maxDays, 366)}),
    statementImport: importBounds,
  });
  return Object.freeze({
    account, ledgerIncarnation, publicProfile, databaseCa: certificate(databaseCa), read, edit, forecast: forecastLogin,
    ...(importLogin ? {statementImport: importLogin} : {}),
    host, origin: writeOrigin, issuer: pinnedIssuer, audience,
    ...(hasIssuerCa ? {issuerCa: certificate(issuerCa)} : {}),
  });
}

export function validateReleaseConfig(value: unknown, expectedTarget: string): ReleaseConfig {
  const hosted = typeof value === 'object' && value !== null &&
    'schemaVersion' in value && value.schemaVersion === 2;
  const configured = typeof value === 'object' && value !== null &&
    'schemaVersion' in value && value.schemaVersion === 3;
  const fields = ['schemaVersion', 'target', 'database', 'auth', 'assets', 'features'];
  const document = objectWithKeys(value, hosted ? [...fields, 'fixtureHosting'] :
    configured ? [...fields, 'hostedProfile'] : fields);
  if (document.schemaVersion !== (configured ? 3 : hosted ? 2 : 1) || document.target !== expectedTarget) invalid();

  const { connectionUrl } = objectWithKeys(document.database, ['connectionUrl']);
  if (typeof connectionUrl !== 'string') invalid();
  const { forecastRead } = objectWithKeys(document.features, ['forecastRead']);
  if (typeof forecastRead !== 'boolean') invalid();
  const hosting = hosted ? fixtureHosting(document.fixtureHosting, connectionUrl, forecastRead) : undefined;
  const hostedProfile = configured ? configuredHosting(document.hostedProfile, connectionUrl) : undefined;
  if (configured && !forecastRead) invalid();
  if (!hosted && !configured) {
    const connection = syntheticUrl(connectionUrl, 'postgresql:');
    if (connection.username !== 'finance_runtime' || !connection.password ||
        !/^\/[a-z][a-z0-9_]*$/.test(connection.pathname)) invalid();
  }

  const { mode, ownerSubject } = objectWithKeys(document.auth, ['mode', 'ownerSubject']);
  if (mode !== 'signed-owner' || typeof ownerSubject !== 'string' ||
      !(configured ? /^[^\s\p{Cc}\p{Cf}\p{Cs}]{1,512}$/u.test(ownerSubject) :
        /^synthetic:[a-z][a-z0-9-]*$/.test(ownerSubject))) invalid();

  const { faviconUrl } = objectWithKeys(document.assets, ['faviconUrl']);
  if (typeof faviconUrl !== 'string') invalid();
  if (!/^\/icons\/[a-z0-9-]+\.(?:ico|svg)$/.test(faviconUrl)) {
    const favicon = syntheticUrl(faviconUrl, 'https:');
    if (favicon.username || favicon.password ||
        !/^\/[a-z0-9/-]+\.(?:ico|svg)$/.test(favicon.pathname)) invalid();
  }

  return Object.freeze({
    database: Object.freeze({ connectionUrl }),
    auth: Object.freeze({ mode, ownerSubject }),
    assets: Object.freeze({ faviconUrl }),
    features: Object.freeze({ forecastRead }),
    ...(hosting ? {fixtureHosting: hosting} : {}),
    ...(hostedProfile ? {hostedProfile} : {}),
  });
}
