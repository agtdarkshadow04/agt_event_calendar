/**
 * Who may do what with a member's event (#79, spec MEM-1). The server enforces these rules; the UI uses them only
 * to show the allowed actions.
 */
import { roleAtLeast } from './api';
import type { MemberRole } from './api';
import type { EventStatus } from './validation';

/** An Editor edits their own pending event; a Moderator any pending one. */
export function canEditMemberEvent(role: MemberRole, own: boolean, status: EventStatus): boolean {
  return status === 'pending' && (own || roleAtLeast(role, 'Moderator'));
}

/** Only the submitter withdraws (deletes) their own event, and only while it is pending. */
export function canWithdrawMemberEvent(own: boolean, status: EventStatus): boolean {
  return own && status === 'pending';
}

/** The statuses a Moderator may set: approve or reject a pending event, unpublish a published one. */
export const MODERATION_STEPS: Readonly<Record<EventStatus, readonly EventStatus[]>> = {
  pending: ['published', 'rejected'],
  published: ['unpublished'],
  unpublished: [],
  rejected: [],
};

export function nextModerationStatus(from: EventStatus, to: EventStatus): boolean {
  return MODERATION_STEPS[from].includes(to);
}
