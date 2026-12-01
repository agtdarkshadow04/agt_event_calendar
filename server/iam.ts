import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { MemberRole } from '../src/lib/api';
import { fieldError } from '../src/lib/errors';
import type { ResolvedConfig } from './config';
import { HttpError, isLoopbackAddress } from './http';

/**
 * AGT sign-in through AGT IAM (AGT web app spec 7.0.0 §9.5), ported from AGT Galactic Trivia. `IamClient` is the
 * only code that makes an outbound request (the SEC-14 exception), and only while AGT sign-in is available. It sends
 * the traveller's name and password once per attempt, never stores or logs them, and never retries (IAM-2, IAM-9).
 */

/** What AGT sign-in needs and is missing (IAM-1). */
export type IamMissing = 'baseUrl' | 'appId' | 'apiKey';

export interface IamStatus {
  /** The effective `iam.enabled` setting. */
  enabled: boolean;
  /** Enabled and fully configured: members can sign in with their AGT account. */
  available: boolean;
  /** What is not configured, whether or not the setting is on. */
  missing: IamMissing[];
}

export function iamStatus(config: ResolvedConfig, apiKey: string | null, enabled: boolean): IamStatus {
  const missing: IamMissing[] = [];
  if (!config.iam.baseUrl) missing.push('baseUrl');
  if (!config.iam.appId) missing.push('appId');
  if (!apiKey) missing.push('apiKey');
  return { enabled, available: enabled && missing.length === 0, missing };
}

/** Where the operator sets a missing item. */
export function iamMissingName(missing: IamMissing): string {
  return missing === 'apiKey' ? 'AGT_EVENT_CALENDAR_IAM_API_KEY' : `iam.${missing}`;
}

/** `iam.baseUrl` must be https://, or http:// to a loopback host (for tests), without credentials, query or fragment (IAM-2). */
export function iamBaseUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.username || url.password || url.search || url.hash) return 'must not contain credentials, a query or a fragment';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && (host === 'localhost' || isLoopbackAddress(host))) return null;
  return 'must be an https:// URL (http:// only to localhost or a loopback address)';
}

/** A traveller AGT IAM authenticated and authorized for this app. */
export interface IamTraveller {
  travellerId: string;
  travellerName: string;
  /** `applicationAuthorization.permissionAssigned`: the AGT IAM tier. */
  permission: string;
  /** The role `iam.roleMap` (or `iam.defaultRole`) gives the tier (IAM-7). */
  role: MemberRole;
  /** IAM's `metadata.expiresIn`, in seconds, when it gave a readable one. */
  expiresInSeconds?: number;
}

export interface IamVerifier {
  verify(travellerName: string, password: string): Promise<IamTraveller>;
}

export interface IamLog {
  error(message: string): void;
  warn(message: string): void;
}

/**
 * The fields of the `200` answer the app reads (IAM-4); IAM sends more, which is ignored: the token, `agtStatus`,
 * the other traveller fields and any `censusSession`.
 */
const VerifyResponse = Type.Object({
  authenticated: Type.Boolean(),
  verified: Type.Optional(Type.Unknown()),
  traveller: Type.Optional(Type.Object({
    travellerName: Type.Optional(Type.String()),
    agtTravellerId: Type.String({ minLength: 1, maxLength: 200 }),
  })),
  applicationAuthorization: Type.Optional(Type.Object({
    requestedAppId: Type.Optional(Type.String()),
    permissionAssigned: Type.Optional(Type.String({ maxLength: 200 })),
    isAuthorized: Type.Boolean(),
  })),
  metadata: Type.Optional(Type.Object({ expiresIn: Type.Optional(Type.Union([Type.String(), Type.Number()])) })),
});

/** The most of a response body that is read; IAM's answers are a few kilobytes (IAM-2). */
const MAX_RESPONSE_BYTES = 64 * 1024;

const CREDENTIAL_CODES = new Set(['ERR_IDENTITY_NOT_FOUND', 'ERR_INVALID_CREDENTIALS']);

export function invalidIamCredentials(): never {
  throw new HttpError(401, 'invalid_credentials', 'Invalid Traveller Name or password.');
}

export function iamUnavailable(): HttpError {
  return new HttpError(503, 'iam_unavailable', 'AGT sign-in is unavailable. Try again later or ask the administrator.');
}

export function iamDisabled(): HttpError {
  return new HttpError(403, 'iam_disabled', 'AGT sign-in is turned off.');
}

function badGateway(): HttpError {
  return new HttpError(502, 'iam_bad_gateway', 'The AGT sign-in service answered unexpectedly. Try again later.');
}

function timedOut(): HttpError {
  return new HttpError(504, 'iam_timeout', 'The AGT sign-in service did not answer in time. Try again later.');
}

function accessDenied(): HttpError {
  return new HttpError(403, 'app_access_denied', 'Your AGT account is not authorized for the AGT Event Calendar.');
}

/** `metadata.expiresIn` (IAM-4): the leading integer and its unit, so `"86400s (24h)"` is 86400; a number is seconds. */
export function parseExpiresIn(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const match = /^\s*(\d{1,9})\s*([smhd]?)/i.exec(value);
  if (!match) return undefined;
  const seconds = Number(match[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86_400 } as Record<string, number>)[match[2].toLowerCase()];
  return seconds > 0 ? seconds : undefined;
}

/** The upstream `error` code, if it looks like one (IAM-5); only this ever reaches the log. */
function upstreamCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>).error;
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
}

/** `Retry-After` in seconds (1–3600), or 60 when IAM gives none or a date (IAM-5). */
function retryAfter(header: string | null): number {
  const seconds = header && /^\d{1,6}$/.test(header.trim()) ? Number(header.trim()) : 60;
  return Math.min(3600, Math.max(1, seconds));
}

async function readBody(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw badGateway();
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * Calls `POST {iam.baseUrl}/api/v1/auth/verify` (IAM-3) and maps the answer to a traveller or an `HttpError`
 * (IAM-5). The traveller's password and the API key are never logged; only IAM's error code is.
 */
export class IamClient implements IamVerifier {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly apiKey: string | null,
    private readonly log: IamLog,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async verify(travellerName: string, password: string): Promise<IamTraveller> {
    const { iam } = this.config;
    const apiKey = this.apiKey;
    if (!iam.baseUrl || !iam.appId || !apiKey) throw iamUnavailable();
    const base = iam.baseUrl.endsWith('/') ? iam.baseUrl : `${iam.baseUrl}/`;
    const url = new URL('api/v1/auth/verify', base);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ identifier: travellerName, password, appId: iam.appId }),
        redirect: 'error',
        signal: AbortSignal.timeout(iam.timeoutSeconds * 1000),
      });
    } catch (error) {
      if (isTimeout(error)) {
        this.log.error(`AGT IAM did not answer within ${iam.timeoutSeconds} seconds.`);
        throw timedOut();
      }
      const cause = error instanceof Error && error.cause instanceof Error && 'code' in error.cause ? ` (${String(error.cause.code)})` : '';
      this.log.error(`AGT IAM could not be reached${cause}.`);
      throw badGateway();
    }

    let body: unknown;
    try {
      body = await readBody(response);
    } catch (error) {
      if (error instanceof HttpError) {
        this.log.error('AGT IAM sent an answer larger than 64 KiB.');
        throw error;
      }
      if (isTimeout(error)) {
        this.log.error(`AGT IAM did not finish its answer within ${iam.timeoutSeconds} seconds.`);
        throw timedOut();
      }
      this.log.error('AGT IAM closed the connection while answering.');
      throw badGateway();
    }
    const code = upstreamCode(body);

    if (response.status === 200) return this.traveller(body);
    if (response.status === 400) {
      if (code === 'INVALID_IDENTIFIER_FORMAT') {
        const error = fieldError('travellerName', 'email_not_allowed', 'Traveller Name');
        throw new HttpError(400, 'validation_failed', error.message, [error]);
      }
      if (code === 'MISSING_APP_ID') {
        this.log.error('AGT IAM refused this app (400 MISSING_APP_ID): check iam.appId.');
        throw iamUnavailable();
      }
      throw new HttpError(400, 'validation_failed', 'Enter your Traveller Name and password.');
    }
    if (response.status === 401 && (code === undefined || CREDENTIAL_CODES.has(code))) {
      if (code === undefined) this.log.warn('AGT IAM refused a sign-in with 401 and no error code; treated as invalid credentials.');
      invalidIamCredentials();
    }
    if (response.status === 401 || response.status === 403) {
      this.log.error(`AGT IAM refused this app (${response.status} ${code ?? 'without an error code'}): check iam.appId, the API key and the app's auth:verify capability.`);
      throw iamUnavailable();
    }
    if (response.status === 429) {
      this.log.warn('AGT IAM rate-limited a sign-in.');
      const retryAfterSeconds = retryAfter(response.headers.get('retry-after'));
      throw new HttpError(429, 'rate_limited', `Too many sign-in attempts. Try again in ${retryAfterSeconds} seconds.`, undefined, { retryAfterSeconds });
    }
    this.log.error(`AGT IAM answered ${response.status}${code ? ` ${code}` : ''}.`);
    throw badGateway();
  }

  private traveller(body: unknown): IamTraveller {
    const { iam } = this.config;
    if (!Value.Check(VerifyResponse, body)) {
      this.log.error('AGT IAM sent a sign-in answer the app does not understand.');
      throw badGateway();
    }
    if (body.authenticated !== true || body.verified !== true) invalidIamCredentials();
    const authorization = body.applicationAuthorization;
    if (!body.traveller || !authorization) {
      this.log.error('AGT IAM sent a sign-in answer without the traveller or the authorization.');
      throw badGateway();
    }
    if (authorization.requestedAppId !== undefined && authorization.requestedAppId !== iam.appId) {
      this.log.error('AGT IAM answered for a different App ID than iam.appId.');
      throw badGateway();
    }
    const permission = (authorization.permissionAssigned ?? '').trim();
    if (!authorization.isAuthorized || !permission || permission.toUpperCase() === 'NOACCESS') throw accessDenied();
    // A Traveller Name is at most 42 code points in AGT IAM; anything longer is cut, an empty one refused (IAM-4).
    const name = [...(body.traveller.travellerName ?? '').trim()].slice(0, 42).join('');
    if (!name) {
      this.log.error('AGT IAM sent a sign-in answer without a Traveller Name.');
      throw badGateway();
    }
    return {
      travellerId: body.traveller.agtTravellerId,
      travellerName: name,
      permission,
      role: iam.roleMap[permission] ?? iam.defaultRole,
      expiresInSeconds: parseExpiresIn(body.metadata?.expiresIn),
    };
  }
}
