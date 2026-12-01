/**
 * TypeBox schemas for every API request and response. Fastify uses them to
 * validate requests and serialize responses, and @fastify/swagger turns them
 * into the OpenAPI document at /api/openapi.json (see server/openapi.ts).
 *
 * Response schemas list every field: Fastify's serializer drops properties a
 * schema does not declare, which keeps internal fields out of public responses.
 * Request schemas only check shape; the shared rules in src/lib/validation.ts
 * still produce the per-field messages.
 */
import { Type } from '@sinclair/typebox';
import type { Static, TSchema } from '@sinclair/typebox';
import { EVENT_STATUSES } from '../src/lib/validation';
import { ADMIN_ERROR_CODES, ERROR_CODES, FIELD_CODES } from '../src/lib/errors';

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Uuid = Type.String({ format: 'uuid', description: 'Lowercase RFC 9562 version 4 UUID.' });
const Timestamp = Type.String({ description: 'ISO 8601 UTC timestamp ending in Z.' });
const IsoDate = Type.String({ description: 'Date as YYYY-MM-DD.' });
/** Generous caps that only stop absurd payloads; the shared validators enforce the real limits. */
const ShortText = Type.String({ maxLength: 10_000 });

// ------------------------------------------------------------------ shared

const codeList = (codes: readonly string[]) => codes.map((code) => `\`${code}\``).join(', ');
const ParamsSchema = Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]));

/** A field-level validation error, also used for `notices` (API-2, API-6). */
export const FieldErrorSchema = Type.Object({
  field: Type.String({ description: 'The request property; dotted for nested ones (`links.2`).' }),
  code: Type.String({ description: `Field code: ${codeList(FIELD_CODES)}. Clients translate it (I18N-6).` }),
  message: Type.String({ description: 'English text; clients show it only for a code they do not know.' }),
  params: Type.Optional(ParamsSchema),
}, { description: 'Field error or notice.' });

export const ErrorBodySchema = Type.Object({
  error: Type.String({
    description: `Stable snake_case error code: ${codeList([...ERROR_CODES, ...ADMIN_ERROR_CODES])}. Clients translate it (I18N-6).`,
  }),
  message: Type.String({ description: 'English, human-readable message; clients show it only for a code they do not know.' }),
  fields: Type.Optional(Type.Array(FieldErrorSchema, { description: 'Per-field errors, for `validation_failed`.' })),
  params: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), {
    description: 'Values the translated text needs: `{ retryAfterSeconds }` for `rate_limited` and `maintenance` (with a '
      + '`Retry-After` header), `{ maxBytes }` for `file_too_large` and `field_too_large`, `{ key }` for `defined_in_config`.',
  })),
}, { description: 'Error response.' });

export const OkSchema = Type.Object({ ok: Type.Literal(true) });
export const IdParams = Type.Object({ id: Type.String({ maxLength: 64 }) }, { additionalProperties: false });
export const NoContent = Type.Null({ description: 'No content.' });
export const BinaryFile = Type.String({ format: 'binary' });

/** A binary success response with the given media types (errors stay JSON through the `default` response). */
export const binaryResponse = (description: string, mediaTypes: string[]) => ({
  description,
  content: Object.fromEntries(mediaTypes.map((mediaType) => [mediaType, { schema: BinaryFile }])),
});

// ------------------------------------------------------------------ events

export const EventStatusSchema = Type.Union([
  Type.Literal('published'), Type.Literal('unpublished'), Type.Literal('pending'), Type.Literal('rejected'),
]);
// Keep the schema in step with the shared list of statuses.
const statusesMatch: (typeof EVENT_STATUSES)[number] extends Static<typeof EventStatusSchema> ? true : false = true;
void statusesMatch;

const eventFields = {
  id: Uuid,
  legacyId: Nullable(Type.String({ description: 'Amplify-era 4-hex ID, kept only to resolve old links.' })),
  name: Type.String(),
  start: Timestamp,
  end: Nullable(Timestamp),
  civilization: Nullable(Type.String()),
  type: Type.String(),
  description: Nullable(Type.String({ description: 'Markdown, stored exactly as written.' })),
  coverImageId: Nullable(Uuid),
  links: Type.Array(Type.String()),
  galaxy: Type.String(),
  region: Type.String(),
  system: Type.String(),
  planet: Nullable(Type.String()),
  portalCode: Type.String(),
};

export const ApiEventSchema = Type.Object(eventFields, { additionalProperties: false });

export const AdminApiEventSchema = Type.Object({
  ...eventFields,
  status: EventStatusSchema,
  submitterAgtUsername: Nullable(Type.String()),
  submittedBy: Nullable(Type.String({ description: 'The member who submitted the event, or null (spec MEM-6).' })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}, { additionalProperties: false });

/** An event as members see it: never the anonymous submitter's AGT username, which only the Admin sees. */
export const MemberApiEventSchema = Type.Object({
  ...eventFields,
  status: EventStatusSchema,
  submittedBy: Nullable(Type.String({ description: 'The submitting member, or null for an anonymous submission.' })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}, { additionalProperties: false });

/** The multipart form of a member's submission: the event as JSON and an optional cover; no captcha, no AGT username. */
export const MemberSubmissionFormSchema = Type.Object({
  event: Type.String({ description: 'The event as a JSON object (see EventInput).' }),
  cover: Type.Optional(Type.String({ format: 'binary', description: 'Optional cover: PNG, JPEG, WebP or GIF (no SVG).' })),
});

export const MemberEventResultSchema = Type.Object({ event: MemberApiEventSchema, notices: Type.Array(FieldErrorSchema) });
export const MemberEventPageSchema = Type.Object({
  items: Type.Array(MemberApiEventSchema),
  nextCursor: Nullable(Type.String({ description: 'Opaque; pass it as `cursor` for the next page (API-8).' })),
});
export const PageQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  cursor: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });

/** What a Moderator may set: approve or reject a pending event, unpublish a published one (spec MEM-1). */
export const ModerationStatusSchema = Type.Object({
  status: Type.Union([Type.Literal('published'), Type.Literal('rejected'), Type.Literal('unpublished')]),
}, { additionalProperties: false });

/** Event fields an author supplies. Shape only; validateEventInput() applies the rules. */
const eventInputFields = {
  name: ShortText,
  start: ShortText,
  end: Type.Optional(Nullable(ShortText)),
  civilization: Type.Optional(Nullable(ShortText)),
  type: ShortText,
  description: Type.Optional(Nullable(Type.String({ maxLength: 200_000 }))),
  links: Type.Optional(Type.Array(ShortText, { maxItems: 100 })),
  galaxy: ShortText,
  region: ShortText,
  system: ShortText,
  planet: Type.Optional(Nullable(ShortText)),
  portalCode: ShortText,
};

export const EventInputSchema = Type.Object(eventInputFields, { additionalProperties: false });

export const AdminEventInputSchema = Type.Object({
  ...eventInputFields,
  status: Type.Optional(EventStatusSchema),
  coverImageId: Type.Optional(Nullable(Type.String({ maxLength: 64 }))),
}, { additionalProperties: false });

export const AdminEventResultSchema = Type.Object({
  event: AdminApiEventSchema,
  notices: Type.Array(FieldErrorSchema),
});

/** A member's edit of a pending event: the event fields, and the cover kept (its ID) or removed (null). */
export const MemberEventInputSchema = Type.Object({
  ...eventInputFields,
  coverImageId: Type.Optional(Nullable(Type.String({ maxLength: 64 }))),
}, { additionalProperties: false });

// ------------------------------------------------------------------ holidays & change log

const holidayFields = { id: Uuid, name: Type.String(), civilization: Type.String(), date: IsoDate, type: Type.String() };
export const ApiHolidaySchema = Type.Object(holidayFields, { additionalProperties: false });
export const AdminApiHolidaySchema = Type.Object({ ...holidayFields, published: Type.Boolean() }, { additionalProperties: false });
export const HolidayInputSchema = Type.Object({
  name: ShortText,
  civilization: ShortText,
  date: ShortText,
  type: ShortText,
  published: Type.Optional(Type.Boolean({ default: true })),
}, { additionalProperties: false });
export const AdminHolidayResultSchema = Type.Object({ holiday: AdminApiHolidaySchema, notices: Type.Array(FieldErrorSchema) });

const changeLogFields = {
  id: Uuid,
  date: IsoDate,
  changes: Type.String({ description: 'Comma- or line-separated list of changes.' }),
};
export const ApiChangeLogEntrySchema = Type.Object(changeLogFields, { additionalProperties: false });
export const AdminApiChangeLogEntrySchema = Type.Object({ ...changeLogFields, published: Type.Boolean() }, { additionalProperties: false });
export const ChangeLogInputSchema = Type.Object({
  date: ShortText,
  changes: Type.String({ maxLength: 100_000 }),
  published: Type.Optional(Type.Boolean({ default: true })),
}, { additionalProperties: false });
export const AdminChangeLogResultSchema = Type.Object({
  changeLogEntry: AdminApiChangeLogEntrySchema,
  notices: Type.Array(FieldErrorSchema),
});

// ------------------------------------------------------------------ images

export const ImageSchema = Type.Object({
  id: Uuid,
  fileName: Type.String(),
  mimeType: Type.Union([
    Type.Literal('image/png'), Type.Literal('image/jpeg'), Type.Literal('image/webp'), Type.Literal('image/gif'),
  ]),
  sizeBytes: Type.Integer(),
  sha256: Type.String(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export const AdminImageSchema = Type.Object({
  ...ImageSchema.properties,
  referencedBy: Type.Array(Type.Object({ id: Uuid, name: Type.String(), status: EventStatusSchema })),
});

export const ImageResultSchema = Type.Object({ image: ImageSchema });

// ------------------------------------------------------------------ settings

export const PublicSettingsSchema = Type.Object({
  siteTitle: Type.String(),
  supportUrl: Type.String(),
  glyphToolUrl: Type.String(),
  submissionsEnabled: Type.Boolean(),
  maxImageBytes: Type.Integer(),
  iam: Type.Object({ signIn: Type.Boolean({ description: 'AGT sign-in is on and configured (spec IAM-1).' }) }),
});

/** AGT sign-in's status for the Settings tab (spec IAM-1); never the API key's value. */
export const IamStatusSchema = Type.Object({
  enabled: Type.Boolean({ description: 'The effective iam.enabled setting.' }),
  available: Type.Boolean({ description: 'Enabled and fully configured.' }),
  missing: Type.Array(Type.Union([Type.Literal('baseUrl'), Type.Literal('appId'), Type.Literal('apiKey')]), {
    description: 'What the server still needs: iam.baseUrl, iam.appId or AGT_EVENT_CALENDAR_IAM_API_KEY.',
  }),
});

export const SettingStateSchema = Type.Object({
  key: Type.String(),
  value: Type.Unknown(),
  source: Type.Union([Type.Literal('config'), Type.Literal('dashboard'), Type.Literal('default')]),
  locked: Type.Boolean({ description: 'True when config.yaml defines the key; the dashboard cannot change it.' }),
  default: Type.Unknown(),
  description: Type.String(),
});

export const SettingsUpdateSchema = Type.Object({
  values: Type.Record(Type.String(), Type.Unknown(), {
    description: 'Setting key → new value, or null to reset it to its default.',
  }),
}, { additionalProperties: false });

// ------------------------------------------------------------------ auth & setup

export const SetupStatusSchema = Type.Object({ adminExists: Type.Boolean(), setupPasswordConfigured: Type.Boolean() });
export const UsernameSchema = Type.Object({ username: Type.String() });
export const SessionSchema = Type.Object({
  username: Nullable(Type.String()),
  setupPasswordStillSet: Type.Boolean({ description: 'True while the setup password is still in the environment.' }),
  csrfHeader: Type.String(),
  version: Type.String({ description: 'The app version (SemVer), as in `package.json`.' }),
});

// ------------------------------------------------------------------ members (spec §9.4, §9.5)

const MemberRoleSchema = Type.Union([Type.Literal('Editor'), Type.Literal('Moderator')]);
const memberFields = {
  id: Uuid,
  username: Type.String({ description: "The username; an AGT member's Traveller Name." }),
  role: MemberRoleSchema,
  authSource: Type.Union([Type.Literal('local'), Type.Literal('agt_iam')]),
};
export const MemberSchema = Type.Object(memberFields, { additionalProperties: false });
export const AdminMemberSchema = Type.Object({
  ...memberFields,
  isActive: Type.Boolean(),
  agtTravellerId: Nullable(Type.String({ description: 'AGT members: the traveller ID AGT IAM returns.' })),
  iamPermission: Nullable(Type.String({ description: "AGT members: their last AGT IAM tier." })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}, { additionalProperties: false });
export const AdminMemberResultSchema = Type.Object({ member: AdminMemberSchema, notices: Type.Array(FieldErrorSchema) });
export const AdminMemberPageSchema = Type.Object({ items: Type.Array(AdminMemberSchema), nextCursor: Nullable(Type.String()) });

export const MemberLoginSchema = Type.Object({
  username: Type.String({ maxLength: 1024 }),
  password: Type.String({ maxLength: 1024 }),
}, { additionalProperties: false });
export const IamLoginSchema = Type.Object({
  travellerName: Type.String({ maxLength: 200, description: 'The Traveller Name, 1–42 characters, sent to AGT IAM unchanged.' }),
  password: Type.String({ maxLength: 200, description: 'Sent only to AGT IAM, never stored or logged.' }),
}, { additionalProperties: false });
export const MemberPasswordSchema = Type.Object({
  currentPassword: Type.String({ maxLength: 1024 }),
  password: Type.String({ maxLength: 1024 }),
}, { additionalProperties: false });
export const AdminMemberCreateSchema = Type.Object({
  username: Type.String({ maxLength: 1024 }),
  role: MemberRoleSchema,
  password: Type.String({ maxLength: 1024 }),
}, { additionalProperties: false });
export const AdminMemberReplaceSchema = Type.Object({ role: MemberRoleSchema, isActive: Type.Boolean() }, { additionalProperties: false });
export const AdminMemberPasswordSchema = Type.Object({ password: Type.String({ maxLength: 1024 }) }, { additionalProperties: false });
export const AdminMemberListQuery = Type.Object({
  ...PageQuery.properties,
  q: Type.Optional(Type.String({ maxLength: 100, description: 'Text in the username or Traveller Name.' })),
}, { additionalProperties: false });

// ------------------------------------------------------------------ submissions & captcha

export const AltchaChallengeSchema = Type.Object({}, {
  additionalProperties: true,
  description: 'ALTCHA proof-of-work challenge, passed unchanged to the bundled widget.',
});

export const SubmissionFormSchema = Type.Object({
  event: Type.String({ description: 'JSON-encoded event (see EventInput).' }),
  agtUsername: Type.String({ description: "Submitter's AGT username, shown only to the admin." }),
  altcha: Type.String({ description: 'Base64 ALTCHA solution payload from the widget.' }),
  cover: Type.Optional(Type.String({ format: 'binary', description: 'Cover image: PNG, JPEG, WebP or GIF.' })),
});

export const SubmissionResultSchema = Type.Object({ id: Uuid, status: Type.Literal('pending') });

// ------------------------------------------------------------------ Migrate from Amplify

export const MigrationFormSchema = Type.Object({
  zip: Type.String({ format: 'binary', description: 'Migration ZIP with csv/, markdown/ and covers/ at its root.' }),
  mode: Type.Optional(Type.Union([Type.Literal('preview'), Type.Literal('commit')], { default: 'preview' })),
  onExisting: Type.Optional(Type.Union([Type.Literal('skip'), Type.Literal('overwrite')], { default: 'skip' })),
});

export const MigrationReportSchema = Type.Object({
  dryRun: Type.Boolean(),
  onExisting: Type.Union([Type.Literal('skip'), Type.Literal('overwrite')]),
  events: Type.Object({
    toCreate: Type.Integer(),
    toOverwrite: Type.Integer(),
    alreadyMigrated: Type.Integer(),
    skipped: Type.Integer(),
    items: Type.Array(Type.Object({
      row: Type.Integer(),
      legacyId: Type.String(),
      name: Type.String(),
      action: Type.Union([Type.Literal('create'), Type.Literal('overwrite'), Type.Literal('already-migrated')]),
      description: Type.Boolean(),
      cover: Type.Boolean(),
    })),
  }),
  holidays: Type.Object({ toCreate: Type.Integer(), alreadyPresent: Type.Integer(), skipped: Type.Integer() }),
  descriptionsStored: Type.Integer(),
  coversStored: Type.Integer(),
  errors: Type.Array(Type.Object({ file: Type.String(), row: Type.Integer(), messages: Type.Array(Type.String()) })),
  warnings: Type.Array(Type.String()),
  missingFiles: Type.Array(Type.String()),
  unreferencedFiles: Type.Array(Type.String()),
  ignoredEntries: Type.Array(Type.String()),
  csvFiles: Type.Object({ events: Type.String(), holidays: Type.String() }),
});

// ------------------------------------------------------------------ backup & restore

export const RestoreFormSchema = Type.Object({
  backup: Type.String({ format: 'binary', description: 'Backup ZIP downloaded from GET /api/admin/backup.' }),
  action: Type.Optional(Type.Union([Type.Literal('preview'), Type.Literal('restore')], { default: 'preview' })),
});

export const RestoreReportSchema = Type.Object({
  createdAt: Timestamp,
  appVersion: Type.String(),
  schemaVersion: Type.Integer(),
  upgradedFromSchemaVersion: Nullable(Type.Integer()),
  counts: Type.Object({ events: Type.Integer(), holidays: Type.Integer(), changelog: Type.Integer(), images: Type.Integer() }),
  adminUsername: Nullable(Type.String()),
  ignoredSettings: Type.Array(Type.Object({ key: Type.String(), reason: Type.String() })),
  droppedFiles: Type.Array(Type.String()),
  config: Type.Object({
    included: Type.Boolean(),
    applied: Type.Literal(false, { description: 'config.yaml is never restored.' }),
    text: Nullable(Type.String()),
    identical: Type.Boolean(),
    diff: Type.Array(Type.String()),
  }),
  preRestoreBackup: Nullable(Type.String()),
  warnings: Type.Array(Type.String(), {
    description: 'Restore only: set-aside paths that could not be deleted and must be deleted by hand (BAK-4 step 6.2).',
  }),
});

// ------------------------------------------------------------------ logs

const Details = Type.Record(Type.String(), Type.Unknown(), { description: 'JSON summary; never secrets or bulk content.' });
const LogLevelSchema = Type.Union([Type.Literal('info'), Type.Literal('warn'), Type.Literal('error'), Type.Literal('fatal')]);
const OutcomeSchema = Type.Union([
  Type.Literal('success'), Type.Literal('denied'), Type.Literal('rate_limited'), Type.Literal('failure'),
]);
const ActorTypeSchema = Type.Union([Type.Literal('admin'), Type.Literal('member'), Type.Literal('anonymous')]);
const FilterText = Type.String({ minLength: 1, maxLength: 200 });
const TimeFilter = Type.String({ minLength: 1, maxLength: 40, description: 'ISO 8601 UTC timestamp.' });
const ExportFormat = Type.Union([Type.Literal('jsonl'), Type.Literal('csv')], { default: 'jsonl' });
const paging = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: 'Opaque cursor from nextCursor.' })),
};

export const ServerLogEntrySchema = Type.Object({
  id: Uuid,
  at: Timestamp,
  level: LogLevelSchema,
  source: Type.String({ description: 'Subsystem: startup, shutdown, config, migrations, retention, backup, http or server.' }),
  message: Type.String(),
  requestId: Nullable(Type.String({ description: 'Request ID shared with the audit entry of the same request.' })),
  details: Details,
}, { additionalProperties: false });

export const AuditEntrySchema = Type.Object({
  id: Uuid,
  at: Timestamp,
  lastAt: Timestamp,
  count: Type.Integer({ description: 'Number of identical events; failed attempts within 60 seconds are coalesced.' }),
  actorType: ActorTypeSchema,
  actor: Nullable(Type.String({ description: 'Admin username, or the AGT username of an anonymous submitter.' })),
  ipHash: Nullable(Type.String({ description: 'Pseudonymous client address (HMAC); never the raw IP.' })),
  client: Type.Union([Type.Literal('web'), Type.Literal('api')]),
  action: Type.String({ description: 'The operationId of the route.' }),
  method: Type.String(),
  route: Type.String({ description: 'Route pattern, without the query string.' }),
  targetType: Nullable(Type.String()),
  targetId: Nullable(Type.String()),
  outcome: OutcomeSchema,
  statusCode: Type.Integer(),
  requestId: Nullable(Type.String()),
  details: Details,
}, { additionalProperties: false });

const serverLogFilters = {
  level: Type.Optional(LogLevelSchema),
  source: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  from: Type.Optional(TimeFilter),
  to: Type.Optional(TimeFilter),
  q: Type.Optional(FilterText),
};

const auditLogFilters = {
  actorType: Type.Optional(ActorTypeSchema),
  action: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  outcome: Type.Optional(OutcomeSchema),
  targetType: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  targetId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  from: Type.Optional(TimeFilter),
  to: Type.Optional(TimeFilter),
  q: Type.Optional(FilterText),
};

export const ServerLogQuerySchema = Type.Object({ ...serverLogFilters, ...paging }, { additionalProperties: false });
export const ServerLogExportQuerySchema = Type.Object({ ...serverLogFilters, format: Type.Optional(ExportFormat) }, { additionalProperties: false });
export const AuditLogQuerySchema = Type.Object({ ...auditLogFilters, ...paging }, { additionalProperties: false });
export const AuditLogExportQuerySchema = Type.Object({ ...auditLogFilters, format: Type.Optional(ExportFormat) }, { additionalProperties: false });

export const ServerLogPageSchema = Type.Object({ items: Type.Array(ServerLogEntrySchema), nextCursor: Nullable(Type.String()) });
export const AuditLogPageSchema = Type.Object({ items: Type.Array(AuditEntrySchema), nextCursor: Nullable(Type.String()) });
export const ServerLogSummarySchema = Type.Object({
  unseenWarnings: Type.Integer({ description: 'warn entries since the last "seen" marker.' }),
  unseenErrors: Type.Integer({ description: 'error and fatal entries since the last "seen" marker.' }),
});
