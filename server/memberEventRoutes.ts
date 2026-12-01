/**
 * Members' events (#79): Editors submit events without ALTCHA and manage their own while they are pending; Moderators
 * also review the pending queue, approve, reject and unpublish (spec MEM-1: roles are checked here, on the server).
 * The authentication hook has set `request.member` and checked the CSRF header.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { roleAtLeast } from '../src/lib/api';
import type { AdminApiEvent, AdminApiMember } from '../src/lib/api';
import { canEditMemberEvent, canWithdrawMemberEvent, nextModerationStatus } from '../src/lib/memberEvents';
import { isUuidV4, validateEventInput } from '../src/lib/validation';
import { fieldError } from '../src/lib/errors';
import { changedFields, setAudit } from './audit';
import type { AppContext } from './context';
import { setting } from './context';
import { HttpError, readMultipart } from './http';
import { removeImageFile, validateImage, writeImageFile } from './images';
import { decodeCursor, encodeCursor } from './members';
import { SECURITY, errorResponses } from './openapi';
import {
  deleteEvent, getEvent, insertEvent, insertImage, listEventPage, setEventStatus, toMemberEvent, updateEvent,
} from './repository';
import {
  IdParams, MemberEventInputSchema, MemberEventPageSchema, MemberEventResultSchema, MemberSubmissionFormSchema,
  ModerationStatusSchema, NoContent, PageQuery,
} from './schemas';

function forbidden(): never {
  throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
}

function notFound(): never {
  throw new HttpError(404, 'not_found', 'Event not found.');
}

export async function registerMemberEventRoutes(fastify: FastifyInstance, context: AppContext): Promise<void> {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const member = (request: FastifyRequest): AdminApiMember => request.member!;
  const read = (operationId: string, summary: string) => ({ operationId, tags: ['members'], summary, security: SECURITY.memberRead });
  const write = (operationId: string, summary: string) => ({ operationId, tags: ['members'], summary, security: SECURITY.memberWrite });

  /** An event the member may see: their own, or any for a Moderator. Others answer 404, as if it did not exist. */
  const isOwn = (event: AdminApiEvent, viewer: AdminApiMember) => event.submittedByMemberId === viewer.id;
  const visibleEvent = (request: FastifyRequest<{ Params: { id: string } }>): AdminApiEvent => {
    const event = isUuidV4(request.params.id) ? getEvent(context.db, request.params.id.toLowerCase()) : null;
    if (!event) notFound();
    const viewer = member(request);
    if (!isOwn(event, viewer) && !roleAtLeast(viewer.role, 'Moderator')) notFound();
    return event;
  };

  const page = (filter: { submittedBy?: string; status?: 'pending' }, query: { limit?: number; cursor?: string }) => {
    const result = listEventPage(context.db, filter, { limit: query.limit ?? 50, after: decodeCursor(query.cursor) });
    const last = result.events.at(-1);
    return { items: result.events.map(toMemberEvent), nextCursor: result.more && last ? encodeCursor(last) : null };
  };

  app.post('/api/member/events', {
    config: {
      writesData: true,
      // ALTCHA does not apply to members; the submission limit counts per member instead of per address (#79).
      rateLimit: {
        max: () => setting(context, 'submissions.rateLimit.max'),
        timeWindow: () => setting(context, 'submissions.rateLimit.windowMinutes') * 60_000,
        keyGenerator: (request: FastifyRequest) => `member:${request.member?.id ?? request.ip}`,
      },
      multipartBody: MemberSubmissionFormSchema,
    },
    schema: {
      ...write('submitMemberEvent', 'Submits an event for moderation as the signed-in member, without ALTCHA.'),
      response: { 201: MemberEventResultSchema, ...errorResponses },
    },
  }, async (request, reply) => {
    if (!setting(context, 'submissions.enabled')) {
      throw new HttpError(403, 'submissions_closed', 'Event submissions are currently closed by the administrator.');
    }
    const submitter = member(request);
    const maxImageBytes = setting(context, 'uploads.maxImageBytes');
    const form = await readMultipart(request, { fileFields: ['cover'], maxFileBytes: maxImageBytes });
    let raw: unknown;
    try {
      raw = JSON.parse(form.fields.event ?? '{}');
    } catch {
      throw new HttpError(400, 'invalid_request', 'The event field must contain JSON.');
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new HttpError(400, 'invalid_request', 'The event field must contain a JSON object.');
    const result = validateEventInput(raw as Record<string, unknown>);
    if (!result.ok) throw new HttpError(400, 'validation_failed', 'The submission is invalid.', result.errors);

    const upload = form.files.get('cover');
    let coverImageId: string | null = null;
    if (upload?.data) {
      const mime = validateImage(upload.data, { maxBytes: maxImageBytes, declaredMime: upload.mimeType, fileName: upload.fileName });
      const image = writeImageFile(context.config.uploadsDir, upload.data, mime);
      try {
        insertImage(context.db, image);
        coverImageId = image.id;
      } catch (error) {
        removeImageFile(context.config.uploadsDir, image.fileName);
        throw error;
      }
    }
    const id = insertEvent(context.db, result.value, { status: 'pending', coverImageId, submittedByMemberId: submitter.id });
    const event = getEvent(context.db, id)!;
    setAudit(request, { targetType: 'event', targetId: id, details: { name: event.name, cover: coverImageId !== null } });
    return reply.status(201).send({ event: toMemberEvent(event), notices: result.notices });
  });

  app.get('/api/member/events', {
    config: { writesData: false },
    schema: {
      ...read('listMemberEvents', "Lists the signed-in member's own submissions, newest first."),
      querystring: PageQuery,
      response: { 200: MemberEventPageSchema, ...errorResponses },
    },
  }, async (request) => page({ submittedBy: member(request).id }, request.query));

  app.get('/api/member/moderation', {
    config: { writesData: false },
    schema: {
      ...read('listModerationQueue', 'Lists the pending events, newest first (Moderators).'),
      querystring: PageQuery,
      response: { 200: MemberEventPageSchema, ...errorResponses },
    },
  }, async (request) => {
    if (!roleAtLeast(member(request).role, 'Moderator')) forbidden();
    return page({ status: 'pending' }, request.query);
  });

  app.put('/api/member/events/:id', {
    config: { writesData: true },
    schema: {
      ...write('updateMemberEvent', 'Replaces a pending event: an Editor their own, a Moderator any.'),
      params: IdParams,
      body: MemberEventInputSchema,
      response: { 200: MemberEventResultSchema, ...errorResponses },
    },
  }, async (request) => {
    const viewer = member(request);
    const existing = visibleEvent(request);
    if (!canEditMemberEvent(viewer.role, isOwn(existing, viewer), existing.status)) forbidden();
    const result = validateEventInput(request.body);
    if (!result.ok) throw new HttpError(400, 'validation_failed', 'The event is invalid.', result.errors);
    // A member keeps or removes the event's cover; a new cover is uploaded only with a new submission.
    // Fastify's default schema coercion turns a JSON null into '' for this string-or-null field: both mean "no cover".
    const cover = request.body.coverImageId || null;
    if (cover !== null && cover.toLowerCase() !== existing.coverImageId) {
      throw new HttpError(400, 'validation_failed', 'The selected cover image does not exist.', [fieldError('coverImageId', 'image_not_found', 'Cover image')]);
    }
    updateEvent(context.db, existing.id, result.value, cover === null ? null : existing.coverImageId);
    const event = getEvent(context.db, existing.id)!;
    setAudit(request, { targetType: 'event', targetId: event.id, details: { name: event.name, changedFields: changedFields(existing, event) } });
    return { event: toMemberEvent(event), notices: result.notices };
  });

  app.delete('/api/member/events/:id', {
    config: { writesData: true },
    schema: {
      ...write('withdrawMemberEvent', 'Withdraws one of your own events while it is pending.'),
      params: IdParams,
      response: { 204: NoContent, ...errorResponses },
    },
  }, async (request, reply) => {
    const viewer = member(request);
    const existing = visibleEvent(request);
    if (!canWithdrawMemberEvent(isOwn(existing, viewer), existing.status)) forbidden();
    if (!deleteEvent(context.db, existing.id)) notFound();
    setAudit(request, { targetType: 'event', targetId: existing.id, details: { name: existing.name, status: existing.status } });
    return reply.status(204).send(null);
  });

  app.post('/api/member/events/:id/status', {
    config: { writesData: true },
    schema: {
      ...write('moderateMemberEvent', 'Approves or rejects a pending event, or unpublishes a published one (Moderators).'),
      params: IdParams,
      body: ModerationStatusSchema,
      response: { 200: MemberEventResultSchema, ...errorResponses },
    },
  }, async (request) => {
    const viewer = member(request);
    if (!roleAtLeast(viewer.role, 'Moderator')) forbidden();
    const existing = visibleEvent(request);
    if (!nextModerationStatus(existing.status, request.body.status)) {
      throw new HttpError(409, 'conflict', `A ${existing.status} event cannot become ${request.body.status}.`);
    }
    setEventStatus(context.db, existing.id, request.body.status);
    setAudit(request, { targetType: 'event', targetId: existing.id, details: { name: existing.name, from: existing.status, to: request.body.status } });
    return { event: toMemberEvent(getEvent(context.db, existing.id)!), notices: [] };
  });
}
