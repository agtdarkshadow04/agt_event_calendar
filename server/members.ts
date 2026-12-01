/**
 * Member accounts (AGT web app spec 7.0.0 §9.4) and AGT members (§9.5), ported from AGT Galactic Trivia. Anything
 * that ends a member's access ends their sessions (AUTH-4).
 */
import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { AdminApiMember, MemberRole } from '../src/lib/api';
import { isUuidV4, validateMemberUsername, validateNewPassword } from '../src/lib/validation';
import { fieldError } from '../src/lib/errors';
import type { FieldError } from '../src/lib/errors';
import type { AppContext } from './context';
import { setting } from './context';
import { HttpError } from './http';
import { iamDisabled, iamStatus, iamUnavailable, invalidIamCredentials } from './iam';
import type { IamStatus, IamTraveller, IamVerifier } from './iam';
import { checkMemberPassword, hashPassword } from './passwords';
import * as repo from './repository';

/** AGT sign-in's status from the config, the API key and the effective `iam.enabled` (spec IAM-1). */
export function iamAvailability(context: AppContext): IamStatus {
  return iamStatus(context.config, context.iamApiKey, setting(context, 'iam.enabled'));
}

export const iamAvailable = (context: AppContext): boolean => iamAvailability(context).available;

export function invalidCredentials(): never {
  throw new HttpError(401, 'invalid_credentials', 'The username or password is incorrect.');
}

function validation(errors: FieldError[]): never {
  throw new HttpError(400, 'validation_failed', errors.map((error) => error.message).join(' '), errors);
}

export function managedByIam(): never {
  throw new HttpError(409, 'managed_by_iam', 'AGT IAM manages this member: only activate, deactivate or delete them here.');
}

function notFound(): never {
  throw new HttpError(404, 'not_found', 'The member does not exist.');
}

/** A dummy hash, so a sign-in without a local hash to check takes as long as one with (spec MEM-3, AUTH-3). */
let dummyHash: Promise<string> | null = null;
const dummyPasswordHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')));

/**
 * Step 1 of a local sign-in, before the data write: the active local member whose username (trimmed, lowercased)
 * and password match. Every failure is the same `401 invalid_credentials`.
 */
export async function verifyMemberLogin(
  context: AppContext,
  log: FastifyBaseLogger,
  username: string,
  password: string,
): Promise<AdminApiMember> {
  const normalized = username.trim().toLowerCase();
  const found = normalized.length <= 64 ? repo.localMemberByUsername(context.db, normalized) : null;
  const matches = await checkMemberPassword(log, password, found?.passwordHash ?? await dummyPasswordHash());
  if (!found || !matches || !found.member.isActive) invalidCredentials();
  return found.member;
}

/**
 * Step 1 of an AGT sign-in (spec IAM-6), before the data write, so a slow AGT IAM never holds the write lock: checks
 * that AGT sign-in is on and configured, then asks IAM. The password goes only to IAM.
 */
export async function verifyIamLogin(
  context: AppContext,
  iam: IamVerifier,
  travellerName: string,
  password: string,
): Promise<IamTraveller> {
  const status = iamAvailability(context);
  if (!status.enabled) throw iamDisabled();
  if (!status.available) throw iamUnavailable();
  return iam.verify(travellerName, password);
}

/**
 * Step 2, inside the data write (spec IAM-7): creates the AGT member at their first sign-in, or refreshes their name,
 * tier and role; a changed role ends their other sessions (AUTH-4). A member the Admin deactivated cannot sign in and
 * nothing changes.
 */
export function completeIamLogin(context: AppContext, traveller: IamTraveller): AdminApiMember {
  if (!iamAvailable(context)) throw iamDisabled();
  return context.db.transaction(() => {
    const input = { travellerId: traveller.travellerId, travellerName: traveller.travellerName, permission: traveller.permission, role: traveller.role };
    const existing = repo.memberByTravellerId(context.db, traveller.travellerId);
    if (existing && !existing.isActive) invalidIamCredentials();
    if (!existing) return repo.insertIamMember(context.db, input);
    const member = repo.updateIamMember(context.db, existing.id, input);
    if (existing.role !== member.role) repo.deleteMemberSessions(context.db, existing.id);
    return member;
  })();
}

/** A local member changes their own password: every session of theirs ends (AUTH-4); the route starts a new one. */
export async function changeOwnPassword(
  context: AppContext,
  log: FastifyBaseLogger,
  member: AdminApiMember,
  currentPassword: string,
  password: string,
): Promise<void> {
  if (member.authSource !== 'local') managedByIam();
  const stored = repo.localMemberPasswordHash(context.db, member.id);
  if (!stored || !(await checkMemberPassword(log, currentPassword, stored))) {
    throw new HttpError(401, 'invalid_credentials', 'The current password is incorrect.');
  }
  const next = validateNewPassword(password);
  if (!next.ok) validation(next.errors);
  const passwordHash = await hashPassword(password);
  context.db.transaction(() => {
    repo.updateMemberPassword(context.db, member.id, passwordHash);
    repo.deleteMemberSessions(context.db, member.id);
  })();
}

// ---------------------------------------------------------------- the Admin's Members tab (spec MEM-7)

/** API-8: the opaque cursor of a newest-first page, the position after its last item. */
export function encodeCursor(position: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { createdAt: string; id: string } | null {
  if (cursor === undefined) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string' && isUuidV4(value[1])) {
      return { createdAt: value[0], id: value[1] };
    }
  } catch {
    // An unreadable cursor is the same as a wrong one.
  }
  throw new HttpError(400, 'invalid_request', 'The cursor is not valid.');
}

export function listMembers(context: AppContext, query: { limit?: number; cursor?: string; q?: string }) {
  const page = repo.listMembers(context.db, { limit: query.limit ?? 50, after: decodeCursor(query.cursor), search: (query.q ?? '').trim() });
  const last = page.members.at(-1);
  return { items: page.members, nextCursor: page.more && last ? encodeCursor(last) : null };
}

export function getMemberOrThrow(context: AppContext, id: string): AdminApiMember {
  const member = isUuidV4(id) ? repo.getMember(context.db, id.toLowerCase()) : null;
  if (!member) notFound();
  return member;
}

export async function createLocalMember(context: AppContext, input: { username: string; role: MemberRole; password: string }): Promise<AdminApiMember> {
  const username = validateMemberUsername(input.username);
  const password = validateNewPassword(input.password);
  const problems = [...(username.ok ? [] : username.errors), ...(password.ok ? [] : password.errors)];
  if (username.ok && repo.usernameTaken(context.db, username.value)) {
    problems.push(fieldError('username', 'duplicate', 'Username'));
  }
  if (!username.ok || problems.length) validation(problems);
  const passwordHash = await hashPassword(input.password);
  return repo.insertLocalMember(context.db, { username: username.value, role: input.role, passwordHash });
}

/**
 * Replaces the role and the active flag. A role change or a deactivation ends the member's sessions (AUTH-4). AGT IAM
 * sets an AGT member's role, so for them only the active flag may change (`409 managed_by_iam`, spec IAM-8).
 */
export function replaceMember(context: AppContext, id: string, input: { role: MemberRole; isActive: boolean }): { member: AdminApiMember; changed: string[] } {
  const current = getMemberOrThrow(context, id);
  const changed = (['role', 'isActive'] as const).filter((key) => current[key] !== input[key]);
  if (current.authSource === 'agt_iam' && changed.includes('role')) managedByIam();
  const member = context.db.transaction(() => {
    const updated = repo.updateMember(context.db, current.id, input);
    if (changed.includes('role') || !input.isActive) repo.deleteMemberSessions(context.db, current.id);
    return updated;
  })();
  return { member, changed };
}

/** Sets a local member's password and ends their sessions (AUTH-4). */
export async function setMemberPassword(context: AppContext, id: string, password: string): Promise<AdminApiMember> {
  const member = getMemberOrThrow(context, id);
  if (member.authSource !== 'local') managedByIam();
  const next = validateNewPassword(password);
  if (!next.ok) validation(next.errors);
  const passwordHash = await hashPassword(password);
  context.db.transaction(() => {
    repo.updateMemberPassword(context.db, member.id, passwordHash);
    repo.deleteMemberSessions(context.db, member.id);
  })();
  return getMemberOrThrow(context, member.id);
}

/** Deletes a member and, with them, their sessions (AUTH-4). Their events stay, without a submitter. */
export function deleteMember(context: AppContext, id: string): AdminApiMember {
  const member = getMemberOrThrow(context, id);
  repo.deleteMember(context.db, member.id);
  return member;
}
