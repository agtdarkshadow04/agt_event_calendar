# Agent guide — AGT Event Calendar

A **Fastify** server (`server/`, Node 26, TypeScript) owns a **SQLite** database (`better-sqlite3`) and serves a
React 19 + Vite SPA (`src/`) plus a separate admin dashboard entry (`admin.html` → `src/admin/`). The REST API is
described by an OpenAPI 3.1 document generated from the TypeBox route schemas (`/api/openapi.json`). No router or
state library. No cloud services, no CDNs, and no outbound requests from the server, except `IamClient`
(`server/iam.ts`) to AGT IAM while the optional AGT sign-in is on (spec §9.5). User prefs and bookmarks live in
`localStorage`. Besides the single Admin there are optional **members** (spec §9.4): Editors submit events without
the captcha, Moderators also review them; local accounts, or AGT accounts through AGT IAM.

**Database: SQLite**, because one instance serves one community: a single admin plus moderated public submissions
write rarely, the data is small, and one process owns it. Deployment: Docker Compose (`docker-compose.yml`) or a
local systemd service on Ubuntu/Debian (`deploy/agt-event-calendar.service`); both are documented in `README.md`.

This app follows, and is the reference implementation of, the
**[AGT Web Application Specification](docs/agt-webapp-spec.md) v7.0.0-rc.1**
(`agtdarkshadow04/agt_webapp_specification@v7.0.0-rc.1`), the release candidate of 7.0.0, which the calendar
implements before 7.0.0 is released (SPEC-1, SPEC-2). Pin `v7.0.0` once it is tagged, before the next release.
Read it before changing architecture, API, security, UI or deployment. `docs/agt-webapp-spec.md` is a pinned copy of that tag: never edit it (SPEC-2). Propose rule changes as
a PR to the spec repository (SPEC-4); move to a newer spec version in a PR of its own (SPEC-3). Where this app
differs from the spec, see [Deviations](#deviations-from-the-agt-web-app-spec) below.

## Branches (read first)

- `main` is the default branch and holds the code. Work on a feature branch and open a PR into `main`.
- Branches that serve live instances (`staging`, `prod`, if present) are **never pushed to directly**.

## Commands

```bash
npm ci              # install (lockfile is committed; prefer ci over install)
npm run check       # lint + test + build — run this before every commit
npm run lint        # strict tsc check of client, server and tests (no ESLint/Prettier)
npm test            # test:client (src/lib/*.test.ts) + test:server (server/test/*.test.ts)
npm run build       # SPA → dist/, server bundle → dist-server/index.mjs
npm run dev:server  # build + run the server on :8080 (reads ./config.yaml, data in ./data)
npm run dev         # Vite dev server on :5173, proxies /api to :8080
npm run test:e2e    # build + Playwright browser tests (needs `npx playwright install --with-deps chromium` once)
docker compose up -d --build   # the real deployment
```

Run a single test file:

```bash
npx esbuild server/test/migration.test.ts --bundle --platform=node --format=esm --packages=external --loader:.sql=text --outdir=.test-build/server --out-extension:.js=.mjs && node --test .test-build/server/migration.test.mjs
```

The Vite "chunks larger than 500 kB" warning on build is pre-existing and expected.

## Where things live

| Path | Purpose |
| --- | --- |
| `.github/workflows/ci.yml` | CI on every PR and push to `main`: `npm ci`, install-script check (STACK-7) and `npm run check`; a second job runs `npm run test:e2e` (TEST-2) |
| `CHANGELOG.md` | Release notes (Keep a Changelog 1.1.0), newest first; `server/test/version.test.ts` checks it against `package.json` |
| `server/index.ts` | Entry point: loads `config.yaml` (`AGT_CONFIG_FILE`), opens the DB, reads `AGT_SETUP_PASSWORD`, listens |
| `server/app.ts` | `buildApp()`: security headers/CSP, error handling, public API, submissions, setup, login, static SPA |
| `server/adminRoutes.ts` | Admin-only API (session + `x-agt-request: 1` CSRF header required) |
| `server/logs.ts`, `server/migrations/logs/*.sql` | Log store (`logs.sqlite`, own `LOG_MIGRATIONS`): server log, audit log, pino logger, retention, export. All log SQL |
| `server/audit.ts` | The single `onResponse` audit hook, `setAudit()`, IP hashing via the log store |
| `server/logRoutes.ts` | Admin log API (`/api/admin/logs/*`); no route edits or deletes audit entries |
| `server/startup.ts` | Server log entries written at startup (version, migrations, config and setup-password warnings) |
| `server/openapi.ts`, `server/schemas.ts` | `@fastify/swagger` setup (`/api/openapi.json`) and the TypeBox schemas of every route |
| `server/config.ts` | TypeBox schema for `config.yaml` and `EDITABLE_SETTINGS` (dashboard-editable keys) |
| `server/context.ts` | `AppContext` and settings precedence: **config file > dashboard > default** |
| `server/db.ts`, `server/migrations/*.sql` | Numbered plain-SQL migrations, version in `PRAGMA user_version` |
| `server/repository.ts` | All SQL queries |
| `server/images.ts` | Image checks by magic bytes (PNG/JPEG/WebP/GIF, no SVG, ≤ 10 MB) and storage |
| `server/migration.ts`, `server/zip.ts` | Migrate from Amplify (ZIP import) and safe ZIP reading |
| `server/backup.ts` | Backup export / restore (never writes `config.yaml`); manifest checks (`parseManifest`); restore steps, rollback and `restore-failed.json` (BAK-4, BAK-10, BAK-11) |
| `server/dataWrite.ts` | Operation lock (`idle`/`backup`/`restore`/`restore_failed`), `withDataWrite()`, `503 maintenance`, job runner |
| `server/altcha.ts`, `server/passwords.ts`, `server/session.ts` | Captcha, scrypt hashes, cookie sessions (the Admin's and the members', MEM-4) |
| `server/authentication.ts` | The one `onRequest` hook (AUTH-9, MEM-5): the Admin cookie on `/api/admin/*`, the member cookie on `/api/member/*` (sets `request.member`), CSRF on every admin and member write |
| `server/members.ts`, `server/memberRoutes.ts` | Member accounts (spec §9.4): local and AGT sign-in, the member's own password, the Admin's Members tab (`/api/admin/members`), and `GET /api/admin/iam` |
| `server/memberEventRoutes.ts`, `src/lib/memberEvents.ts` | Members' events (#79): submitting without ALTCHA (`submissions.rateLimit` per member), their own list, editing and withdrawing pending events, the Moderators' queue and status changes; the shared rules of who may do what |
| `server/iam.ts` | AGT sign-in (spec §9.5): `IamClient`, the only outbound request (`POST <iam.baseUrl>/api/v1/auth/verify`), the IAM-5 answer mapping, `iamStatus()` |
| `src/lib/memberApi.ts` | The public UI's member calls |
| `src/components/AccountModal.tsx`, `MemberEventsModal.tsx` | The account dialog (sign-in with the local/AGT radio group, password change, sign-out) and the My submissions / Moderation lists (`?page=login|submissions|moderation`) |
| `src/admin/MembersPanel.tsx` | The Members tab |
| `tests/e2e/fake-iam.ts`, `tests/e2e/members.spec.ts` | A fake AGT IAM (port 4182, a second Playwright `webServer`) and the member and AGT sign-in browser tests |
| `server/test/` | `node:test` + Fastify `inject()`; `helpers.ts`; `fixtures/amplify-migration/` is the reference ZIP |
| `tests/e2e/`, `playwright.config.ts` | Playwright browser tests (TEST-6): `setup.e2e.ts` is the first-run setup project; `fixtures.ts` fails a test on any console error or CSP violation |
| `.github/PULL_REQUEST_TEMPLATE/release.md` | Release PR checklist (VER-12, TEST-6 to TEST-9): `?template=release.md` |
| `src/App.tsx` | Calendar root: API loading, filters, modals, bookmarks, `?event_id=` deep links (legacy IDs → UUID) |
| `src/lib/validation.ts` | **Shared** validation (server + browser). Change rules here only |
| `src/lib/errors.ts` | Error and field codes, `fieldError()`, and the translated `errorText()` / `fieldErrorText()` |
| `src/lib/api.ts`, `src/lib/client.ts` | API types/helpers and the browser fetch wrapper (`cache: 'no-store'`) |
| `src/lib/csv.ts`, `src/lib/holidays.ts` | Legacy CSV parsing, used only by Migrate from Amplify |
| `src/components/Markdown.tsx` | The only Markdown renderer. Raw HTML → text, HTTP(S) URLs only |
| `src/components/PortalGlyphs.tsx` | Portal codes as glyphs (NMS Glyphs Mono), only for 12-hex-digit codes |
| `src/components/SubmitEventModal.tsx`, `altcha.ts` | Public submission form with the bundled ALTCHA widget (lazy-loaded) |
| `src/admin/` | Admin dashboard; strings in `src/admin/i18n.ts` |
| `src/admin/ServerLogPanel.tsx`, `AuditLogPanel.tsx`, `LogShared.tsx` | Server log and Audit log tabs (filters, paging, export, details); helpers in `src/lib/logs.ts` |
| `src/translations.ts` | Public UI strings for 10 locales (~2000 lines — grep, don't read whole) |
| `src/agt-base.css` | AGT base stylesheet (UI-16): tokens, fonts, page background, buttons, fields, modals, notes. Copied unmodified from the spec; **never edit** |
| `src/styles.css` | All public styling (grep for the class you need); imports `agt-base.css` first; admin styles in `src/admin/admin.css` |
| `public/` | Static assets incl. the bundled fonts (NMS Futura, NMS Glyphs Mono, flags) and their licence files, copied unmodified from the spec (`server/test/assets.test.ts` checks the hashes). Large binaries — don't open |
| `deploy/` | systemd unit and Caddy example for local installations |
| `docs/agt-webapp-spec.md` | Pinned copy of the AGT Web Application Specification v7.0.0-rc.1 (tag `v7.0.0-rc.1`). Never edit; source: `agtdarkshadow04/agt_webapp_specification` |

## Conventions and gotchas

- **Translations:** every key in `english` (`src/translations.ts`) and in `en` (`src/admin/i18n.ts`) must
  exist, non-empty, in all 10 locales. `translations.test.ts` and `adminTranslations.test.ts` enforce this.
  Find locale blocks with `grep -n "^const [a-z]*: Translations" src/translations.ts`. Brand names that are
  never translated go in `COMMON_TRANSLATIONS`. Interpolate with `formatTranslation(template, { key })`.
- **Errors (API-6, I18N-6):** the server sends an `error` code, English `message` and `params`; field errors and
  `notices` are `FieldError { field, code, message, params? }` built with `fieldError()` from `src/lib/errors.ts`
  (standard codes first; app-specific ones go in `ERROR_CODES` / `ADMIN_ERROR_CODES` / `FIELD_CODES`). Every code needs an
  `'error.<code>'` / `'field.<code>'` string in all 10 locales (`src/translations.ts`; admin-only codes in
  `src/admin/i18n.ts`). The client shows errors only through `errorText()` / `fieldErrorText()` (admin:
  `errorMessage(error, admin)` / `fieldMessage()` from `src/admin/context.ts`), never `error.message` directly.
- **No hardcoded UI text** in components — use `getTranslations(locale)` / `getAdminTranslations(locale)`.
  Server error messages are English.
- **Content safety (do not weaken):** never add `rehype-raw` or any plugin that turns raw HTML into elements,
  and never use `dangerouslySetInnerHTML` for user- or admin-supplied content. Render Markdown only through
  `src/components/Markdown.tsx`. Keep `urlTransform={markdownUrlTransform}`. Never accept SVG uploads or trust
  a client `Content-Type`; check images with `validateImage()`. Keep the CSP `script-src 'self'`.
- **Config precedence is enforced on the server.** Anything that writes the `settings` table must reject or
  skip keys for which `isDefinedInConfig()` is true.
- **IDs:** new events always get `crypto.randomUUID()`. `legacy_id` is set only by Migrate from Amplify and
  is never a key. Validate with `isUuidV4()` / `isLegacyEventId()`.
- **Schema changes:** add a new `server/migrations/000N_*.sql` and append it to `MIGRATIONS` in `server/db.ts`.
  Never edit a released migration. Restore upgrades older backups by running the migrations.
- **No outbound requests** from the server, and no CDN assets in the client. Bundle everything. The one exception is
  `IamClient` in `server/iam.ts`, to `iam.baseUrl` while AGT sign-in is available (spec IAM-2). Never log, store or
  return the traveller's password, AGT IAM's token, `censusSession`, `travellerFound` or
  `AGT_EVENT_CALENDAR_IAM_API_KEY` (IAM-5, IAM-9). Tests use a fake AGT IAM on a loopback port, never the real one.
- **Members (spec §9.4):** handlers read `request.member` (set by `server/authentication.ts`) and never inspect
  cookies; the member cookie is never accepted on admin routes, nor the Admin's on member routes. Authorize roles
  with `roleAtLeast()` from `src/lib/api.ts` on the server (`403 forbidden`); hiding a control is never access
  control. Anything that ends a member's access (role change, deactivation, password reset, deletion) deletes their
  `member_sessions` rows (AUTH-4). Member sessions are never backed up and a restore empties them (MEM-9). The AGT
  sign-in calls AGT IAM in the route's `config.prepare` step, before the data write (IAM-6, BAK-8).
- **Fetching:** the client uses `apiRequest()` (`cache: 'no-store'`); event data is never persisted
  client-side — don't add caching/service workers.
- **Tests:** client tests (`src/lib/*.test.ts`, non-recursive glob) run in plain Node with no DOM; stub
  `globalThis.window` as `bookmarks.test.ts` does. Server tests use `createTestServer()` from
  `server/test/helpers.ts` (temp data dir, cheap captcha). Put new logic in `src/lib/` or `server/` with tests.
- Times are stored/validated as UTC; the UI shows and accepts the user's chosen time zone (`settings.ts`, `datetime.ts`).
- **Node.js 26 and npm 11.20+ only** (`engines`, `engine-strict=true` in `.npmrc`). npm skips dependency install
  scripts not listed in `allowScripts`: after adding or upgrading a dependency that has one, run
  `npm install-scripts approve|deny <pkg>` so that `npm install-scripts ls` lists nothing (CI fails otherwise).
  Approving a new script needs a reason in the PR (STACK-7).
- TypeScript is `strict` with `noUnusedLocals`/`noUnusedParameters`; lint fails on unused symbols.
- Accessibility matters: every dialog uses `useDialog()` (Escape, focus trap, focus return), icon buttons need
  `aria-label`s (from translations), and a control's accessible name must contain its visible text (no `aria-label`
  that replaces visible text). New UI gets a browser test; `npm run test:e2e` runs axe on every page and dialog.
- **API routes:** every `/api/` route declares TypeBox schemas (`params`, `querystring`, `body`, every success
  response and `default: ErrorBodySchema` via `errorResponses`) plus `operationId`, `tags`, `summary` and
  `security` (`SECURITY.*` from `server/openapi.ts`). Response schemas must list every field: the serializer drops
  undeclared ones. Multipart bodies are documented with `config.multipartBody` (Fastify can't validate them).
  `server/test/openapi.test.ts` fails if a route is missing from the document or incomplete.
- **Admin CRUD responses:** create → `201 { <resource>, notices }`, replace → `200 { <resource>, notices }`,
  delete → `204` with no body. A breaking API change bumps the major version in `package.json`.
- **Styles (UI-16):** never redefine a base token or re-add a rule `src/agt-base.css` defines; add a modifier class
  for a calendar-specific variant (e.g. `.settings-import-status.error-note`). Text in `--agt-red` never goes on
  `--surface-soft` (A11Y-1).
- **Portal codes** are shown with `<PortalGlyphs>` next to the hex text; never use the glyph font for other text.
- **Data writes (BAK-8):** every `/api/` route declares `config: { writesData: true | false }` (registration throws
  otherwise) and every job runs through `context.operation.runJob({ name, writesData }, fn)`. `writesData: true` means it
  changes the main database or `uploads/`; session rows and the log store are not data. Writing functions in
  `repository.ts` and `images.ts` call `assertDataWrite()` and throw outside `withDataWrite()`, so add that call to any
  new one. Startup and restore write as the operation owner (`asOperationOwner()`); tests that seed data directly do too.
- **Logging:** user actions go to the audit log, never `request.log.info`. Handlers describe the change with
  `setAudit(request, { targetType, targetId, actor?, details })` (`server/audit.ts`); the `onResponse` hook audits every
  non-GET `/api/` route, every GET route with `config: { audit: true }` (downloads, exports) and every 401/403/429.
  `details` holds names, changed field names and counts, never passwords, Markdown bodies, file contents or the values
  of failed fields. Server-caused events use `app.log` with a `source` (`startup`, `config`, `migrations`, …); `info`
  and above land in the server log. Log store schema changes go in `server/migrations/logs/` (`LOG_MIGRATIONS`).
- **Versioning (§21):** every PR that ships changes (code, assets, migrations, `Dockerfile`, `docker-compose.yml`,
  `deploy/`, `config.example.yaml`) bumps the version with `npm version X.Y.Z --no-git-tag-version`, relative to the
  last release tag, and adds its entries under `## [X.Y.Z] - Unreleased` in `CHANGELOG.md` (VER-6, VER-8, VER-9).
  Docs-only, test-only and `AGENTS.md` changes need no bump. Create tags and GitHub Releases only when the
  maintainer asks (VER-12).
- Commit messages: short imperative sentence (e.g. “Add event action toast notifications”).

## Deviations from the AGT web app spec

This table is the only list of the calendar's deviations; the spec itself no longer has one. Rows not marked
"to fix" are kept on purpose: **don't copy them into other apps.**

| Rule | What differs | Why |
| --- | --- | --- |
| NAME-2, CFG-2 | Env vars `AGT_SETUP_PASSWORD`, `AGT_CONFIG_FILE`, `AGT_SERVER_HOST`, `AGT_STATIC_DIR` (no `EVENT_CALENDAR` segment); session cookie `agt_session`; Compose service `calendar` and volume `calendar-data`; SQLite file `agt-calendar.sqlite` | Legacy names from before the spec. Renaming them would break existing `.env` files, sign everyone out and orphan the data volume. |
| CFG-5 | Backup/import upload limits are under `migration.*` instead of `backup.*` | Operators may already set them in `config.yaml`; unknown keys stop the server. |
| STACK-1 | Extra runtime dependency `papaparse` | Parses the legacy CSVs for Migrate from Amplify. |
| IAM-1 | AGT sign-in's status (`{ enabled, available, missing }`) is served by `GET /api/admin/iam`, not added to the `GET`/`PUT /api/admin/settings` responses | Those responses are a plain array of setting states; adding a field would change their shape, a breaking API change (VER-3). Proposed as a spec clarification before 7.0.0 is released |
| SEC-8, CFG-5 | **To fix:** `altcha.hmacKey` is still accepted in `config.yaml` (ignored, with a startup warning) | Deprecated in 3.0.0 so existing config files still load (VER-10, spec 5.0.0 upgrade notes); remove it from the schema in 4.0.0, the next major release. |
