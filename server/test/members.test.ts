import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { openSafeZip } from '../zip';
import {
  CSRF, MEMBER_PASSWORD, cookieFrom, createMember, createTestServer, memberLogin, multipart, setupAdmin,
} from './helpers';
import type { TestServer } from './helpers';

const servers: TestServer[] = [];
after(async () => { for (const server of servers) await server.close(); });

async function server(config?: string) {
  const created = await createTestServer({ config });
  servers.push(created);
  const admin = await setupAdmin(created);
  return { ...created, admin };
}

type Test = Awaited<ReturnType<typeof server>>;

const session = (test: Test, cookie: string) =>
  test.app.inject({ method: 'GET', url: '/api/member/session', headers: { cookie } });

const adminPut = (test: Test, id: string, payload: object) =>
  test.app.inject({ method: 'PUT', url: `/api/admin/members/${id}`, headers: { cookie: test.admin, ...CSRF }, payload });

describe('member accounts (spec §9.4)', () => {
  it('lets the Admin create a local member who signs in with a member session', async () => {
    const test = await server();
    const id = await createMember(test, test.admin, { username: '  Atlas.Walker ', role: 'Moderator' });
    const response = await test.app.inject({
      method: 'POST', url: '/api/member/login', headers: CSRF, payload: { username: ' ATLAS.walker ', password: MEMBER_PASSWORD },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { id, username: 'atlas.walker', role: 'Moderator', authSource: 'local' });
    const setCookie = String(response.headers['set-cookie']);
    assert.match(setCookie, /^agt_event_calendar_member_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);

    const cookie = cookieFrom(response);
    assert.equal((await session(test, cookie)).json().username, 'atlas.walker');
    const stored = test.context.db.prepare('SELECT token_hash FROM member_sessions').all() as { token_hash: string }[];
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].token_hash, cookie.split('=')[1], 'only the token hash is stored (MEM-4)');

    const logout = await test.app.inject({ method: 'POST', url: '/api/member/logout', headers: { cookie, ...CSRF } });
    assert.equal(logout.statusCode, 204);
    assert.equal((await session(test, cookie)).statusCode, 401);
  });

  it('answers every failed sign-in the same, and records only the username in the audit log', async () => {
    const test = await server();
    const id = await createMember(test, test.admin, { username: 'atlas' });
    await adminPut(test, id, { role: 'Editor', isActive: true });
    const attempt = (username: string, password: string) =>
      test.app.inject({ method: 'POST', url: '/api/member/login', headers: CSRF, payload: { username, password } });
    for (const response of [await attempt('nobody', MEMBER_PASSWORD), await attempt('atlas', 'wrong password!!')]) {
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error, 'invalid_credentials');
    }
    await adminPut(test, id, { role: 'Editor', isActive: false });
    assert.equal((await attempt('atlas', MEMBER_PASSWORD)).json().error, 'invalid_credentials', 'a deactivated member cannot sign in');
    assert.equal((await test.app.inject({ method: 'POST', url: '/api/member/login', payload: { username: 'atlas', password: MEMBER_PASSWORD } })).statusCode,
      403, 'sign-in needs the CSRF header (SEC-5)');

    await adminPut(test, id, { role: 'Editor', isActive: true });
    await memberLogin(test, 'atlas');
    const entries = test.context.logs.listAudit({ action: 'memberLogin' }, 50).items;
    const success = entries.find((entry) => entry.outcome === 'success')!;
    assert.equal(success.actorType, 'member');
    assert.equal(success.actor, 'atlas');
    assert.equal(JSON.stringify(entries).includes(MEMBER_PASSWORD), false, 'no password in the audit log');
  });

  it('keeps the two cookies apart: neither grants the other (MEM-5)', async () => {
    const test = await server();
    await createMember(test, test.admin, { username: 'atlas' });
    const member = await memberLogin(test, 'atlas');
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie: member } })).statusCode, 401);
    assert.equal((await session(test, test.admin)).statusCode, 401);
    const both = `${test.admin}; ${member}`;
    assert.equal((await session(test, both)).statusCode, 200);
    const memberWrite = await test.app.inject({ method: 'POST', url: '/api/member/logout', headers: { cookie: member } });
    assert.equal(memberWrite.statusCode, 403, 'member writes need the CSRF header');
    const denied = test.context.logs.listAudit({ action: 'listMembers' }, 10).items;
    assert.equal(denied[0]?.outcome, 'denied', 'admin 401s are audited');
  });

  it('enforces local username and password rules and unique usernames (MEM-3)', async () => {
    const test = await server();
    const create = (payload: object) =>
      test.app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: test.admin, ...CSRF }, payload });
    for (const [username, code] of [['ab', 'too_short'], ['a'.repeat(65), 'too_long'], ['bad name', 'invalid_format'], ['', 'required']]) {
      const response = await create({ username, role: 'Editor', password: MEMBER_PASSWORD });
      assert.equal(response.statusCode, 400, username);
      assert.equal(response.json().fields[0].code, code, username);
    }
    const short = await create({ username: 'atlas', role: 'Editor', password: 'short' });
    assert.equal(short.json().fields[0].code, 'too_short');
    assert.equal((await create({ username: 'atlas', role: 'Editor', password: MEMBER_PASSWORD })).statusCode, 201);
    const duplicate = await create({ username: 'ATLAS', role: 'Editor', password: MEMBER_PASSWORD });
    assert.equal(duplicate.statusCode, 400);
    assert.equal(duplicate.json().fields[0].code, 'duplicate');
  });

  it('ends a member\'s sessions whenever the Admin changes their access (AUTH-4)', async () => {
    const test = await server();
    const id = await createMember(test, test.admin, { username: 'atlas' });
    const signedOut = async (change: () => Promise<{ statusCode: number }>, label: string) => {
      const cookie = await memberLogin(test, 'atlas');
      const response = await change();
      assert.ok(response.statusCode < 300, label);
      assert.equal((await session(test, cookie)).statusCode, 401, label);
    };
    await signedOut(() => adminPut(test, id, { role: 'Moderator', isActive: true }), 'role change');
    await signedOut(async () => {
      const response = await adminPut(test, id, { role: 'Moderator', isActive: false });
      await adminPut(test, id, { role: 'Moderator', isActive: true });
      return response;
    }, 'deactivation');
    await signedOut(() => test.app.inject({
      method: 'POST', url: `/api/admin/members/${id}/password`, headers: { cookie: test.admin, ...CSRF }, payload: { password: MEMBER_PASSWORD },
    }), 'password reset');
    const kept = await memberLogin(test, 'atlas');
    const unchanged = await adminPut(test, id, { role: 'Moderator', isActive: true });
    assert.equal(unchanged.statusCode, 200);
    assert.equal((await session(test, kept)).statusCode, 200, 'an unchanged role keeps the session');
    await signedOut(() => test.app.inject({ method: 'DELETE', url: `/api/admin/members/${id}`, headers: { cookie: test.admin, ...CSRF } }), 'deletion');
    assert.equal((await test.app.inject({ method: 'GET', url: `/api/admin/members?q=atlas`, headers: { cookie: test.admin } })).json().items.length, 0);
  });

  it('lets a local member change their own password, ending their other sessions', async () => {
    const test = await server();
    await createMember(test, test.admin, { username: 'atlas' });
    const other = await memberLogin(test, 'atlas');
    const current = await memberLogin(test, 'atlas');
    const change = (payload: object) =>
      test.app.inject({ method: 'POST', url: '/api/member/password', headers: { cookie: current, ...CSRF }, payload });
    assert.equal((await change({ currentPassword: 'wrong password!!', password: 'a brand new password' })).statusCode, 401);
    assert.equal((await change({ currentPassword: MEMBER_PASSWORD, password: 'short' })).json().fields[0].code, 'too_short');
    const response = await change({ currentPassword: MEMBER_PASSWORD, password: 'a brand new password' });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await session(test, other)).statusCode, 401);
    assert.equal((await session(test, cookieFrom(response))).statusCode, 200, 'the caller gets a new session');
    await memberLogin(test, 'atlas', 'a brand new password');
  });

  it('pages the members list newest first with an opaque cursor (API-8)', async () => {
    const test = await server();
    for (const name of ['one', 'two', 'three']) await createMember(test, test.admin, { username: `member-${name}` });
    const list = (query: string) => test.app.inject({ method: 'GET', url: `/api/admin/members?${query}`, headers: { cookie: test.admin } }).then((r) => r.json());
    const first = await list('limit=2');
    assert.deepEqual(first.items.map((member: { username: string }) => member.username), ['member-three', 'member-two']);
    const second = await list(`limit=2&cursor=${first.nextCursor}`);
    assert.deepEqual(second.items.map((member: { username: string }) => member.username), ['member-one']);
    assert.equal(second.nextCursor, null);
    assert.equal((await test.app.inject({ method: 'GET', url: '/api/admin/members?cursor=nope', headers: { cookie: test.admin } })).statusCode, 400);
  });

  it('never backs up member sessions, and a restore signs every member out (MEM-9)', async () => {
    const test = await server();
    await createMember(test, test.admin, { username: 'atlas' });
    const member = await memberLogin(test, 'atlas');
    const backup = await test.app.inject({ method: 'GET', url: '/api/admin/backup', headers: { cookie: test.admin } });
    assert.equal(backup.statusCode, 200);
    const zipFile = path.join(test.dir, 'backup.zip');
    writeFileSync(zipFile, backup.rawPayload);
    const zip = await openSafeZip(zipFile, { maxEntries: 1000, maxUncompressedBytes: 1e9 });
    const entry = zip.entries.find((candidate) => candidate.name === 'database.sqlite')!;
    const dbFile = path.join(test.dir, 'snapshot.sqlite');
    writeFileSync(dbFile, await zip.read(entry));
    zip.close();
    const snapshot = new Database(dbFile, { readonly: true });
    assert.equal((snapshot.prepare('SELECT count(*) AS n FROM members').get() as { n: number }).n, 1, 'members are data');
    assert.equal((snapshot.prepare('SELECT count(*) AS n FROM member_sessions').get() as { n: number }).n, 0);
    snapshot.close();

    const body = multipart({ action: 'restore' }, [{ name: 'backup', fileName: 'backup.zip', contentType: 'application/zip', data: backup.rawPayload }]);
    const restore = await test.app.inject({ method: 'POST', url: '/api/admin/restore', payload: body.payload, headers: { cookie: test.admin, ...CSRF, ...body.headers } });
    assert.equal(restore.statusCode, 200, restore.body);
    assert.equal((await session(test, member)).statusCode, 401);
    await memberLogin(test, 'atlas');
  });
});
