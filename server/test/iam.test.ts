import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { ConfigError, parseConfigText } from '../config';
import { parseExpiresIn } from '../iam';
import { CSRF, cookieFrom, createTestServer, setupAdmin } from './helpers';
import type { TestServer } from './helpers';

/**
 * AGT sign-in (spec §9.5) against a fake AGT IAM on a loopback port (IAM-11). Its answers follow the IAM-4 and IAM-5
 * examples: the AGT IAM sandbox's own answers, with personal values replaced.
 */

const API_KEY = 'test-iam-api-key';
const APP_ID = 'app-calendar';
const PASSWORD = 'traveller pass, "quoted" +\\';

interface FakeRequest { headers: IncomingMessage['headers']; body: Record<string, unknown>; url: string }
type Handler = (request: FakeRequest, response: ServerResponse) => void | Promise<void>;

/** The sandbox's 200 answer (IAM-4), with the given changes. */
function authorized(changes: { traveller?: object; authorization?: object; top?: object } = {}) {
  return {
    authenticated: true,
    verified: true,
    token: 'agt_jwt_example',
    traveller: {
      travellerName: 'ExampleTraveller', agtTravellerId: '00000000-A0B0-0000', agtStatus: 'Active', securityLevel: '4',
      community: 'Alliance of Galactic Travellers', primaryNMSPlatform: 'PC - Steam', friendCode: 'XXXX-XXXX-XXXXX',
      primaryDiscordHandle: '', surveyorTag: 'Example01', earliestRecordedContactDate: '15-Feb-2022',
      censusRegistration: 'Yes', censusDate: '', ...changes.traveller,
    },
    applicationAuthorization: {
      requestedAppId: APP_ID, permissionAssigned: 'WRITE', isAuthorized: true, accessNotes: 'Granted permission tier: WRITE',
      ...changes.authorization,
    },
    metadata: { issuer: 'AGT-IAM', expiresIn: '86400s (24h)', expiresin: '86400s (24h)', timestamp: '2026-12-01T12:00:56.073Z' },
    censusSession: { censusToken: 'census-secret-token' },
    ...changes.top,
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Handler => (_request, response) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

/** The sandbox's 401 answer (IAM-5): `travellerFound` must never be passed on or logged. */
const denied = (code: string, status = 401) => json(status, {
  authenticated: false, error: code, message: 'Invalid password or security token for Traveller record.',
  travellerFound: 'ExampleTraveller', timestamp: '2026-12-01T12:05:44.883Z',
});

class FakeIam {
  handler: Handler = json(200, authorized());
  readonly requests: FakeRequest[] = [];
  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeIam> {
    let fake: FakeIam | null = null;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const recorded = { headers: request.headers, body: text ? JSON.parse(text) as Record<string, unknown> : {}, url: request.url ?? '' };
        fake!.requests.push(recorded);
        void fake!.handler(recorded, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    fake = new FakeIam(server);
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const fakes: FakeIam[] = [];
const servers: TestServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const fake of fakes) await fake.close();
});

async function setup(options: { enabledInConfig?: boolean; apiKey?: string | null; extraConfig?: string } = {}) {
  const iam = await FakeIam.start();
  fakes.push(iam);
  const enabled = options.enabledInConfig === false ? '' : '  enabled: true\n';
  const config = `iam:\n${enabled}  baseUrl: ${iam.url}\n  appId: ${APP_ID}\n  timeoutSeconds: 1\n`
    + '  roleMap:\n    SUBADMIN1: Moderator\n    SUBADMIN2: Moderator\n'
    // Many sign-ins per test: the route's own limit (SEC-7) is tested in memberEvents.test.ts.
    + 'rateLimits:\n  login:\n    max: 1000\n' + (options.extraConfig ?? '');
  const test = await createTestServer({ config, iamApiKey: options.apiKey === undefined ? API_KEY : options.apiKey });
  servers.push(test);
  const admin = await setupAdmin(test);
  const signIn = (travellerName = 'ExampleTraveller', password = PASSWORD) =>
    test.app.inject({ method: 'POST', url: '/api/member/iam/login', headers: CSRF, payload: { travellerName, password } });
  return { ...test, iam, admin, signIn };
}

const members = (test: TestServer) => test.context.db.prepare('SELECT * FROM members').all() as Record<string, unknown>[];

describe('AGT sign-in (spec §9.5)', () => {
  it('sends the IAM-3 request, creates the AGT member and starts a session no longer than IAM allows', async () => {
    const test = await setup();
    const response = await test.signIn();
    assert.equal(response.statusCode, 200, response.body);
    const { id: _id, ...signedIn } = response.json() as Record<string, unknown>;
    assert.deepEqual(signedIn, { username: 'ExampleTraveller', role: 'Editor', authSource: 'agt_iam' });

    const [request] = test.iam.requests;
    assert.equal(request.url, '/api/v1/auth/verify');
    assert.equal(request.headers['x-api-key'], API_KEY);
    assert.equal(request.headers.authorization, undefined, 'the key goes only in x-api-key');
    assert.match(String(request.headers['content-type']), /^application\/json/);
    assert.deepEqual(request.body, { identifier: 'ExampleTraveller', password: PASSWORD, appId: APP_ID });

    const [row] = members(test);
    assert.equal(row.auth_source, 'agt_iam');
    assert.equal(row.username, null);
    assert.equal(row.password_hash, null);
    assert.equal(row.iam_traveller_id, '00000000-A0B0-0000');
    assert.equal(row.iam_permission, 'WRITE');
    const session = test.context.db.prepare('SELECT created_at, expires_at FROM member_sessions').get() as { created_at: string; expires_at: string };
    const hours = (Date.parse(session.expires_at) - Date.parse(session.created_at)) / 3_600_000;
    assert.ok(hours <= 12.01, 'session.ttlHours (12) is shorter than IAM\'s 24 hours');

    const cookie = cookieFrom(response);
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie } })).json().authSource, 'agt_iam');
    const audit = test.context.logs.listAudit({ action: 'memberIamLogin' }, 5).items[0];
    assert.equal(audit.actorType, 'member');
    assert.deepEqual(audit.details, { signIn: 'AGT sign-in' });
  });

  it('never stores, logs or returns the password, the token, the API key or the census session (IAM-9)', async () => {
    const test = await setup();
    await test.signIn();
    test.iam.handler = denied('ERR_INVALID_CREDENTIALS');
    await test.signIn();
    const everything = JSON.stringify([
      test.context.logs.listAudit({}, 200).items,
      test.context.logs.listServer({}, 200).items,
      test.context.db.prepare('SELECT * FROM members').all(),
      test.context.db.prepare('SELECT * FROM settings').all(),
    ]);
    for (const secret of [PASSWORD, 'agt_jwt_example', API_KEY, 'census-secret-token', 'travellerFound', 'Invalid password or security token']) {
      assert.equal(everything.includes(secret), false, secret);
    }
  });

  it('maps tiers through iam.roleMap exactly, and a changed role ends the other sessions', async () => {
    const test = await setup();
    test.iam.handler = json(200, authorized({ authorization: { permissionAssigned: 'SUBADMIN1' } }));
    const first = await test.signIn();
    assert.equal(first.json().role, 'Moderator');
    test.iam.handler = json(200, authorized({ authorization: { permissionAssigned: 'subadmin1' } }));
    const second = await test.signIn();
    assert.equal(second.json().role, 'Editor', 'tiers match exactly, case included; unlisted ones get iam.defaultRole');
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie: cookieFrom(first) } })).statusCode, 401);
    assert.equal(members(test).length, 1, 'the traveller ID keys the member');
    test.iam.handler = json(200, authorized({ traveller: { travellerName: '  Renamed Traveller  ' } }));
    assert.equal((await test.signIn()).json().username, 'Renamed Traveller', 'the name is refreshed and trimmed');
  });

  it('refuses tiers and travellers IAM does not authorize, creating nothing', async () => {
    const test = await setup();
    for (const authorization of [{ permissionAssigned: 'NOACCESS' }, { permissionAssigned: 'noaccess' }, { permissionAssigned: '' }, { isAuthorized: false }]) {
      test.iam.handler = json(200, authorized({ authorization }));
      const response = await test.signIn();
      assert.equal(response.statusCode, 403, JSON.stringify(authorization));
      assert.equal(response.json().error, 'app_access_denied');
    }
    assert.equal(members(test).length, 0);
  });

  it('maps every AGT IAM answer to one response (IAM-5)', async () => {
    const test = await setup();
    const cases: [string, Handler, number, string][] = [
      ['wrong password', denied('ERR_INVALID_CREDENTIALS'), 401, 'invalid_credentials'],
      ['unknown traveller', denied('ERR_IDENTITY_NOT_FOUND'), 401, 'invalid_credentials'],
      ['401 without a code', json(401, {}), 401, 'invalid_credentials'],
      ['authenticated false', json(200, authorized({ top: { authenticated: false } })), 401, 'invalid_credentials'],
      ['verified false', json(200, authorized({ top: { verified: false } })), 401, 'invalid_credentials'],
      ['verified missing', json(200, authorized({ top: { verified: undefined } })), 401, 'invalid_credentials'],
      ['missing credentials', json(400, { error: 'MISSING_CREDENTIALS' }), 400, 'validation_failed'],
      ['missing app ID', json(400, { error: 'MISSING_APP_ID' }), 503, 'iam_unavailable'],
      ['unauthorized app', denied('UNAUTHORIZED_APP'), 503, 'iam_unavailable'],
      ['inactive app', denied('INACTIVE_APP'), 503, 'iam_unavailable'],
      ['bad API key', denied('INVALID_API_KEY'), 503, 'iam_unavailable'],
      ['no capability', denied('FORBIDDEN_SCOPE', 403), 503, 'iam_unavailable'],
      ['server error', json(500, { error: 'INTERNAL' }), 502, 'iam_bad_gateway'],
      ['not JSON', (_request, response) => { response.writeHead(200); response.end('<html>'); }, 502, 'iam_bad_gateway'],
      ['no traveller', json(200, authorized({ top: { traveller: undefined } })), 502, 'iam_bad_gateway'],
      ['empty name', json(200, authorized({ traveller: { travellerName: '   ' } })), 502, 'iam_bad_gateway'],
      ['other app', json(200, authorized({ authorization: { requestedAppId: 'someone-else' } })), 502, 'iam_bad_gateway'],
      ['redirect', (_request, response) => { response.writeHead(302, { location: 'https://example.com/' }); response.end(); }, 502, 'iam_bad_gateway'],
      ['over 64 KiB', json(200, { ...authorized(), padding: 'x'.repeat(70 * 1024) }), 502, 'iam_bad_gateway'],
    ];
    for (const [label, handler, status, error] of cases) {
      test.iam.handler = handler;
      const response = await test.signIn();
      assert.equal(response.statusCode, status, `${label}: ${response.body}`);
      assert.equal(response.json().error, error, label);
    }
    assert.equal(members(test).length, 0);
    const serverLog = JSON.stringify(test.context.logs.listServer({}, 500).items);
    assert.match(serverLog, /INVALID_API_KEY/, 'IAM\'s code reaches the server log');
  });

  it('answers an email address with a field error, and passes on AGT IAM\'s rate limit', async () => {
    const test = await setup();
    test.iam.handler = json(400, { error: 'INVALID_IDENTIFIER_FORMAT' });
    const email = await test.signIn('someone@example.com');
    assert.equal(email.statusCode, 400);
    assert.deepEqual(email.json().fields.map((field: { field: string; code: string }) => [field.field, field.code]), [['travellerName', 'email_not_allowed']]);
    test.iam.handler = json(429, { error: 'RATE_LIMIT_EXCEEDED' }, { 'retry-after': '120' });
    const limited = await test.signIn();
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().params.retryAfterSeconds, 120);
    assert.equal(limited.headers['retry-after'], '120');
    test.iam.handler = json(429, { error: 'RATE_LIMIT_EXCEEDED' });
    assert.equal((await test.signIn()).json().params.retryAfterSeconds, 60, 'no Retry-After means 60 seconds');
  });

  it('gives up after iam.timeoutSeconds without retrying', async () => {
    const test = await setup();
    test.iam.handler = (_request, response) => { setTimeout(() => json(200, authorized())(_request, response), 1500); };
    const response = await test.signIn();
    assert.equal(response.statusCode, 504);
    assert.equal(response.json().error, 'iam_timeout');
    assert.equal(test.iam.requests.length, 1, 'no retries');
  });

  it('checks the input before calling IAM: 1-42 code points, no control characters, quotes and commas kept', async () => {
    const test = await setup();
    for (const [name, password] of [['', PASSWORD], ['x'.repeat(43), PASSWORD], ['line\nbreak', PASSWORD], ['Traveller', '']]) {
      assert.equal((await test.signIn(name, password)).statusCode, 400, JSON.stringify(name));
    }
    assert.equal(test.iam.requests.length, 0);
    assert.equal((await test.signIn('ünïcode, "quoted" +\\', '  spaced  ')).statusCode, 200);
    assert.deepEqual(test.iam.requests[0].body, { identifier: 'ünïcode, "quoted" +\\', password: '  spaced  ', appId: APP_ID });
  });

  it('asks IAM outside the write lock, so a backup completes while IAM holds its answer (IAM-6)', async () => {
    const test = await setup();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    test.iam.handler = async (request, response) => { await held; json(200, authorized())(request, response); };
    const signIn = test.signIn();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const backup = await test.app.inject({ method: 'GET', url: '/api/admin/backup', headers: { cookie: test.admin } });
    assert.equal(backup.statusCode, 200);
    release();
    assert.equal((await signIn).statusCode, 200);
  });

  it('is off by default, needs its configuration, and refuses a deactivated AGT member', async () => {
    const off = await setup({ enabledInConfig: false });
    assert.equal((await off.signIn()).json().error, 'iam_disabled');
    assert.equal((await off.app.inject({ method: 'GET', url: '/api/settings/public' })).json().iam.signIn, false);
    assert.equal(off.iam.requests.length, 0, 'no outbound request while it is off');

    const noKey = await setup({ apiKey: null });
    assert.equal((await noKey.signIn()).json().error, 'iam_unavailable');
    const status = (await noKey.app.inject({ method: 'GET', url: '/api/admin/iam', headers: { cookie: noKey.admin } })).json();
    assert.deepEqual(status, { enabled: true, available: false, missing: ['apiKey'] });
    assert.equal(JSON.stringify(status).includes(API_KEY), false);

    const test = await setup();
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/settings/public' })).json().iam.signIn, true);
    const first = await test.signIn();
    const id = first.json().id as string;
    await test.app.inject({ method: 'PUT', url: `/api/admin/members/${id}`, headers: { cookie: test.admin, ...CSRF }, payload: { role: 'Editor', isActive: false } });
    assert.equal((await test.signIn()).json().error, 'invalid_credentials');
  });

  it('lets the Admin only activate, deactivate or delete AGT members (IAM-8)', async () => {
    const test = await setup();
    const signedIn = await test.signIn();
    const id = signedIn.json().id as string;
    const admin = { cookie: test.admin, ...CSRF };
    const role = await test.app.inject({ method: 'PUT', url: `/api/admin/members/${id}`, headers: admin, payload: { role: 'Moderator', isActive: true } });
    assert.equal(role.statusCode, 409);
    assert.equal(role.json().error, 'managed_by_iam');
    const password = await test.app.inject({ method: 'POST', url: `/api/admin/members/${id}/password`, headers: admin, payload: { password: 'a long enough password' } });
    assert.equal(password.json().error, 'managed_by_iam');
    const own = await test.app.inject({
      method: 'POST', url: '/api/member/password', headers: { cookie: cookieFrom(signedIn), ...CSRF },
      payload: { currentPassword: PASSWORD, password: 'a long enough password' },
    });
    assert.equal(own.json().error, 'managed_by_iam');
    const listed = (await test.app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie: test.admin } })).json().items[0];
    assert.deepEqual([listed.username, listed.agtTravellerId, listed.iamPermission], ['ExampleTraveller', '00000000-A0B0-0000', 'WRITE']);
    assert.equal((await test.app.inject({ method: 'DELETE', url: `/api/admin/members/${id}`, headers: admin })).statusCode, 204);
    assert.equal((await test.signIn()).statusCode, 200, 'a deleted AGT member is created again at their next sign-in');
  });

  it('ends AGT members\' sessions when the Admin turns AGT sign-in off, but not local members\'', async () => {
    const test = await setup({ enabledInConfig: false });
    const admin = { cookie: test.admin, ...CSRF };
    const settings = (value: boolean) => test.app.inject({ method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { values: { 'iam.enabled': value } } });
    assert.equal((await settings(true)).statusCode, 200);
    const agt = cookieFrom(await test.signIn());
    await test.app.inject({ method: 'POST', url: '/api/admin/members', headers: admin, payload: { username: 'local', role: 'Editor', password: 'member password 123' } });
    const local = cookieFrom(await test.app.inject({ method: 'POST', url: '/api/member/login', headers: CSRF, payload: { username: 'local', password: 'member password 123' } }));
    await settings(false);
    const session = (cookie: string) => test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie } });
    assert.equal((await session(agt)).statusCode, 401);
    assert.equal((await session(local)).statusCode, 200);
    assert.equal((test.context.db.prepare('SELECT count(*) AS n FROM member_sessions').get() as { n: number }).n, 1, 'the AGT session rows are deleted');
  });

  it('refuses an AGT member\'s session while AGT sign-in is unavailable, and allows it again later', async () => {
    const test = await setup({ enabledInConfig: false });
    const admin = { cookie: test.admin, ...CSRF };
    await test.app.inject({ method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { values: { 'iam.enabled': true } } });
    const cookie = cookieFrom(await test.signIn());
    test.context.iamApiKey = null;
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie } })).statusCode, 401);
    test.context.iamApiKey = API_KEY;
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie } })).statusCode, 200);
  });
});

describe('AGT IAM configuration and answers', () => {
  it('accepts https:// and loopback http:// base URLs only (IAM-2)', () => {
    for (const url of ['https://iam.example.org', 'http://127.0.0.1:4182', 'http://localhost:4182', 'http://[::1]:4182']) {
      assert.doesNotThrow(() => parseConfigText(`iam:\n  baseUrl: '${url}'\n`), url);
    }
    for (const url of ['http://iam.example.org', 'ftp://iam.example.org', 'https://user:pass@iam.example.org', 'https://iam.example.org/?x=1', 'nope']) {
      assert.throws(() => parseConfigText(`iam:\n  baseUrl: '${url}'\n`), ConfigError, url);
    }
    assert.throws(() => parseConfigText('iam:\n  roleMap:\n    WRITE: Admin\n'), ConfigError, 'roles are the app\'s own');
  });

  it('reads expiresIn by its leading number and unit (IAM-4)', () => {
    assert.equal(parseExpiresIn('86400s (24h)'), 86_400);
    assert.equal(parseExpiresIn('24h'), 86_400);
    assert.equal(parseExpiresIn('30d'), 2_592_000);
    assert.equal(parseExpiresIn('90m'), 5_400);
    assert.equal(parseExpiresIn(3600), 3600);
    assert.equal(parseExpiresIn('soon'), undefined);
    assert.equal(parseExpiresIn('0s'), undefined);
    assert.equal(parseExpiresIn(undefined), undefined);
  });
});
