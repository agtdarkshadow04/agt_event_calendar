import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { roleAtLeast } from './api';
import { canEditMemberEvent, canWithdrawMemberEvent, nextModerationStatus } from './memberEvents';

describe('member roles and event rules (#79, spec MEM-1)', () => {
  it('orders the roles', () => {
    assert.equal(roleAtLeast('Moderator', 'Editor'), true);
    assert.equal(roleAtLeast('Editor', 'Moderator'), false);
    assert.equal(roleAtLeast('Editor', 'Editor'), true);
  });

  it('lets Editors edit and withdraw only their own pending events, and Moderators edit any pending one', () => {
    assert.equal(canEditMemberEvent('Editor', true, 'pending'), true);
    assert.equal(canEditMemberEvent('Editor', false, 'pending'), false);
    assert.equal(canEditMemberEvent('Editor', true, 'published'), false);
    assert.equal(canEditMemberEvent('Moderator', false, 'pending'), true);
    assert.equal(canWithdrawMemberEvent(true, 'pending'), true);
    assert.equal(canWithdrawMemberEvent(true, 'rejected'), false);
    assert.equal(canWithdrawMemberEvent(false, 'pending'), false);
  });

  it('allows only the moderation steps: approve or reject a pending event, unpublish a published one', () => {
    assert.equal(nextModerationStatus('pending', 'published'), true);
    assert.equal(nextModerationStatus('pending', 'rejected'), true);
    assert.equal(nextModerationStatus('published', 'unpublished'), true);
    assert.equal(nextModerationStatus('rejected', 'published'), false);
    assert.equal(nextModerationStatus('pending', 'unpublished'), false);
    assert.equal(nextModerationStatus('unpublished', 'published'), false);
  });
});
