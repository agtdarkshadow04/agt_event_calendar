import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { canEditMemberEvent, canWithdrawMemberEvent, nextModerationStatus } from '../../src/lib/memberEvents';
import { CSRF, JPEG, createMember, createTestServer, memberLogin, multipart, setupAdmin, solveAltcha, validEvent } from './helpers';
import type { TestServer } from './helpers';

const servers: TestServer[] = [];
after(async () => { for (const server of servers) await server.close(); });

/** A server with an Admin, two Editors and a Moderator, each signed in. */
async function server(config?: string) {
  const test = await createTestServer({ config });
  servers.push(test);
  const admin = await setupAdmin(test);
  for (const [username, role] of [['editor', 'Editor'], ['other', 'Editor'], ['mod', 'Moderator']] as const) {
    await createMember(test, admin, { username, role });
  }
  return {
    ...test,
    admin,
    editor: await memberLogin(test, 'editor'),
    other: await memberLogin(test, 'other'),
    mod: await memberLogin(test, 'mod'),
  };
}

type Test = Awaited<ReturnType<typeof server>>;

function submit(test: Test, cookie: string, options: { cover?: boolean; event?: object; csrf?: boolean } = {}) {
  const body = multipart(
    { event: JSON.stringify(options.event ?? validEvent) },
    options.cover ? [{ name: 'cover', fileName: 'cover.jpg', contentType: 'image/jpeg', data: JPEG }] : [],
  );
  return test.app.inject({
    method: 'POST', url: '/api/member/events', payload: body.payload,
    headers: { cookie, ...(options.csrf === false ? {} : CSRF), ...body.headers },
  });
}

const get = (test: Test, cookie: string, url: string) => test.app.inject({ method: 'GET', url, headers: { cookie } });
const setStatus = (test: Test, cookie: string, id: string, status: string) =>
  test.app.inject({ method: 'POST', url: `/api/member/events/${id}/status`, headers: { cookie, ...CSRF }, payload: { status } });

describe('member event rules (#79)', () => {
  it('lets Editors edit and withdraw only their own pending events, and Moderators edit any pending one', () => {
    assert.equal(canEditMemberEvent('Editor', true, 'pending'), true);
    assert.equal(canEditMemberEvent('Editor', false, 'pending'), false);
    assert.equal(canEditMemberEvent('Editor', true, 'published'), false);
    assert.equal(canEditMemberEvent('Moderator', false, 'pending'), true);
    assert.equal(canWithdrawMemberEvent(true, 'pending'), true);
    assert.equal(canWithdrawMemberEvent(true, 'rejected'), false);
    assert.equal(canWithdrawMemberEvent(false, 'pending'), false);
    assert.equal(nextModerationStatus('pending', 'published'), true);
    assert.equal(nextModerationStatus('pending', 'rejected'), true);
    assert.equal(nextModerationStatus('published', 'unpublished'), true);
    assert.equal(nextModerationStatus('rejected', 'published'), false);
    assert.equal(nextModerationStatus('pending', 'unpublished'), false);
  });
});

describe('members\' events (#79)', () => {
  it('lets a member submit without ALTCHA, lists their own submissions and keeps the cover private', async () => {
    const test = await server();
    const response = await submit(test, test.editor, { cover: true });
    assert.equal(response.statusCode, 201, response.body);
    const { event } = response.json();
    assert.equal(event.status, 'pending');
    assert.equal(event.submittedBy, 'editor');
    assert.equal('submitterAgtUsername' in event, false);

    const mine = (await get(test, test.editor, '/api/member/events')).json();
    assert.deepEqual(mine.items.map((item: { id: string }) => item.id), [event.id]);
    assert.equal((await get(test, test.other, '/api/member/events')).json().items.length, 0);

    const image = `/api/images/${event.coverImageId}`;
    assert.equal((await test.app.inject({ method: 'GET', url: image })).statusCode, 404, 'visitors do not see pending covers');
    assert.equal((await get(test, test.other, image)).statusCode, 404, 'nor other Editors');
    assert.equal((await get(test, test.editor, image)).statusCode, 200, 'the submitter does');
    assert.equal((await get(test, test.mod, image)).statusCode, 200, 'and Moderators');

    const admin = (await get(test, test.admin, `/api/admin/events/${event.id}`)).json();
    assert.equal(admin.submittedBy, 'editor', 'the Admin sees the submitting member');

    const audit = test.context.logs.listAudit({ action: 'submitMemberEvent' }, 5).items[0];
    assert.equal(audit.actorType, 'member');
    assert.equal(audit.actor, 'editor');
  });

  it('needs a member session and the CSRF header, and respects submissions.enabled', async () => {
    const test = await server();
    const body = multipart({ event: JSON.stringify(validEvent) });
    const anonymous = await test.app.inject({ method: 'POST', url: '/api/member/events', payload: body.payload, headers: { ...CSRF, ...body.headers } });
    assert.equal(anonymous.statusCode, 401);
    assert.equal((await submit(test, test.editor, { csrf: false })).statusCode, 403);
    await test.app.inject({ method: 'PUT', url: '/api/admin/settings', headers: { cookie: test.admin, ...CSRF }, payload: { values: { 'submissions.enabled': false } } });
    const closed = await submit(test, test.editor);
    assert.equal(closed.statusCode, 403);
    assert.equal(closed.json().error, 'submissions_closed');
    const invalid = await (async () => {
      await test.app.inject({ method: 'PUT', url: '/api/admin/settings', headers: { cookie: test.admin, ...CSRF }, payload: { values: { 'submissions.enabled': true } } });
      return submit(test, test.editor, { event: { ...validEvent, name: '' } });
    })();
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().fields[0].field, 'name');
  });

  it('limits member submissions per member with submissions.rateLimit', async () => {
    const test = await server('submissions:\n  rateLimit:\n    max: 2\n');
    assert.equal((await submit(test, test.editor)).statusCode, 201);
    assert.equal((await submit(test, test.editor)).statusCode, 201);
    const limited = await submit(test, test.editor);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error, 'rate_limited');
    assert.equal((await submit(test, test.other)).statusCode, 201, 'another member from the same address has their own limit');
  });

  it('lets the submitter edit and withdraw their pending event, and nobody else but Moderators', async () => {
    const test = await server();
    const { event } = (await submit(test, test.editor, { cover: true })).json();
    const put = (cookie: string, payload: object) =>
      test.app.inject({ method: 'PUT', url: `/api/member/events/${event.id}`, headers: { cookie, ...CSRF }, payload });

    assert.equal((await put(test.other, validEvent)).statusCode, 404, 'another Editor cannot see it');
    const edited = await put(test.editor, { ...validEvent, name: 'Renamed', coverImageId: event.coverImageId });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().event.name, 'Renamed');
    assert.equal(edited.json().event.coverImageId, event.coverImageId, 'the cover is kept');
    const foreignCover = await put(test.editor, { ...validEvent, coverImageId: '33333333-3333-4333-8333-333333333333' });
    assert.equal(foreignCover.json().fields[0].code, 'image_not_found');
    const byModerator = await put(test.mod, { ...validEvent, name: 'Fixed by a moderator' });
    assert.equal(byModerator.statusCode, 200);
    assert.equal(byModerator.json().event.coverImageId, null, 'leaving out the cover removes it');

    const withdraw = (cookie: string) => test.app.inject({ method: 'DELETE', url: `/api/member/events/${event.id}`, headers: { cookie, ...CSRF } });
    assert.equal((await withdraw(test.mod)).statusCode, 403, 'only the submitter withdraws');
    assert.equal((await withdraw(test.editor)).statusCode, 204);
    assert.equal((await get(test, test.admin, `/api/admin/events/${event.id}`)).statusCode, 404);
  });

  it('lets Moderators review the queue, approve, reject and unpublish, and refuses Editors', async () => {
    const test = await server();
    const { event: first } = (await submit(test, test.editor)).json();
    const { event: second } = (await submit(test, test.other)).json();
    // An anonymous submission is in the queue too, without its submitter's AGT username.
    const body = multipart({ event: JSON.stringify(validEvent), agtUsername: 'Hidden42', altcha: await solveAltcha(test) });
    const anonymous = await test.app.inject({ method: 'POST', url: '/api/submissions', payload: body.payload, headers: body.headers });
    assert.equal(anonymous.statusCode, 201, anonymous.body);

    assert.equal((await get(test, test.editor, '/api/member/moderation')).statusCode, 403);
    const queue = await get(test, test.mod, '/api/member/moderation');
    assert.equal(queue.statusCode, 200);
    assert.equal(queue.json().items.length, 3);
    assert.equal(queue.body.includes('Hidden42'), false, 'Moderators never see an anonymous submitter\'s AGT username');

    assert.equal((await setStatus(test, test.editor, first.id, 'published')).statusCode, 403);
    const approved = await setStatus(test, test.mod, first.id, 'published');
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal((await test.app.inject({ method: 'GET', url: `/api/events/${first.id}` })).statusCode, 200);
    assert.equal((await setStatus(test, test.mod, second.id, 'rejected')).json().event.status, 'rejected');
    assert.equal((await setStatus(test, test.mod, second.id, 'published')).statusCode, 409, 'a rejected event stays rejected');
    assert.equal((await setStatus(test, test.mod, first.id, 'unpublished')).json().event.status, 'unpublished');
    assert.equal((await test.app.inject({ method: 'GET', url: `/api/events/${first.id}` })).statusCode, 404);
    assert.equal((await get(test, test.mod, '/api/member/moderation')).json().items.length, 1);

    const audit = test.context.logs.listAudit({ action: 'moderateMemberEvent', outcome: 'success' }, 5).items;
    assert.equal(audit[0].actor, 'mod');
  });

  it('keeps a deleted member\'s events, without a submitter', async () => {
    const test = await server();
    const { event } = (await submit(test, test.editor)).json();
    const members = (await get(test, test.admin, '/api/admin/members?q=editor')).json().items;
    await test.app.inject({ method: 'DELETE', url: `/api/admin/members/${members[0].id}`, headers: { cookie: test.admin, ...CSRF } });
    const kept = (await get(test, test.admin, `/api/admin/events/${event.id}`)).json();
    assert.equal(kept.name, validEvent.name);
    assert.equal(kept.submittedBy, null);
  });

  it('limits member sign-in attempts with rateLimits.login, apart from the Admin\'s', async () => {
    const test = await createTestServer({ config: 'rateLimits:\n  login:\n    max: 2\n' });
    servers.push(test);
    await setupAdmin(test);
    const attempt = () => test.app.inject({ method: 'POST', url: '/api/member/login', headers: CSRF, payload: { username: 'nobody', password: 'wrong password!!' } });
    assert.equal((await attempt()).statusCode, 401);
    assert.equal((await attempt()).statusCode, 401);
    const limited = await attempt();
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error, 'rate_limited');
    // Each sign-in route has its own counter (SEC-7), so the Admin's sign-in still works.
    const admin = await test.app.inject({ method: 'POST', url: '/api/admin/login', headers: CSRF, payload: { username: 'admin', password: 'correct horse battery staple' } });
    assert.equal(admin.statusCode, 200);
  });
});
