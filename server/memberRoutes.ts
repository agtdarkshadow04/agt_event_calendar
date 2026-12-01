/**
 * Member sign-in and account routes (AGT web app spec 7.0.0 MEM-6, IAM-6) and the Admin's Members tab (MEM-7, IAM-8).
 * The authentication hook (`server/authentication.ts`) has already checked the CSRF header and, on member routes,
 * set `request.member`; on admin routes, the Admin session.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AdminApiMember, ApiMember } from '../src/lib/api';
import { validateIamCredentials } from '../src/lib/validation';
import { setAudit } from './audit';
import type { AppContext } from './context';
import { HttpError } from './http';
import { IamClient } from './iam';
import type { IamTraveller, IamVerifier } from './iam';
import {
  changeOwnPassword, completeIamLogin, createLocalMember, deleteMember, iamAvailability, listMembers, replaceMember,
  setMemberPassword, verifyIamLogin, verifyMemberLogin,
} from './members';
import { SECURITY, errorResponses } from './openapi';
import {
  AdminMemberCreateSchema, AdminMemberListQuery, AdminMemberPageSchema, AdminMemberPasswordSchema,
  AdminMemberReplaceSchema, AdminMemberResultSchema, AdminMemberSchema, IamLoginSchema, IamStatusSchema, IdParams,
  MemberLoginSchema, MemberPasswordSchema, MemberSchema, NoContent,
} from './schemas';
import { endMemberSession, startMemberSession } from './session';

declare module 'fastify' {
  interface FastifyRequest {
    /** The traveller AGT IAM authenticated, from the AGT sign-in's `prepare` step (spec IAM-6). */
    iamTraveller?: IamTraveller;
  }
}

/** The member as the API shows them to themselves (spec MEM-6). */
export const toApiMember = ({ id, username, role, authSource }: AdminApiMember): ApiMember => ({ id, username, role, authSource });

export interface MemberRouteOptions {
  /** Warns once when credentials arrive over plain HTTP from another host (SEC-4). */
  warnPlainHttp: (request: FastifyRequest) => void;
  /** A test may replace AGT IAM; otherwise the real client talks to `iam.baseUrl`. */
  iam?: IamVerifier;
}

export async function registerMemberRoutes(fastify: FastifyInstance, context: AppContext, options: MemberRouteOptions): Promise<void> {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const loginLimit = {
    rateLimit: { max: context.config.rateLimits.login.max, timeWindow: context.config.rateLimits.login.windowMinutes * 60_000 },
  };
  const iam = options.iam ?? new IamClient(context.config, context.iamApiKey, {
    error: (message) => app.log.error({ source: 'auth' }, message),
    warn: (message) => app.log.warn({ source: 'auth' }, message),
  });
  const member = (request: FastifyRequest): AdminApiMember => request.member!;

  // ------------------------------------------------------------- sign-in and the member's account (MEM-6)

  app.post('/api/member/login', {
    // Only a session row is written: not a data write (BAK-8).
    config: { writesData: false, ...loginLimit },
    schema: {
      operationId: 'memberLogin', tags: ['auth'], summary: 'Signs a local member in and sets the member session cookie.',
      security: SECURITY.csrf,
      body: MemberLoginSchema,
      response: { 200: MemberSchema, ...errorResponses },
    },
  }, async (request, reply) => {
    options.warnPlainHttp(request);
    const signedIn = await verifyMemberLogin(context, request.log, request.body.username, request.body.password);
    setAudit(request, { actorType: 'member', actor: signedIn.username, targetType: 'member', targetId: signedIn.id });
    startMemberSession(context, request, reply, signedIn.id);
    return toApiMember(signedIn);
  });

  app.post('/api/member/iam/login', {
    config: {
      writesData: true,
      ...loginLimit,
      // AGT IAM is asked before the data write and outside the write lock (spec IAM-6, BAK-8).
      prepare: async (request) => {
        options.warnPlainHttp(request);
        const body = request.body as { travellerName: string; password: string };
        const credentials = validateIamCredentials(body.travellerName, body.password);
        if (!credentials.ok) throw new HttpError(400, 'validation_failed', credentials.errors[0].message, credentials.errors);
        request.iamTraveller = await verifyIamLogin(context, iam, credentials.value.travellerName, credentials.value.password);
      },
    },
    schema: {
      operationId: 'memberIamLogin', tags: ['auth'],
      summary: 'Signs a member in with their AGT account through AGT IAM and sets the member session cookie.',
      security: SECURITY.csrf,
      body: IamLoginSchema,
      response: { 200: MemberSchema, ...errorResponses },
    },
  }, async (request, reply) => {
    const traveller = request.iamTraveller!;
    const signedIn = completeIamLogin(context, traveller);
    // "AGT sign-in" and nothing more: never the tier, the token or anything IAM sent (LOG-14, IAM-6).
    setAudit(request, { actorType: 'member', actor: signedIn.username, targetType: 'member', targetId: signedIn.id, details: { signIn: 'AGT sign-in' } });
    startMemberSession(context, request, reply, signedIn.id, traveller.expiresInSeconds);
    return toApiMember(signedIn);
  });

  app.post('/api/member/logout', {
    config: { writesData: false },
    schema: {
      operationId: 'memberLogout', tags: ['auth'], summary: 'Ends the current member session.',
      security: SECURITY.memberWrite,
      response: { 204: NoContent, ...errorResponses },
    },
  }, async (request, reply) => {
    endMemberSession(context, request, reply);
    return reply.status(204).send(null);
  });

  app.get('/api/member/session', {
    config: { writesData: false },
    schema: {
      operationId: 'getMemberSession', tags: ['auth'], summary: 'Returns the signed-in member.',
      security: SECURITY.memberRead,
      response: { 200: MemberSchema, ...errorResponses },
    },
  }, async (request) => toApiMember(member(request)));

  app.post('/api/member/password', {
    config: { writesData: true, ...loginLimit },
    schema: {
      operationId: 'changeMemberPassword', tags: ['auth'],
      summary: "Changes a local member's own password; every other session of theirs ends.",
      security: SECURITY.memberWrite,
      body: MemberPasswordSchema,
      response: { 200: MemberSchema, ...errorResponses },
    },
  }, async (request, reply) => {
    const current = member(request);
    await changeOwnPassword(context, request.log, current, request.body.currentPassword, request.body.password);
    setAudit(request, { targetType: 'member', targetId: current.id });
    startMemberSession(context, request, reply, current.id);
    return toApiMember(current);
  });

  // ------------------------------------------------------------- the Admin's Members tab (MEM-7)

  const adminRead = (operationId: string, summary: string) => ({ operationId, tags: ['members'], summary, security: SECURITY.adminRead });
  const adminWrite = (operationId: string, summary: string) => ({ operationId, tags: ['members'], summary, security: SECURITY.adminWrite });

  app.get('/api/admin/members', {
    config: { writesData: false },
    schema: {
      ...adminRead('listMembers', 'Lists member accounts, newest first, one page at a time.'),
      querystring: AdminMemberListQuery,
      response: { 200: AdminMemberPageSchema, ...errorResponses },
    },
  }, async (request) => listMembers(context, request.query));

  app.post('/api/admin/members', {
    config: { writesData: true },
    schema: {
      ...adminWrite('createMember', 'Creates a local member account.'),
      body: AdminMemberCreateSchema,
      response: { 201: AdminMemberResultSchema, ...errorResponses },
    },
  }, async (request, reply) => {
    const created = await createLocalMember(context, request.body);
    setAudit(request, { targetType: 'member', targetId: created.id, details: { username: created.username, role: created.role } });
    return reply.status(201).send({ member: created, notices: [] });
  });

  app.put('/api/admin/members/:id', {
    config: { writesData: true },
    schema: {
      ...adminWrite('replaceMember', "Changes a member's role or active state; either ends their sessions. AGT members: only isActive."),
      params: IdParams,
      body: AdminMemberReplaceSchema,
      response: { 200: AdminMemberResultSchema, ...errorResponses },
    },
  }, async (request) => {
    const { member: updated, changed } = replaceMember(context, request.params.id, request.body);
    setAudit(request, { targetType: 'member', targetId: updated.id, details: { username: updated.username, changedFields: changed } });
    return { member: updated, notices: [] };
  });

  app.post('/api/admin/members/:id/password', {
    config: { writesData: true },
    schema: {
      ...adminWrite('setMemberPassword', "Sets a local member's password and ends their sessions."),
      params: IdParams,
      body: AdminMemberPasswordSchema,
      response: { 200: AdminMemberSchema, ...errorResponses },
    },
  }, async (request) => {
    const updated = await setMemberPassword(context, request.params.id, request.body.password);
    setAudit(request, { targetType: 'member', targetId: updated.id, details: { username: updated.username } });
    return updated;
  });

  app.delete('/api/admin/members/:id', {
    config: { writesData: true },
    schema: {
      ...adminWrite('deleteMember', 'Deletes a member and their sessions; their events stay.'),
      params: IdParams,
      response: { 204: NoContent, ...errorResponses },
    },
  }, async (request, reply) => {
    const deleted = deleteMember(context, request.params.id);
    setAudit(request, { targetType: 'member', targetId: deleted.id, details: { username: deleted.username } });
    return reply.status(204).send(null);
  });

  app.get('/api/admin/iam', {
    config: { writesData: false },
    schema: {
      ...adminRead('getIamStatus', 'Tells whether AGT sign-in is on and what it still needs (never the API key).'),
      response: { 200: IamStatusSchema, ...errorResponses },
    },
  }, async () => iamAvailability(context));

}
