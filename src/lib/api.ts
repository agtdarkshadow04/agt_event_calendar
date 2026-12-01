/**
 * Shapes of the JSON API shared by the server and the browser, plus pure
 * helpers for turning API responses into UI models.
 */
import type { CalendarEvent } from '../types';
import { normalizeEventId } from './validation';
import type { EventStatus } from './validation';
import type { ErrorParams, FieldError } from './errors';

export interface ApiEvent {
  id: string;
  legacyId: string | null;
  name: string;
  start: string;
  end: string | null;
  civilization: string | null;
  type: string;
  description: string | null;
  coverImageId: string | null;
  links: string[];
  galaxy: string;
  region: string;
  system: string;
  planet: string | null;
  portalCode: string;
}

export interface AdminApiEvent extends ApiEvent {
  status: EventStatus;
  submitterAgtUsername: string | null;
  /** The member who submitted the event (spec MEM-6), or null. */
  submittedBy: string | null;
  /** Server only: the submitting member's ID. Response schemas never declare it, so it is never sent. */
  submittedByMemberId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiHoliday {
  id: string;
  name: string;
  civilization: string;
  date: string;
  type: string;
}

export interface AdminApiHoliday extends ApiHoliday {
  published: boolean;
}

export interface ApiChangeLogEntry {
  id: string;
  date: string;
  changes: string;
}

export interface AdminApiChangeLogEntry extends ApiChangeLogEntry {
  published: boolean;
}

export interface PublicSettings {
  siteTitle: string;
  supportUrl: string;
  glyphToolUrl: string;
  submissionsEnabled: boolean;
  maxImageBytes: number;
  /** AGT sign-in (spec IAM-1): `signIn` is true while it is on and configured. */
  iam: { signIn: boolean };
}

/** Member roles, least powerful first (spec MEM-1). */
export const MEMBER_ROLES = ['Editor', 'Moderator'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export type AuthSource = 'local' | 'agt_iam';

export function isMemberRole(value: unknown): value is MemberRole {
  return typeof value === 'string' && (MEMBER_ROLES as readonly string[]).includes(value);
}

/** Whether `role` is at least `minimum` (spec MEM-1). The server authorizes with it; the UI only hides controls. */
export function roleAtLeast(role: MemberRole, minimum: MemberRole): boolean {
  return MEMBER_ROLES.indexOf(role) >= MEMBER_ROLES.indexOf(minimum);
}

/** The signed-in member (spec MEM-6). An AGT member's `username` is their Traveller Name. */
export interface ApiMember {
  id: string;
  username: string;
  role: MemberRole;
  authSource: AuthSource;
}

/** A member as the Admin sees them (spec MEM-7). */
export interface AdminApiMember extends ApiMember {
  isActive: boolean;
  agtTravellerId: string | null;
  iamPermission: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * An event as a member sees it: their own submissions, or the moderation queue (Moderators). `submittedBy` is the
 * submitting member's username, null for an anonymous submission, whose AGT username only the Admin sees.
 */
export interface MemberApiEvent extends ApiEvent {
  status: EventStatus;
  submittedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ApiErrorBody {
  error: string;
  message: string;
  fields?: FieldError[];
  /** Values the message needs, e.g. `{ retryAfterSeconds }` for `maintenance` (API-6). */
  params?: ErrorParams;
}

export function imageUrl(imageId: string): string {
  return `/api/images/${encodeURIComponent(imageId)}`;
}

export function toCalendarEvent(event: ApiEvent): CalendarEvent {
  return {
    id: event.id,
    legacyId: event.legacyId,
    name: event.name,
    start: new Date(event.start),
    end: event.end ? new Date(event.end) : null,
    civilization: event.civilization,
    type: event.type,
    description: event.description,
    coverImageUrl: event.coverImageId ? imageUrl(event.coverImageId) : null,
    links: event.links,
    galaxy: event.galaxy,
    region: event.region,
    system: event.system,
    planet: event.planet,
    portalCode: event.portalCode,
  };
}

/**
 * Resolves an event ID from a deep link or bookmark. UUIDs match `id`;
 * legacy 4-hex IDs match `legacyId`. Returns null when nothing matches.
 */
export function findEventByAnyId<T extends { id: string; legacyId: string | null }>(
  events: T[],
  value: string,
): T | null {
  const id = normalizeEventId(value);
  if (!id) return null;
  return events.find((event) =>
    id.length === 4 ? event.legacyId?.toUpperCase() === id : event.id.toLowerCase() === id,
  ) ?? null;
}
