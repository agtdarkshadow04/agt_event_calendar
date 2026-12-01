/**
 * The one authentication hook (AUTH-9, spec MEM-5). Admin routes read only the Admin cookie, member routes only the
 * member cookie; one never grants the other. Every state-changing admin and member request needs the CSRF header
 * (SEC-5). Handlers read `request.member` and never inspect cookies.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AdminApiMember } from '../src/lib/api';
import type { AppContext } from './context';
import { HttpError } from './http';
import { iamAvailable } from './members';
import { MEMBER_SESSION_COOKIE, hasValidSession, memberOfRequest, requireCsrfHeader } from './session';

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in member on member routes (and on public routes that show members more, such as images). */
    member?: AdminApiMember | null;
  }
}

/** Routes under `/api/member/` that need no member session: the two sign-ins (spec MEM-6, IAM-6). */
const MEMBER_SIGN_IN = new Set(['/api/member/login', '/api/member/iam/login']);

const isWrite = (request: FastifyRequest) => request.method !== 'GET' && request.method !== 'HEAD';

export function registerAuthentication(app: FastifyInstance, context: AppContext): void {
  app.addHook('onRequest', async (request) => {
    const route = request.routeOptions.url ?? request.url.split('?')[0];
    if (route.startsWith('/api/admin/')) {
      // Admin sign-in checks its own CSRF header and credentials (AUTH-9).
      if (route === '/api/admin/login') return;
      if (isWrite(request)) requireCsrfHeader(request);
      if (!hasValidSession(context, request)) throw new HttpError(401, 'unauthorized', 'Sign in as the admin to continue.');
      return;
    }
    if (route.startsWith('/api/member/')) {
      if (isWrite(request)) requireCsrfHeader(request);
      if (MEMBER_SIGN_IN.has(route)) return;
      request.member = memberOfRequest(context, request, () => iamAvailable(context));
      if (!request.member) throw new HttpError(401, 'unauthorized', 'Sign in to continue.');
      return;
    }
    // Public routes: a member cookie, if any, only lets them see more (e.g. the cover of their pending event).
    if (route.startsWith('/api/') && request.cookies?.[MEMBER_SESSION_COOKIE]) {
      try {
        request.member = memberOfRequest(context, request, () => iamAvailable(context));
      } catch {
        request.member = null;
      }
    }
  });
}
