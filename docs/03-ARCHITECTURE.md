# Grabit Architecture

## Signup monitoring

`GET /api/v1/admin/users/signup-monitoring` extends `AdminUserService` with aggregate-only, KST hourly signup monitoring for announcement/today/24h/7d windows (admin + `audit.read`). `/admin/users` refreshes it every 60 seconds while visible. It reads users, social accounts, reservations and payment approval timestamps without new tracking or writes. A single SQL snapshot compares an equal preceding interval. Withdrawn users remain included; merged/admin users are excluded. The `users.created_at` B-tree supports selective ranges. Definitions, local EXPLAIN evidence and limitations are in [the signup monitoring runbook](runbooks/signup-monitoring.md).

## Consented visitor analytics

`AnalyticsModule` owns public `GET /api/v1/analytics/config`, `POST /api/v1/analytics/events`, public withdrawal `POST /api/v1/analytics/withdraw`, authenticated `POST /api/v1/analytics/identify`, aggregate `GET /api/v1/admin/analytics` (`audit.read`) and `PUT /api/v1/admin/analytics/settings` (`security.manage`). Both the `ANALYTICS_ENABLED` environment gate and shared DB switch default off. The frontend's separate, optional consent is required; DNT/GPC and excluded private routes override it. Existing marketing-receipt consent is not reused.

Tables are `analytics_events` (allowlisted append-only events), `analytics_sessions` (coarse context and verified account links), `analytics_attribution` (frozen signup acquisition), `analytics_rollups` (KST hour/day aggregates), `analytics_settings` (shared kill switch/rebuild cursor), and `analytics_opt_outs` (hashed withdrawal tombstones). Raw/session/attribution retention is 90 days, identifier-free aggregates 365 days, and Valkey liveness 5 minutes. Signup/payment/cancellation facts are read from the existing source tables, not duplicated as browser completion events.

`AnalyticsDatabaseModule` adds one hard-capped connection per API/worker process, explicitly counted in the deploy connection budget. Ingestion drops busy batches rather than joining the ticketing pool. `AnalyticsMaintenanceModule` is loaded only by the existing five-minute bounded worker and registers a deduplicated `analytics-maintenance` pg-boss job for bounded rollup/backfill and deletion. Withdrawal serializes against ingestion by visitor and removes raw/account links before confirming completion; delayed batches are rejected and aggregates rebuilt. See [ADR 0013](adr/0013-first-party-consented-analytics.md) and [the analytics runbook](runbooks/visitor-analytics.md) for event definitions, partial coverage, consent withdrawal, capacity/cost, and activation gates. Current legal documents remain unchanged; the [ko/en amendment](legal/analytics-privacy-amendment-draft.md) is a review draft.

## 1. Architecture Summary

Grabit is a pnpm monorepo with four runtime packages:

- `apps/web`: Next.js 16 App Router web application
- `apps/api`: NestJS 11 modular monolith API
- `apps/edge-proxy`: Cloudflare Worker Route proxy for the public Web/API hosts
- `packages/shared`: shared Zod schemas, TypeScript types, constants, i18n keys, and runtime flag helpers

The production architecture is intentionally simple:

```mermaid
flowchart TB
  Browser["Browser / mobile browser"]
  Edge["Cloudflare Worker Route\npublic host proxy"]
  Web["Cloud Run: grabit-web\nNext.js 16 standalone"]
  API["Cloud Run: grabit-api\nNestJS 11 modular monolith"]
  Worker["Cloud Run Job\nbounded background worker"]
  Scheduler["Cloud Scheduler\nevery 5 minutes"]
  PG["Cloud SQL PostgreSQL 16\nsource of truth"]
  Valkey["Valkey / Redis via ioredis\nlocks, queue, cache, pub/sub"]
  R2["Cloudflare R2\nposters, SVG seat maps, public assets"]
  Toss["Toss Payments"]
  OAuth["Kakao / Naver / Google OAuth"]
  Msg["Resend + Twilio Verify / NAVER SENS"]
  Obs["Sentry + Cloud Logging/Monitoring"]

  Browser --> Edge
  Edge --> Web
  Edge --> API
  Web --> API
  Scheduler --> Worker
  Worker --> PG
  Worker --> Valkey
  API --> PG
  API --> Valkey
  API --> R2
  API --> Toss
  API --> OAuth
  API --> Msg
  Web --> Obs
  API --> Obs
```

Core principles:

- PostgreSQL is the durable system of record.
- Redis/Valkey is used only for low-latency state: seat locks, queue, throttling, cache, and Socket.IO pub/sub.
- API remains a modular monolith. Module boundaries follow business capability, not deployment boundaries.
- Shared schemas/types prevent web/API drift where payloads cross package boundaries.
- Production startup fails closed for unsafe runtime configuration instead of silently degrading.

## 2. Package And Runtime Truth

| Layer | Current implementation |
| --- | --- |
| Workspace | `pnpm@10.28.1`, Node.js `>=22`, Turborepo tasks |
| Web | Next.js 16, React 19, TypeScript 5.9, Tailwind CSS v4, next-intl, TanStack Query, Zustand, React Hook Form, Toss web SDK |
| API | NestJS 11, Drizzle ORM, PostgreSQL driver, ioredis, Socket.IO, pg-boss, Sentry, Passport strategies |
| Shared | Zod schemas/types/constants exported from `packages/shared/src/index.ts` |
| Deployment | Docker images built by GitHub Actions and deployed to Cloud Run; Cloudflare Worker deployed separately with Wrangler |
| Storage | Cloud SQL PostgreSQL, Redis/Valkey, Cloudflare R2 |

Installed versions are governed by `package.json` and `pnpm-lock.yaml`; documentation must not override manifest truth.

## 3. Frontend Architecture

### 3.1 Route Surface

Current App Router files:

| Route area | Files |
| --- | --- |
| Home/search/catalog | `/`, `/ticket` (same home), `/categories`, `/search`, `/genre/[genre]`, `/ranking`, `/upcoming`, `/venues`, `/performance/[id]` |
| Auth | `/auth`, `/auth/callback`, 비밀번호 재설정 route, `/auth/verify-email` |
| Booking | `/booking/[performanceId]`, `/booking/[performanceId]/confirm`, `/booking/[performanceId]/complete` |
| My Page/library | `/mypage`, `/mypage/reservations/[id]`, `/wishlist`, `/recent` |
| Field | `/field/check-in` |
| Legal | `/legal/terms`, `/legal/privacy`, `/legal/marketing` |
| Runtime flags | `/api/runtime-flags` (`bookingEnabled` plus the web server clock `serverNow`, `Cache-Control: no-store`) |
| Admin | `/admin`, `/admin/performances`, `/admin/performances/new`, `/admin/performances/[id]/edit`, `/admin/bookings`, `/admin/operations`, `/admin/support-content`, `/admin/banners`, `/admin/translations`, `/admin/seat-operations`, `/admin/field-monitor`, `/admin/settlement`, `/admin/security`, `/admin/audit`, `/admin/consent-audit`, `/admin/users`, `/admin/cutover` |

### 3.2 State And Data Flow

| State type | Tooling | Examples |
| --- | --- | --- |
| Server state | TanStack Query hooks | performances, search, booking, reservations, admin dashboards, field monitor |
| Client booking state | Zustand | selected floor/seats, booking progress, auth session state |
| Forms | React Hook Form + Zod | signup, profile, booking terms, admin event forms |
| Realtime | Socket.IO client | seat status updates by showtime room |
| Locale | next-intl routing + shared locale constants | `ko`, `en`, `th`, `zh-CN` |
| Runtime flags | TanStack Query (`useRuntimeFlags`) | A failed `/api/runtime-flags` read is retried (full-jitter backoff, at least any `Retry-After`) and keeps the last good value; until a value loads, booking stays closed with a "checking" message, never "opens later", and the read is repeated on a jittered interval growing from 10s to 60s |
| Server clock | `lib/server-clock.ts` | Offset measured from `serverNow` in `/api/runtime-flags`; booking open, seat-lock, queue-access and payment countdowns, the checkout pay button (seat lock/queue access before prepare, the server payment deadline after it, and the showtime start), list and card sale badges, the status-filtered home list refetch, and the My Page resume-payment and cancel deadlines compare server instants with `getServerNowMs()` instead of the device clock (device clock until a sample exists). A sample is used only when its round trip is at most 2.5s; an offset within rtt/2 + 250ms is treated as 0 so an NTP-synced device keeps its own clock. The detail page re-reads the flags once 20–30s before the booking start to refresh the sample; that instant is on the server clock, so the timer is re-armed (same jittered instant, still one re-read) whenever a sample corrects the offset after mount |

### 3.3 Component Boundaries

The web app is grouped by operational surface:

- `components/home`: banners and home sections
- `components/performance`: cards, grids, status and pagination
- `components/auth`: login, signup, phone verification, profile, auth guard
- `components/booking`: date/showtime picker, floor selector, SVG seat viewer, selection panel, payment deadline, Toss widget, completion QR
- `components/reservation`: reservation list/detail, QR card, refund timeline, cancellation modal
- `components/promo`: time-boxed partner promo cards (see [Partner promo cards](#partner-promo-cards))
- `components/field`: QR image helper, scanner check-in, offline sync status, field monitor
- `components/admin`: performance form, floor editor, booking table/export, support content, operations inbox, settlement, security, audit, users
- `components/ui`: shared primitives used by the app

Admin screens are dense operational tools. Public pages can be more visual, but booking and field surfaces prioritize clarity and speed over decorative layout.

The buyer storefront uses scoped `ticket-storefront` and `ticket-dialog` layout styles in `app/globals.css`. Its color aliases refer to the existing Grabit shared theme, including primary `#6C3CE0`, rather than overriding the brand palette; admin and field retain their existing theme. `useCatalogPerformances` and `useCatalogNavigation` share filter/pagination contracts across discovery routes. `TicketBookingPanel` reuses `DatePicker` and the server-corrected `useShowtimeSalesClock`; its `showtimeId` is a validated preference passed to the existing booking transition, not admission or a hold. Favorites are TanStack Query state keyed by Buyer Account ID. Recent views use only public performance IDs and timestamps in `grabit:recent-performances:v1` (24 entries, 30 days), with a clear action and no storage requirement for viewing detail.

## 4. Backend Architecture

### 4.1 NestJS Module Layout

`AppModule` imports the current modules:

| Module | Responsibility |
| --- | --- |
| `AuthModule` | registration, login, refresh, logout, social callbacks, email verification, auth completion |
| `UserModule` | current user profile, account withdrawal and account-owned performance favorites |
| `SmsModule` | phone verification send/verify |
| `ConsentModule` | consent item list, capture, admin consent audit |
| `PerformanceModule` | public performances, detail, home banners/hot/new |
| `SearchModule` | public search |
| `BookingModule` | seat locks, lock ownership, seat status, Socket.IO seat gateway, Redis client/provider |
| `QueueModule` | performance queue entry/session and booking admission guard |
| `ReservationModule` | reservation prepare, payment confirm, my reservations, detail, cancellation |
| `PaymentModule` | payment branch selection and Toss webhook handling |
| `RefundModule` | refund preview/request/admin refund and retry scheduling |
| `TicketModule` | QR ticket issue/read/verify and QR email scheduling |
| `FieldOperationsModule` | check-in verify/consume, offline sync, monitor summary/logs |
| `AdminModule` | admin event, booking, support, banner, user, audit, security, cutover, settlement, upload APIs |
| `TranslationModule` | admin translation source/draft/review/publish |
| `FeatureFlagsModule` | API runtime booking flag authority |
| `TrafficModule` | app-layer rate/throttle policies |
| `PrewarmModule` | protected Cloud Run prewarm control |
| `HealthModule` | `/api/v1/health` (Valkey PING, startup probe), `/api/v1/health/live` (liveness probe) |
| `PgbossModule` / `JobsModule` | pg-boss provider and workers |

### 4.2 HTTP Prefix And Guards

- `main.ts` sets global prefix `api/v1`.
- `ThrottlerGuard` is global and runs after `JwtAuthGuard`. Its `default` throttler (60/min per route) tracks the JWT-verified user, otherwise the trusted client IP (IPv6 grouped by /64). It never tracks client-chosen cookies, admission tokens or headers, because a fresh value per request would get a fresh bucket. `TrafficDefenseService` adds named policies on top: booking mutations, signup per IP, `login-account` and `email-verification-verify` per email + IP, `password-reset-email` and `email-verification-send` (anonymous request/resend) per email across IPs, `account-email-send` per signed-in user + email, and `account-email-address` per email across accounts. Policies match the template of the Express route that dispatched the request, lower-cased, because Express 5 routes case-insensitively and ignores a trailing slash; matching the raw URL would let `/auth/LOGIN` skip them. HEAD counts as GET. Each email policy reads the email from the same place the route does; for login that is passport-local's body-then-query lookup. The throttle runs before the route's validation pipe, so every route with a per-address bucket shared across IPs or accounts declares its body schema with `@ThrottleEmailBody`. A body the route rejects (400, no mail) only counts against the route's default bucket (per IP, or per user when signed in). An accepted body is keyed by its parsed email, trimmed and lower-cased. The account lookup must ignore case as well, otherwise a case variant spends the owner's budget without mail. An accepted request for an address without a usable account sends nothing, but then nobody can use the flow for that address. For an address with an account, the anonymous routes mail the owner on every accepted request, so whoever spends an owner's budget also delivers fresh codes or links to that owner. `account-email/request` answers 409 without mail for an address another account owns. Its address bucket (`account-email-address`, 10 per 15 min) is therefore separate from the anonymous one, so that owner keeps request/resend. Remaining risk: two or more phone-verified accounts can fill that bucket for an address nobody owns yet, so another account cannot switch to it for the rest of the window. Each slot they fill mails the address. Route overrides live in `modules/traffic/route-throttles.ts`. Auth endpoints get per-IP limits with shared-NAT headroom (code verify matches the signup allowance, 300 per 15 min), and cookie-less `POST /auth/refresh` is not counted. Signed-in account-email verification routes are also limited per user. Field operations and `GET /users/me` use 600/min per user and client network, because a gate phone reloads the check-in page for every scanned QR link. The Toss webhook skips IP throttling and relies on its secret guard and event ledger. With Valkey, `modules/traffic/throttler-storage.ts` replaces the @nest-lab Redis storage script so that requests rejected while a bucket is blocked are not counted. Otherwise they would fill the next window and renew the block indefinitely.
- `JwtAuthGuard` is global; public endpoints use the `@Public` decorator.
- Concurrent JWT principal reads, browser refresh-session validation and queue-entry performance gates use `FreshReadBatcher`. It collects the current I/O turn, queries at most 128 distinct keys at once and runs one query per reader at a time. It retains no results: a read arriving after a query starts joins a later database snapshot, including for the same key. JWTs still use current database account status, role and verification flags; session queries still require the token owner and an unrevoked, unexpired token. Performance visibility and sales cutoffs are read again for later entries, while actor-specific decisions remain separate. The DB pool size, admission cap, seat Lua scripts and payment transactions are unchanged.
- Access-token verifiers prepare the configured signing key as a Node `KeyObject` once, avoiding repeated PEM parsing and HMAC-key conversion during request bursts. Passport HTTP authentication, the public seat-read throttle and the Socket.IO transport guard still verify each token's signature and expiry; no token result or account authority is cached. The seat-read helper rebuilds its verifier when the configured key string changes. The socket guard keeps its explicit HS256 restriction.
- Admin authorization uses role and capability guards.
- Global validation uses the Zod validation pipe.
- Global exception filters are registered through `createGlobalExceptionFilters()` (`apps/api/src/common/filters/`): a catch-all HTTP exception filter first, then the Toss payment exception filter, because Nest matches global filters from the last registered.
  - `HttpException` responses keep every extra field of an object response (`code`, `blockers`, `retryAfterMs`, `errors`, `errorCode`, ...) next to `statusCode`, `message` and `timestamp`.
  - Any other error answers `500 {"statusCode":500,"message":"Internal server error"}` without its internal message; 4xx errors that carry an HTTP status (body-parser 413) keep that status.
  - 5xx responses, including unexpected errors and Toss provider failures answered with `502`, are reported to Sentry. The unexpected-error log line redacts bound SQL parameters and appends the cause chain (pool timeout, deadlock).
  - A failed public `GET /api/v1/health` or `GET /api/v1/health/live` answers `503` with the Terminus result (`status`, `info`, `error`, `details`): the same Redis/Valkey metadata the `200` body already exposes plus the sanitized indicator message (and, for `live`, the `endedClients` labels), so probes and smoke scripts can see which dependency is down.
- CORS origins are derived from `FRONTEND_URL`, with production requiring HTTPS origins. `FRONTEND_URL` may list several origins separated by commas; REST CORS and the `/booking` and `/queue` Socket.IO gateways accept every listed origin through `apps/api/src/config/frontend-origins.ts`, while redirects and email links that need one URL use the first entry.
- `helmet` and `cookie-parser` are installed at bootstrap.

### 4.3 API Surface

The following table summarizes actual controller groups. It is intentionally grouped by controller responsibility rather than pretending every action has a separate public product feature.

| Group | Endpoints |
| --- | --- |
| Health | `GET /api/v1/health`, `GET /api/v1/health/live` |
| Auth | `GET /api/v1/auth/email-availability`, `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`, email verification endpoints, auth recovery endpoints, Kakao/Naver/Google social start/callback, `POST /api/v1/auth/social/complete-registration` |
| User | `GET/PATCH /api/v1/users/me`, `POST /api/v1/users/me/withdrawal`, `GET /api/v1/users/me/favorites`, `PUT/DELETE /api/v1/users/me/favorites/:performanceId` |
| SMS | `POST /api/v1/sms/send-code`, `POST /api/v1/sms/verify-code` |
| Consent | `GET /api/v1/consent/items`, `POST /api/v1/consent/capture`, `GET /api/v1/admin/consent-audit` |
| Performance | `GET /api/v1/performances`, `GET /api/v1/performances/:id`, `GET /api/v1/venues`, `GET /api/v1/home/banners`, `GET /api/v1/home/hot`, `GET /api/v1/home/new` |
| Search | `GET /api/v1/search` |
| Support content | `GET /api/v1/support-content?locale=` (public; Valkey cache 30s per locale cleared by admin mutations, 120 req/min per client, scheduled/ended notices filtered, urgent/maintenance/payment notices fall back en → ko by translation group) |
| Queue | `POST /api/v1/queue/performances/:performanceId/enter`, `GET /api/v1/queue/sessions/:queueSessionId` |
| Booking | `POST /api/v1/booking/seats/lock`, `DELETE /api/v1/booking/seats/lock/:showtimeId/:seatId`, `GET /api/v1/booking/my-locks/:showtimeId`, `DELETE /api/v1/booking/seats/lock-all/:showtimeId` (single and all-seat unlock release only the caller's own locks and keep the seats of the caller's orders still awaiting payment, see §6.2), `GET /api/v1/booking/schedules/:showtimeId/seats` |
| Reservation/payment confirm | `POST /api/v1/reservations/prepare`, `POST /api/v1/payments/confirm`, `GET /api/v1/users/me/reservations`, `GET /api/v1/reservations`, `GET /api/v1/reservations/:id`, `PUT /api/v1/reservations/:id/cancel`, `PUT /api/v1/reservations/:id/cancel-pending` |
| Payment | `POST /api/v1/payments/branch`, `POST /api/v1/payments/branch/release`, `POST /api/v1/payments/async-return`, `POST /api/v1/payments/toss/webhook`, [가상계좌 입금 통지 및 미입금 반납](runbooks/toss-virtual-account.md) (`POST /api/v1/payments/toss/deposit-callback`, `POST /api/v1/payments/virtual-account/close`) |
| Refund | `GET /api/v1/reservations/:id/refund-preview`, `POST /api/v1/reservations/:id/refund` (whole booking, including add-ons). The former individual-seat preview and cancel endpoints return HTTP 410. `POST /api/v1/reservations/:id/ticket-items/:ticketItemId/cancellation-status` reconciles an existing frozen cancellation command for its owner. |
| Ticket | `GET /api/v1/tickets/reservations/:id`, `POST /api/v1/tickets/reservations/:id/email` |
| Field | `GET /api/v1/field/check-in/showtimes`, `POST /api/v1/field/check-in/verify`, `POST /api/v1/field/check-in/consume`, `POST /api/v1/field/check-in/offline-sync`, `POST /api/v1/field/benefits/redeem`, `GET /api/v1/field/monitor/summary`, `GET /api/v1/field/monitor/logs` |
| Prewarm | `POST /api/v1/internal/prewarm/services/:serviceName`, `POST /api/v1/internal/prewarm/services/:serviceName/step-down` |
| Admin performance/content | `GET/POST /api/v1/admin/performances`, `GET/PUT/DELETE /api/v1/admin/performances/:id`, `POST /api/v1/admin/performances/:id/publish`, `POST /api/v1/admin/performances/:id/seat-map`, upload endpoints, banner endpoints, support-content endpoints, translation endpoints |
| Admin operations | dashboard summary/revenue/genre/payment/top-performances, bookings list/detail/export/refund/manual-open, operations inbox, signup failures, seat operations, field monitor, settlement, security, audit, users, cutover gates |

Any new endpoint documentation should be generated from the controller files, not from product guesses.

## 5. Data Architecture

### 5.1 Source Of Truth

The Drizzle schema under `apps/api/src/database/schema/*` is the database source of truth. `packages/shared/src/*` defines cross-package contracts but does not replace the database schema.

Current schema groups:

| Area | Schema files |
| --- | --- |
| Identity | `users.ts`, `social-accounts.ts`, `refresh-tokens.ts`, `email-verification-tokens.ts` |
| Consent/legal | `consent-items.ts`, `consent-audit-logs.ts`, `terms-agreements.ts`, `legal-content.ts` |
| Catalog | `performances.ts`, `performance-drafts.ts`, `venues.ts`, `showtimes.ts`, `castings.ts`, `price-tiers.ts`, `banners.ts`, `performance-favorites.ts` |
| Layout/seats | `venue-layouts.ts`, `venue-layout-floors.ts`, `venue-layout-sections.ts`, `venue-layout-seats.ts`, `seat-maps.ts`, `performance-seat-tiers.ts`, `performance-seat-assignments.ts`, `seat-inventories.ts` |
| Booking/payment | `booking-policies.ts`, `reservations.ts`, `reservation-seats.ts`, `reservation-payment-failure-diagnostics.ts`, `payments.ts`, `payment-webhook-events.ts`, `refunds.ts` |
| QR/entry | `ticket-items.ts`, `tickets.ts`, `ticket-scan-events.ts` |
| Benefits | `ticket-benefits.ts` |
| Admin/audit | `admin-audit-logs.ts`, `booking-operation-audit-logs.ts`, `admin-access-allowlist.ts`, `seat-operation-history.ts`, `account-merge.ts` |
| Support/translation | `support-threads.ts`, `support-messages.ts`, `support-faqs.ts`, `support-notices.ts`, `translation-sources.ts`, `translation-drafts.ts` |

### 5.2 Shared Contracts

`packages/shared` exports:

- `schemas/auth.schema.ts`
- `schemas/user.schema.ts`
- `schemas/consent.schema.ts`
- `schemas/performance.schema.ts`
- `schemas/booking.schema.ts`
- `schemas/field-operations.schema.ts`
- `schemas/admin-operations.schema.ts`
- `schemas/admin-dashboard.schema.ts`
- `schemas/benefit.schema.ts`, `schemas/finance-ledger.schema.ts`, `schemas/performance-preparation.schema.ts`, `schemas/ticket-item.schema.ts`
- `checkout-payment-method.ts`, `auth-return.ts`, `catalog-freshness.ts`, `field-check-in-ingress.ts`, `seat-identity.ts`
- related `types/*`, `constants/*`, and `flags.ts`

Use shared schemas for request/response validation and UI contract tests whenever the payload crosses web/API boundaries.

### 5.3 Migrations

- Drizzle config lives in `apps/api/drizzle.config.ts`.
- Migration SQL is stored in `apps/api/src/database/migrations`.
- CI and deploy workflows run Drizzle migration steps before production deploy.
- Production migration should run through the workflow/runbook, not through ad hoc local mutation.
- Author a schema change by editing `apps/api/src/database/schema/*.ts` first, then running `pnpm --filter @grabit/api exec drizzle-kit generate --name <name>` (generate does not connect; any `DATABASE_URL` value works). It writes the SQL, `meta/<NNNN>_snapshot.json` and the journal entry together. Hand-edit the generated SQL when needed (`IF NOT EXISTS`, backfills, comments), but keep its snapshot. A data-only migration uses `drizzle-kit generate --custom --name <name>`, which writes an empty SQL file and a copy of the previous snapshot.
- Drizzle applies every pending migration in one transaction, and the Deploy workflow sets the session `lock_timeout` through `PGOPTIONS` (`MIGRATION_LOCK_TIMEOUT`, default `5s`). A `SET LOCAL lock_timeout` in one migration stays in force for every later migration of the same batch, so never set it longer than `MIGRATION_LOCK_TIMEOUT` (or to `0`), and never use a session-level `SET`. `apps/api/src/database/migration-lock-timeout.spec.ts` enforces this from 0038 on; the applied 0033 keeps its historical `10s`. A migration that truly needs a longer wait ships alone in an approved window with a raised `MIGRATION_LOCK_TIMEOUT` repository variable.
- The newest snapshot must describe the schema after the newest journal entry. `apps/api/src/database/schema/migration-snapshot.schema.spec.ts` fails when the last migration has no matching snapshot, when the snapshot `prevId` chain breaks, or when the TS schema differs from the snapshot (the next `generate` would re-create existing objects, audit #161). Snapshots stop at 0024 and resume at `0046_snapshot.json`, generated from the TS schema through 0046; the ones in between are not reconstructed.
- The historical 0015 duplicate means journal `idx` and some SQL file numbers differ (`0047_support_thread_audit_actions` is `idx` 48). `0049_performance_favorites` is `idx` 49 and `0050_venue_layout_templates` is `idx` 50; the next generated file is `0051_*`. Keep the generated name, or rename the SQL file, snapshot and journal tag together. Journal `when` values must keep increasing: the migrator applies only entries newer than the last applied one.
- `0049_performance_favorites` adds an empty relation with composite `(user_id, performance_id)` primary key, cascading foreign keys, and a user/date index. It does not rewrite existing catalog or booking data. Apply it before deploying the favorites API through the approved migration workflow. Additions lock per account with a transaction-scoped advisory lock, so idempotent concurrent saves cannot exceed the 200-item account limit. Authenticated endpoints take account identity solely from the verified session.
- Do not use `drizzle-kit push` against shared databases. `performances.search_vector` and `idx_performances_search` exist only in SQL, and the database order of the `admin_audit_action` and `seat_status` enum values (from `ADD VALUE` history) differs from the TS order, so push would drop or re-create them.

### 5.4 Public Catalog Cache And View Counts

`PerformanceService` serves public list, detail, home hot/new, and home banner reads through `CacheService.getOrLoad` (read-through Valkey cache, TTL up to 300 seconds and capped at the next booking start or banner schedule boundary, and for list and home hot/new pages also at the last showtime start of a listed performance).

- Public cards (list, search, home hot/new) and the public detail read a performance whose showtimes have all started as `ended`, whatever its stored status (`catalog-card.ts`: the card selection carries `max(showtimes.date_time)`, the detail uses its `showtimes`; the cutoff is `now >= date_time`, the same as the showtime sales cutoff). A performance without showtimes keeps its stored status. The `ended` status filter also lists these rows, the `selling` and `upcoming` filters and the hot list leave them out, and lists that hide ended performances (`ended=false` on the genre list and search, home new) hide them too. A page cached before the last showtime of a performance it does not list can keep that performance in the wrong filter for up to the 300-second TTL.

- Every cache key embeds a generation token (`cache:generation:catalog:{list|home|banner|detail:<id>}`). Readers fetch the token before reading PostgreSQL. After each committed admin mutation, translation publish, or translation source edit, `CatalogFreshnessService` replaces the token and deletes the scope's keys (`cache:performances:list:*`, `cache:home:*`, `cache:home:banners*`, `cache:performances:detail:<id>*`). A read that raced the commit can only fill the superseded key, so stale data is not republished after invalidation. If the token cannot be read, the request bypasses the shared cache.
- Each API instance memoizes a token for 250 ms. A warm public read therefore costs one Valkey `GET` for the payload, plus at most one token `GET` per scope per instance every 250 ms. A bump is visible at once on the instance that made it and within 250 ms on the others.
- A rejected token write is retried once after 200 ms and then logged as an error. Public detail cache hits do not re-check `publish_state` in PostgreSQL, so if Valkey rejected writes while a performance was unpublished or deleted, save it again in the admin UI once Valkey recovers. Until then the cached detail can stay public for up to 300 seconds. Reservation and booking gates read PostgreSQL and are not affected.
- Concurrent reads for one key share the pending Valkey read and, on a miss, the DB load (single-flight). Cache hits therefore transfer and parse the payload once for overlapping callers. Completed values are not retained locally. Reads with `readThrough: false` use a separate in-flight map and cannot join a cached result.
- Public detail reads do not write to PostgreSQL. `PerformanceViewCounter` counts views in process. Every 10 seconds each instance folds them into `performances.view_count` with one simple-protocol message: `SET LOCAL lock_timeout` 1s and `statement_timeout` 3s, an ordered `FOR NO KEY UPDATE` pass, and one batched `UPDATE`. PostgreSQL runs the message as one implicit transaction and commits before replying, so no client round trip happens while row locks are held. After a failure the transaction rolls back and the deltas are retried on the next flush.
- The flush timer runs in every API instance regardless of `BACKGROUND_PROCESSING_ENABLED`. With `--cpu-throttling` it can fire late, when the next request wakes the instance. Views not yet flushed are lost if an instance stops without a graceful shutdown.
- Guarded admin detail reads are neither cached nor counted, and return the stored `status` rather than the derived public status.
- List query input is bounded by `performanceQuerySchema` (`sub` ≤ 100 characters, `page` ≤ 1000, `limit` ≤ 100, `ids` ≤ 50 UUIDs). Omitted genre means all ten supported genres. Region, venue, inclusive KST date overlap, status and ID filters run before count and pagination. Inverted date ranges return no rows. Search uses the same catalog filters, a trimmed keyword of 1–200 characters and the same pagination bounds. Sorting has a stable performance-ID tie break; opening order places unknown open times last.
- List cache version `ticket-catalog-v5-all-genres` separates the new defaults from old cached rows. `sub` and the additional filter tuple are hashed into bounded keys; empty pages remain cached for at most 10 seconds. Existing generation invalidation and booking/showtime time boundaries still apply. `GET /api/v1/venues` derives venue names, addresses and counts only from published performances.
- `GET /api/v1/home/banners` returns only banners with `isActive=true`, a home placement (`home_hero`, `home_secondary`), and status `active` or `scheduled`, whose `startsAt`/`endsAt` window contains the current time. A `scheduled` banner without `startsAt` stays hidden. `paused`, `draft`, and `expired` banners are never public.
- Admin banner create and update reject (400) a `scheduled` banner without `startsAt`. A partial update checks the merged row in the same `UPDATE`, so setting only `status` or clearing only `startsAt` cannot leave one behind.
- Visibility changes made directly in SQL bypass these invalidations and can stay cached for up to 300 seconds. After such a change, save the performance or banner once in the admin UI to invalidate the cache.

## 6. Booking And Concurrency

### 6.0 Venue Layout Versions And Booking Workspace

`VenueLayoutService` exposes immutable templates through `GET/POST /api/v1/admin/venue-layouts` and `GET /api/v1/admin/venue-layouts/:id`, guarded by `event.write`. Listing uses an exact venue name and returns up to 100 versions. Saving the same venue/layout name takes a transaction advisory lock and inserts a new version, floors, sections and seats plus the `venue.layout.create` audit row. Template prices are not stored. Migration 0050 adds the template flag and floor config; existing performance-owned overlays remain non-templates.

`seatMaps[].venueLayoutId` pins a performance to one template version. `PerformanceIntakeService` verifies the venue and exact geometry/section identities before linking, then stores performance-specific tier assignments and prices. Shared versions are never rewritten by performance saves. An edited floor, SVG, seat set or section detaches the form to a performance-owned copy; existing sales/history structure protection remains authoritative. A venue created only by a template can receive its address from its first performance; another performance's shared address cannot be overwritten.

Admin JSON bodies have a bounded 2 MiB allowance for venue/seat imports. The named scoped parser preserves Nest's default JSON parser and body limit for buyer/payment routes. Seat and assignment inserts use batches of 1,000; a 10,000-seat save and pin is covered through real HTTP and PostgreSQL.

The buyer workspace has a compact schedule selector, floor/section availability, a bounded SVG viewport and a desktop selection sidebar/mobile expandable footer. Section focus uses the rendered seat bounds, and the keyboard list filters the same section. Live availability paints existing SVG nodes without resetting pan/zoom. Seat clicks still acquire a server hold immediately and next-step navigation still rechecks ownership. Checkout remains the existing server-priced prepare/confirm flow; no NOL discount or wallet policy is inferred. See [source observations and measured capacity](research/nol-booking-rebuild-2026-10-26.md).

### 6.1 Seat Locks

Fresh metadata reads for the same showtime or performance are coalesced during bursts: lock policy, publication/sales context, floor seat map, canonical prices and layout assignments. Different keys proceed independently and a caller arriving after a query starts waits for a new query. Actor permission, current sales cutoff and each requested seat are checked per caller. Consent prechecks share a fresh read only on the default DB executor; transactional consent capture always uses its own executor and snapshot. No TTL is added to these reads, and inventory, buyer ticket counts, Lua mutations and reservation/payment transactions keep their existing boundaries.

Queue admission's showtime-to-performance lookup uses the same fresh-read rule. Lock/prepare prechecks batch distinct buyer/performance ticket counts and showtime/floor/seat inventory reads, at most 128 keys per SQL statement. Ordinary single-key reads retain their original query. Batch rows are matched by the complete request identity; a missing or invalid result rejects the read instead of treating it as zero tickets or an available seat. Verified-phone account aggregation, sold/held-cancelled/disabled rejection, caller error ordering and each later ownership recheck remain in place. These readers are not used for confirm's transaction or its advisory lock, and no completed result is cached.

Seat locks are managed by `BookingService` and Redis/Valkey.

- Lock keyspace is showtime-scoped.
- Lock ownership is per user.
- Lock and unlock operations use Lua-compatible atomic checks.
- Max-ticket policy is enforced from performance booking policy. Seat lock, prepare and
  confirm count the confirmed tickets of every Buyer Account that verified the same phone
  number (E.164 identity via `parseE164`); an account without a verified phone counts alone.
  SQL narrows candidates through `idx_users_verified_phone_suffix` (last 8 digits) and the
  confirm-time advisory lock uses the same phone scope (`apps/api/src/database/ticket-limit.ts`).
  Seat lock and prepare also count seats the other accounts of that phone hold in unexpired
  `PENDING_PAYMENT` reservations (read through `idx_reservation_seats_reservation_id`), so a
  second account stops before payment; the buyer's own pending orders and the confirm-time
  snapshot stay on confirmed tickets.
- Showtime sales close at `showtimes.date_time`: seat lock and prepare (new and retried
  orders) reject a started showtime with 403, including Admin Booking Bypass.
- Seat lock state is reflected in `GET /api/v1/booking/schedules/:showtimeId/seats`. The endpoint is public, accepts only UUID showtime IDs, and has its own default-throttler budget of 60 requests per 10 seconds, counted per account when the request carries a valid access token and per trusted client IP otherwise, IPv6 clients per /64 prefix (cookies never select the bucket). Its snapshot is cached for at most 1 second (shared Valkey key `seat-status-cache:{showtimeId}`, a 500 ms per-instance copy, and one in-flight computation per showtime per instance). Every seat change an instance sends (its own lock and unlock, and every `seat-update` it broadcasts for payment, cancellation, release or admin seat operations) is applied on top of any snapshot not read more than 100 ms (clock skew allowance) after that change, so a client re-reading after its own lock or unlock on the same instance sees it without forcing a recomputation; a snapshot read clearly later wins. The response carries `generatedAt`, the server time the underlying snapshot was read. Lock, prepare and confirm decisions never read this snapshot.
- Snapshot staleness persists on the client: a re-read routed to an instance that has not seen a change (or a re-read during a socket reconnect) can return a snapshot up to 1 second older than a `seat-update` event the client already applied, and replacing the cached map with it shows the older state for that seat until its next event or re-read. The web client keeps such events: it remembers each seat's latest `seat-update` for 10 seconds and re-applies those received after the earliest instant the snapshot can have been read (request start minus the 1 second cache age, or `generatedAt` converted with the server clock offset if that is older, minus a 500 ms margin) on top of every seat-status response (`apps/web/lib/booking/seat-event-overlay.ts`). Erring early only re-applies a state the snapshot already has; a change the socket never announces (Redis TTL expiry) still arrives with the next poll.
- The seat status read does not modify `{showtimeId}:locked-seats`. Members whose lock key expired by TTL are removed by an atomic sweep that runs at most once per 10 seconds per showtime across instances, triggered when a snapshot is recomputed.
- Seat updates are broadcast over Socket.IO rooms named by showtime. The rooms are unauthenticated, so the payload carries only the seat and its state, never the user who locked or bought it; a client learns the result of its own lock from the lock API response.
- Every seat change is sent as `seat-update.v2`, and every state except `locked` also as the legacy `seat-update`, in that order. Web bundles from before audit #92 drop a selected seat on a `locked` `seat-update` that does not name the buyer (now every one, including the buyer's own lock), and they only listen to `seat-update`; without `locked` there they cannot orphan the buyer's lock. Such a tab, opened before the API rollout or left on a rolled-back web, sees other buyers' locks only through seat-status polling and lock 409s until it is reloaded. Current web bundles listen to both events: a legacy event that matches a non-locked `seat-update.v2` of the same seat received within 10 seconds is its copy and is skipped, and an API without v2 (rollback) still works through the legacy event. Remove the legacy event (API and web) in the next release (TODO in `booking.gateway.ts` and `use-socket.ts`).
- Contexts without a Socket.IO server, such as the bounded background worker, publish seat updates straight to Valkey in the `@socket.io/redis-adapter` format with the same event rule (one message per event, v2 first), so cancelled-seat releases processed by the Job still reach open seat maps.

Local development can use an in-memory Redis-compatible mock when Redis URL is absent. Production cannot silently use that fallback.

The web seat selection page (`BookingPage` + `useSeatLockController`) keeps the selection aligned with the server locks:

- Each lock request is awaited on its own promise; at most one lock request per seat is in flight. A seat dropped while its lock is pending (double tap, showtime change, reset) is released when the lock lands, and a lock is never sent while a release of the same seat or of the whole showtime is in flight. While the page's own lock/release of a seat is in flight, the seat map shows that seat as held (still selected) or available (dropped) instead of as another user's, so it can be picked again right away. A lock that fails without a definite answer (no response, or a 5xx) for a seat the user already dropped is released explicitly, because the server may hold it anyway.
- Seat update broadcasts only update the seat map. They never say whose lock a seat is (the room is unauthenticated), so a `locked` event never removes a selected seat: the seat's own lock response decides (a 409 rolls it back) and `my-locks` read-backs detect a hold the user lost.
- Seat update events are recorded for the snapshot overlay when they arrive, but written to the seat-status cache in batches (`useBookingSocket`): one `setQueryData` per animation frame, merged into the cache present at flush time, keeping only the latest event per seat. Without frames (hidden tab) a batch is written at most 150 ms after its first event, and a visibility change writes it at once; leaving the showtime drops the unwritten batch. The page rebuilds the per-floor seat states once per cache write and keeps the previous Map of every floor whose states did not change, so a batch for another floor leaves the shown floor's seat states, the memoized `SeatMapViewer` props and the click handler (which reads seat states through a ref) unchanged. A low-end Android INP measurement under an opening-peak event rate is still an open operations item.
- Changing the date or showtime releases the previous showtime's locks; re-selecting the current showtime keeps them. If the previous showtime's `my-locks` never loaded, lock-all is sent anyway (it only releases the caller's own locks, and never the seats of the caller's orders still awaiting payment). A selection that is not an open showtime of the current performance (another performance, or a showtime that started) is released and reset.
- Showtimes whose `date_time` has passed are not offered and close while the page is open (`now >= date_time`, same cutoff as the server, judged on the server-corrected clock like the other booking time decisions).
- `my-locks` snapshots reconcile the selection (drop seats the server no longer holds, restore held seats) only when requested after every lock/unlock response of that showtime and after the page mounted, so a released seat is never restored from an older or previously cached snapshot. Seat requests for another showtime (releasing the showtime just left) do not hold back the new showtime's snapshot. A lock that lands while the first `my-locks` load is still in flight is followed by one more read after that load. Checkout starts only after a `my-locks` read requested after the click; if no such read succeeds, the user is asked to try again.
- The hold timer always follows the latest server deadline and clears when no seat is selected; when the seat hold (not the queue access window, see §6.2) expires the page re-reads `my-locks` before releasing anything, and the checkout handoff carries the server deadline capped by the queue access window. An expiry notice is dismissed only by a deadline that is still ahead.
- Lock success patches seat status locally. A seat-level lock conflict (409: held by someone else, sold, refund in progress, disabled) marks only that seat locally. A "held by someone else" 409 (the server answers the same when the seat is already the user's, e.g. from another tab), a per-user limit 409 or a transport/5xx failure re-reads `my-locks` at most once per 10 s per showtime (one trailing read for later failures). Lock failures never reload the whole seat map. Seat status is polled while the tab is visible (30–60 s connected, 10–20 s while the socket is down, per-viewer jitter; a window focus refetches it only when older than 15 s) because Redis TTL expiry is not broadcast. After the first room join it is read once more, after any load that was already in flight (that load predates the join); reconnects reload it after a random delay of up to 3 s.

### 6.2 Queue Admission

`QueueModule` manages queue entry/session state. The admission guard protects booking mutations by validating:

- queue session binding,
- showtime or performance binding,
- admission activity window,
- order binding for the provider handoff (`POST /payments/branch`) and payment confirm: the same browser session that prepared the order, or the admission cookie of a live queue session as a fallback.

Admin bypass exists for controlled tests and operational flows, not for normal buyers.
Only a full admin (`resolveAdminCapabilitySnapshot(...).superuser`: the `admin` bundle or a
legacy admin without bundle/capabilities) may bypass the queue, the Sitewide Booking Gate,
Performance Publication and the sale start time (`apps/api/src/common/admin-booking-bypass.ts`).
Restricted bundles such as scanner or finance also carry `role=admin` but queue and book
like Buyers. Callers must forward the capability claims; without them the bypass is denied.
The web booking CTA and route use the same verdict (`useBookingAvailability`), so such an
account sees the pre-open and gate-closed states and enters the queue like a Buyer.
The admission token is cookie-only: it is not stored on the Reservation and API responses
return the `cookie-bound` marker instead. Migration 0039 replaced historical raw values with
`sha256:<hex>` digests (rerun after a rolling cutover, see the relaunch runbook).

Queue time and slot contract:

- The API checks the active account and both email and phone verification before allocating a queue place. Status checks require the verified signed-in buyer. Batch promotion rechecks waiting accounts against PostgreSQL and removes buyers who have since lost eligibility.
- The account index is scoped to the performance. First entry creates its queue record and waiting membership atomically. Another authenticated device joins the same record with its own HTTP-only credential, bound to its actual refresh family and device slot. Both browsers observe the same FIFO position, admission instant and expiry. Orders store the identity of the browser that prepared them. After the buying window closes, only that browser receives its pending order's recovery details.
- Existing browser-scoped positions are indexed in place on first use of the performance. An eligible buyer keeps the earliest still-open admission, otherwise the frontmost waiting position. A retained old cookie can follow a merged position via an HTTP-only replacement cookie. The conversion keeps the original queue score, deadline and order bindings. Drain requests to the earlier API revision when switching traffic, since that revision still allocates places per browser.
- The browser defers the initial entry by one microtask and checks the effect generation before sending it. A synchronous cleanup/replay (including React Strict Mode) therefore sends one request; it cannot race a second request before the first admission cookie arrives. Manual retries and the server admission checks retain their existing behavior.
- A WAITING session expires after 30 minutes without a heartbeat. Each status poll or re-entry slides the expiry forward (at most one write per minute) while the waiting-line score keeps its original `queueOrder` (legacy sessions fall back to `enteredAt`), so a buyer who keeps the queue page open never loses the position. The admission cookie follows the session: every entry and status response sets it for 30 minutes while the session is `WAITING` and for 13 minutes (active window + re-entry grace) once it is admitted, so a tab that comes back from the background within the idle window still finds its position.
- Admission grants a 10-minute active window plus a 3-minute re-entry grace. Seat lock and prepare need the active window (`activeUntilAt` itself still counts); prepare enables payment recovery until the re-entry grace ends. After `activeUntilAt`, `enter` and status never report the session as `ADMITTED` again (see re-entry below).
- Payment confirm is authorised by the pending order binding first: the reservation must have been prepared under a queue admission (it carries a queue session id) by the same user, and its refresh token family and device slot must match the current browser session (the browser's current queue session itself is not compared), and the server payment deadline (including the provider handoff grace, at most 15 minutes after prepare) must not have passed. A confirmed order stays allowed for idempotent retries. The admission cookie is not required for confirm; the Redis session window is only the fallback for orders whose binding does not match. The provider handoff (`POST /payments/branch`) is admitted by the same rule before it records `checkout_started_at` or extends the deadline, so a browser that confirm would refuse (another device or browser, or a session signed in again after its refresh token family was revoked) gets the queue 403 (`대기열 입장 인증이 필요합니다` without an admission cookie) before the buyer authenticates with the provider. The handoff also checks the Sitewide Booking Gate like prepare and confirm (with the same Admin Booking Bypass), so a Prepared Checkout resumed after `BOOKING_ENABLED=false` gets 403 `예매는 추후 오픈 예정입니다` before `checkout_started_at` is recorded instead of after provider authentication at confirm. `POST /payments/branch/release` is not admission-guarded.
- After `POST /payments/confirm` confirms a purchase or commits a virtual account and its deposit holds, it returns the active slot on a best-effort basis. An issued account awaiting a transfer is excluded from queue re-entry recovery. Its seats remain held by the original reservation. The slot returned is the one of the queue session the order was prepared under (`reservations.queue_session_id`), never the session of the browser that sent the confirm, which differs when the Redis fallback authorised it. Payments finalised outside that endpoint keep the slot until the admission window ends. Returning the slot expires that admission, so one admission buys one order: choosing more seats needs a new queue entry, and a seat lock or prepare from another tab that shares the admission is refused with 403 (no `expired` event is pushed to it).
- Remaining seats are counted over the showtimes still on sale (C1, `now < showtimes.date_time`, the same condition as the entry gate): their capacity (seat-map seats × on-sale showtimes) minus their `sold`, `held_cancelled` and `disabled` inventory and their live seat locks. A started showtime can never sell again, so its free seats admit nobody. Members of `{showtimeId}:locked-seats` whose lock key already expired are removed during the count. The value is cached for 2 seconds, and concurrent cache misses on one instance share one computation. Once no showtime is on sale, reconcile admits nobody and a status poll is `403` with `errorCode: NO_BOOKABLE_SHOWTIME` (`이미 시작된 회차는 예매할 수 없습니다.`).
- Queue entry and status requests drive reconcile (at most one run per performance per second, exclusive by lock); seat lock, prepare and confirm never run it inline. Admission follows queue order; an entry is admitted directly only when every session ahead of it also fits into the free slots. Every direct or batched admission script rechecks the active set and the capacity version atomically. The default capacity is `min(remainingSeats, QUEUE_MAX_ACTIVE_ADMISSIONS)`. With `QUEUE_FIXED_ADMISSION=<performance UUID>:<limit>` the named performance admits up to that limit (1–1000) while any seats remain available. A zero-seat snapshot pauses new admission in either mode. Seat availability, purchase limits, active checkout and payment recovery keep their existing checks. `QUEUE_MAX_ACTIVE_ADMISSIONS` accepts integers 1–1000, retains 1000 when unset/blank, and has a workflow fallback of 200; the 2026-10-29 capacity profile explicitly sets 300. Wait estimates use the same cap. All instances must share it; lowering the cap does not revoke already admitted sessions, so change it after active sessions drain.
- Session state changes (create, admit, token rotation, heartbeat, payment recovery, expiry, slot return) are Lua scripts on the `{queue:<performanceId>}` slot that rewrite only their own fields of the stored record, so concurrent re-entry and reconcile cannot overwrite each other. One Buyer Account owns at most one waiting or admitted session per performance.

Completed purchases change the performance's capacity version and invalidate its remaining-seat cache before returning the active slot. Cache publication and direct/batched admission compare that version atomically. Counts overlapping a purchase are retried a bounded number of times; unstable counts leave buyers waiting. This retains the deployed sellout fix from [the 600-seat release](research/girl-rules-600-capacity-2026-10-27.md); the [300-admission follow-up](research/booking-capacity-fix-2026-10-29.md) changes only the bounded deployment profile and waiting transport.

New session ordering is assigned atomically in creation Lua as `max(request time, last-order + 1, waiting tail + 1)` on the same `{queue:<performanceId>}` slot. `enteredAt` remains the actual entry timestamp; `queueOrder` is the monotonic sort value. Equal-millisecond UUID ties and backward clock movement between API instances cannot reorder newly accepted entrants. Heartbeat/index recovery retains that value; the waiting tail also seeds an expired counter. For a strict FIFO rollout, close the booking gate, drain existing waiting/payment sessions, deploy all API instances at the same revision, then reopen. Legacy read compatibility does not make mixed old/new writers FIFO-safe.

Queue entry validates the performance before any queue key is created:

- a malformed `performanceId` is `400`; an unknown performance (or, for non-admins, an unpublished one) is `404` with `errorCode: PERFORMANCE_NOT_FOUND`;
- an `ended` performance is `403` with `errorCode: BOOKING_ENDED` for every role;
- when no showtime is still sellable (`now < showtimes.date_time`), entry is `403` with `errorCode: NO_BOOKABLE_SHOWTIME` for every role (`이미 시작된 회차는 예매할 수 없습니다.`, or `예매 가능한 회차가 없습니다.` without showtimes);
- before the booking start, non-admin entry is `403` with `errorCode: BOOKING_NOT_OPEN`, `bookingStartsAt` and `serverNow`.

The admission guard rejects a malformed `showtimeId` with `400` before it reaches the database.

Waiting browsers read their authoritative queue snapshot every 15–20 seconds, with one request in flight per browser and jitter between requests. Each status read has a 10-second deadline. On timeout the browser aborts the fetch, keeps its last known position and polls the same session after the usual interval. This also applies when an older entry response supplies only a session ID. An overdue response cannot overwrite a later admission. Waiting browsers do not open `/queue` Socket.IO connections: even a 200-position push window reproduced Cloud Run purchase availability failures in a sustained rehearsal, while the same API with status reads completed the sale without unexpected errors. Once a status read succeeds, an admission can be displayed up to one polling interval later, plus request/auto-entry time. Queue ordering, slot ownership and expiry remain server-authoritative. The API retains its queue events for older clients; use a drained rollout and account for any old clients in capacity planning. Seat-map Socket.IO updates and the cross-instance Redis adapter remain enabled after admission.

The waiting ETA is a range derived from the admission algorithm, not a per-position constant or a sample of recent movement (admission moves in waves, so short samples under-report). Reconcile uses the effective admission capacity for that performance. A slot returns when that session's authority window ends, at most active window + payment-recovery grace (780s) after admission, plus one reconcile interval (20s); a successful payment confirm returns it right away, so a slot has no guaranteed minimum hold (`QUEUE_SLOT_MIN_HOLD_SECONDS = 0`). Position `p` is admitted in cycle `ceil(p / effectiveAdmissionCapacity)`, so a waiting snapshot reports `etaSeconds = cycles * 800` as the upper bound at the current remaining seats and `etaMinSeconds = (cycles - 1) * QUEUE_SLOT_MIN_HOLD_SECONDS`, which is `0`. Seat sales and holds can reduce the default cycle capacity. A fixed event limit applies while at least one seat is available. With no remaining seat, no rank, or an upper bound above 3 hours it reports `etaUnavailable: true` and `etaSeconds = 10800`. No per-session ETA key is stored. The web shows `최대 약 N분` while the lower bound is 0 (and `약 N~M분` for a non-zero lower bound), `산정 불가` without remaining seats and `3시간 넘게 걸릴 수 있음` beyond the cap; the explanation says the figure is the longest wait at the current remaining seats and can grow as seats sell.

The web booking route shows a countdown for `BOOKING_NOT_OPEN`, corrects it with the server time (`serverNow`, or the error body `timestamp`, or else the server clock offset measured from other responses), and re-enters automatically at the open time plus up to 3 seconds of jitter. Pre-open waits are re-checked at least every 5 minutes, and an unknown open time every 15 seconds (plus jitter). An explicit `bookingStartsAt: null` means the open time is not scheduled and is used as is. Only when the 403 body has no `bookingStartsAt` key (an older API) does it read the open time from the public performance detail, reuse it for at most 60 seconds, and read it again when that time has passed but entry is still refused (a postponed open). A refusal after the known open time backs off 2s, 4s, 8s … up to 60s. When the automatic re-entry hits `429`, `5xx` or a network error it keeps the not-open surface and retries after 2s, 4s and 8s before showing the manual retry surface. It shows a closed surface for the closed-sale codes (with separate "not found" copy and a home link for `PERFORMANCE_NOT_FOUND` and `400`), also when a status poll answers `403` with one of them (for example `NO_BOOKABLE_SHOWTIME`), moves a waiting session whose status poll returns any other `404`/`403` to the re-entry surface. Every admitted buyer, including one waiting to enter manually, confirms the end of the admission window with a status request at `activeUntilAt`; a recovery-only session (below) is checked at `paymentRecoveryUntilAt` (or `reentryGraceUntilAt` from an older API). The not-open, blocked and waiting surfaces offer a way back to the performance page, since the booking route has no header and in-app browsers may have no back button; a surface without any action (loading, or an admission waiting for its automatic move) renders no footer.

Because seat lock and prepare need the active window (`activeUntilAt`) and payment recovery only extends payment confirm, the web seat screen counts down to whichever ends first, the seat lock or `activeUntilAt`, warns two minutes ahead, and switches to the queue-expired screen when the window closes. A seat lock refused with a queue 403 (`대기열 입장 시간이 만료되었습니다`, `대기열 입장 인증이 필요합니다`, `대기열 입장이 아직 승인되지 않았습니다`, `대기열 입장 정보가…`, e.g. after another tab used up the admission with a purchase) shows the localized queue-access notice and re-reads the queue status at once instead of waiting for the original window end. Leaving the seat screen because the access ended releases the seats of the selected showtime (`DELETE /booking/seats/lock-all/:showtimeId`) instead of leaving them locked for the rest of the seat hold, but only once the server answered that the admission ended with no order awaiting payment (`useQueue().accessEndedByServer`: an `EXPIRED` snapshot, a waiting position, a closed `ADMITTED` admission, or a status/entry `403`/`404` mapped to the closed or expired surface), and only when this tab itself selected seats (`selectedSeats` in the booking store); otherwise it only clears the local selection. Seat locks belong to the account, not to a browser session: the account-wide `my-locks` also lists seats another device of the same account holds, so it is never a reason to release. The local clock, a rejoin click whose entry has not answered yet and a failed check never release either: an order awaiting payment (`recoveryOrderId`) keeps its seats, and so does a closed `PAYMENT_RECOVERY` admission an older API reports without `recoveryOrderId` (its seats wait for the seat hold TTL). No seat screen opens while the unlock-all is in flight, so it cannot land after the next admission's first seat lock. Rejoining from the expired screen is a plain queue entry.

The server keeps the seats being paid for even when an unlock does arrive. Lock-all and the single unlock (`DELETE /booking/seats/lock/:showtimeId/:seatId`) skip every seat of the caller's `PENDING_PAYMENT` orders in that showtime that payment confirm would still accept (before `max(payment_deadline_at, admission_active_until_at)`, the deadline rule of the queue's recovery lookup, read from `reservations` ⋈ `reservation_seats`), whichever queue session or device prepared them. So a session that expired on the PC cannot take the seats the phone of the same account is authenticating with Toss, and that confirm still finds its seat locks. The skipped seats are left out of `unlockedSeats`, and a refused single unlock still answers 204 with the lock in place. If that read fails, nothing is released and the request fails (fail closed; the locks still expire with their TTL). Seats the other device only selected, without a prepared order, are still released by lock-all because the lock set is per account. The confirm page's payment-return recovery cancels its pending order first (`cancel-pending`), so its later lock-all releases those seats as before.

The server never hands an admission whose active window has closed back out as an admission. When `enter` or a status poll finds an `ADMITTED` session past `activeUntilAt` (or an `EXPIRED` one still retained for its 5 minutes), it looks for a `PENDING_PAYMENT` reservation prepared under that queue session that payment confirm would still accept through the order binding (same user, refresh token family and device slot, before `max(paymentDeadlineAt, admissionActiveUntilAt)`, for a showtime that has not started yet: the sales cutoff `now < showtimes.date_time`, `showtimeOnSaleCondition`; `idx_reservations_queue_session_id`). With such an order the session is kept for payment recovery only. Other devices see an expired buying window. The preparing browser’s snapshot is `PAYMENT_RECOVERY` with `autoEnter: false` and `recoveryOrderId` (the order's toss order id), no new window is granted and the slot is not extended (reconcile still returns it after `max(activeUntilAt, paymentRecoveryUntilAt)`), and confirm goes through the order binding. Without one the session is expired at once, even inside the payment-recovery grace (for example after the confirm page cancelled the pending order), which also ends the Redis confirm fallback for it: a status poll reports `EXPIRED`, and `enter` purges it and returns a new `WAITING` position in the same request instead of `EXPIRED`.

The web never opens the seat screen for an admission whose `activeUntilAt` has passed. A `PAYMENT_RECOVERY` snapshot that names an order (`recoveryOrderId`, `autoEnter: false`) shows a payment-recovery screen instead, with "continue payment" (`/booking/{performanceId}/confirm?resumeOrderId={orderId}`) and the buyer's reservation list. "Continue payment" resets the booking store first, like the reservation list's resume, so checkout restores the order from the server; checkout then pays it without a new prepare (see the confirm step below), which is what lets the payment finish after `activeUntilAt`. Any other admission past its window shows the expired screen and enters once more on its own (at most once per entry the user starts), which takes the new waiting position the server issues.

The web relies on this server contract. An API without it (a rollback of this release's API alone) reuses the closed admission during the re-entry grace: the web then stays on the expired screen after its one automatic re-entry and keeps the seats, so roll back the web together with the API.

The confirm step inherits the same earlier deadline and keeps `activeUntilAt` separately (`queueAccessExpiresAt` in the booking store). When that window ends before the seat lock, the pay button is blocked with an access-ended notice and a rejoin action (which cancels any pending order, releases the seats and returns to the booking route) instead of the seat-lock message; a seat-lock or payment deadline that passes while the page is open also blocks the pay button on time. The window only gates prepare: resuming a Prepared Checkout (`resumeOrderId`, order lookup `ready`, i.e. `PENDING_PAYMENT` before Provider Handoff and before its payment deadline) with its saved method, plus its stored Provider Charge Quote for a foreign method, sends no new prepare and is not blocked by it. The handoff (`POST /payments/branch`) re-validates the saved method, the deadline and the owned seat locks, and the handoff and payment confirm are both admitted through the order binding, so this works only in the browser session that prepared the order (or one holding a live admission for the performance). Resumed elsewhere, the handoff answers a queue 403 before any provider checkout; checkout then blocks the pay button with a notice to finish the payment where it started or to rejoin the queue (which cancels the order), and the order stays payable from the bound session. Choosing another method, or a foreign order without a stored quote, still needs prepare inside the window.

### 6.3 Reservation Prepare

`ReservationService.prepareReservation` validates before writing a pending reservation:

- booking flag,
- account verification,
- required consent rows (booking requires `terms` and `privacy` on an active document version; see the [consent document versions runbook](runbooks/consent-document-versions.md)),
- duplicate seats,
- showtime booking context,
- booking policy, including `allowedPaymentMethods` for a new order or a changed method
  (409 `CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE` from `@grabit/shared` before seat TTLs
  change; prepare does not re-check an unchanged fixed method, but Provider Handoff and
  payment confirm re-check the stored method against the current policy, below; a missing
  policy row means the platform default `['CARD']`, as in the public performance policy),
- showtime sales cutoff,
- active lock ownership,
- canonical seat/tier/price,
- queue admission.

Checkout treats that 409 as a payment-method choice, not a seat failure: it keeps the seats
and order identity and asks for another method. With the performance policy cached, it also
disables payment for a method outside the policy before prepare. The Toss widget cannot hide
individual methods, so the widget variant configuration must match the policy. The admin
performance form offers `CHECKOUT_CONFIGURABLE_PAYMENT_METHODS` from `@grabit/shared`
(`CARD`, `TRANSFER`, `SIMPLE_PAY`, `FOREIGN_EASY_PAY`): exactly the categories the checkout
widget mapping can submit, so every method prepare may reject is one an admin can allow.

The server enforces the same set (`apps/api/src/modules/payment/payment-method-policy.ts`):
the performance's stored methods (or the `['CARD']` default) intersected with
`CHECKOUT_CONFIGURABLE_PAYMENT_METHODS`, so `VIRTUAL_ACCOUNT` and `MOBILE_PHONE` are never
sold even when a stored policy lists them. `POST /payments/branch` checks both the
requested and the stored Checkout Payment Method against it and answers 409
`CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE` before `checkout_started_at` is written. The
branch also applies the C1 sales cutoff (403 `이미 시작된 회차는 예매할 수 없습니다.` before
the handoff is recorded) and caps the extended payment deadline and seat-lock TTL at
`showtimes.date_time`. Removing a method from a performance's policy while it is on sale
compensates the orders already in that method: their confirm or async DONE is refunded,
not issued. The admin performance form therefore warns when a method stored on a published
performance is unchecked (the publish state comes from the preparation read, since
`GET /admin/performances/:id` does not carry it) and enables `공연 정보에 반영` only after the
operator confirms the impact. A stored list keeps only the methods the form can show: a
legacy `VIRTUAL_ACCOUNT`/`MOBILE_PHONE`-only policy opens with no method checked and a note
that those methods are not stored, so the at-least-one-method validation blocks saving
instead of the form storing `CARD`. Only a missing policy uses the `['CARD']` default.

Reservation numbers are `GRP-<KST date>-<8 base32 CSPRNG chars>`. A unique collision
regenerates the number (bounded retries); a concurrent prepare that lost the `toss_order_id`
race answers through the idempotent existing-order path.

The pending reservation stores server-side payment deadline, queue recovery timestamps,
Checkout Payment Method and Provider Charge Quote. Authenticated order lookup reads the
Reservation even before a Payment exists, so full-document returns can recover the same
order, seats and deadline. Provider handoff freezes its method and quote after validating
owned seat locks; an unknown in-flight checkout cannot be abandoned during its active
window. Checkout resuming a prepared order with its saved method goes straight to that
handoff without a new prepare (§6.2), so in the browser session that prepared the order
(the order binding) the resume also works after the queue access window; another browser
session is refused at the handoff, before the provider checkout. A fail URL alone never cancels or replaces an order. See
[the prepared checkout ADR](adr/0010-preserve-prepared-checkout-across-provider-returns.md).

Buyer payment-return recovery (2026-11-09):

- Browser Back keeps the saved order, seats, add-ons and charge quote on checkout. A
  `pageshow.persisted` event clears the browser's stale SDK-in-flight flag and resumes
  server lookup; it never clears `checkout_started_at`. Normal SDK/redirect dismissal
  codes are not shown as payment-error toasts. Confirmed orders still open their tickets.
- Unknown handoff, provider processing, approved-but-not-finalized, and delayed result
  have distinct guidance. Checkout and reservation detail poll pending local state every
  three seconds while visible. Only a resolved failed/expired order offers seat reselection;
  a pre-handoff order can resume with another method. The original seat/queue deadline is
  not extended by viewing or checking status. Ten minutes is a delay-notice threshold,
  not authority to cancel, release seats or start another payment.
- `POST /api/v1/payments/status-check` accepts only `orderId` and authenticates its owner.
  For a pending asynchronous-wallet handoff it reuses the stored payment key; when missing,
  it attempts `/v1/payments/orders/{orderId}` with the foreign-easy-pay key only. Some widget
  MIDs do not support that lookup: 404, `NOT_FOUND_MERCHANT`, malformed responses and network
  errors return `outcome: unavailable` without releasing the handoff. A discovered key is
  re-read and verified through the existing async-return reconciliation path, including
  its locked finalization and late-payment compensation rules. Other orders return
  `not_needed`. Provider calls happen on manual check, not every local polling tick.
- The [Toss cancellation API](https://docs.tosspayments.com/reference#결제-취소) documents
  cancellation of approved payments. [SDK destroy](https://docs.tosspayments.com/sdk/v2/js/payment#paymentdestroy)
  closes an iframe and aborts the browser request; it is not documented as final closure of
  an external Alipay QR transaction. The [foreign-wallet guide](https://docs.tosspayments.com/guides/v2/payment-window/integration-foreignpay)
  requires asynchronous final-result handling. Immediate method switching for an unresolved
  Alipay checkout therefore remains blocked; no unverified termination API is invoked.
- Ticket holders can start a separate add-on payment from their seat in My Reservations. The order references `reservations.addon_ticket_item_id` and uses the existing checkout, provider approval, and reconciliation flows. The purchase creates zero additional seats. Both approval paths issue paid entitlements on the original Ticket Item. Seat cancellation creates one durable refund per supplemental payment. See [paid booking add-ons](runbooks/paid-booking-addons.md).
- Reservation detail and completion itemize frozen seat prices, each add-on, booking fees,
  and order total. A 380,000 KRW seat plus 80,000 and 150,000 KRW add-ons and a 2,000 KRW
  booking fee totals 612,000 KRW; add-ons must not disappear from the receipt. Before approval,
  the foreign quote is labeled an amount to be charged, not an amount already charged.
  Cancellation deadlines are shown only after completed payment. Historical order amounts
  and quotes are never recomputed from today's catalog or FX rate.

The browser validates the live widget selection and payment-terms status before handoff.
When the Toss SDK rejects `requestPayment` for any reason (a pre-checkout validation error
such as `NEED_CARD_PAYMENT_DETAIL`, or a checkout the buyer opened and closed), or the branch
response is lost or comes back as a 5xx, it calls
`POST /api/v1/payments/branch/release`; the server clears the handoff only for
merchant-confirmed methods, within 45 seconds, with no Payment row, under the order's confirm
lease, and only when no payment confirm was ever attempted for the order. Payment confirm
records that attempt in Valkey (`{payment-confirm-attempt}:<orderId>`, 30 minutes) before it
can call Toss, because its lease ends with the request even when the outcome is unknown.
Reusing the released order relies on `PAYMENT_PROCESSING_TOTAL_CAP_MS` (15 minutes after
creation, `payment-handoff-policy.ts`) staying below Toss' 30-minute READY expiry: a closed
checkout's late EXPIRED webhook then only meets a confirmed, failed or expired order, never a
retry still in progress (`payment-handoff-policy.spec.ts` asserts the relation).
The pending-payment worker fails a handoff whose release never arrived only after deadline +
45 minutes and only when the Toss transaction ledger of every configured MID key has no
transaction for the order (`AbandonedPaymentHandoffService`;
`PAYMENT_HANDOFF_ABANDON_SWEEP_ENABLED=false` disables it). Orders it cannot conclude are
deferred in Valkey (`{payment-handoff-review}:*`: 30 minutes after a lookup error or page
cap, 24 hours after a provider transaction is found) and the scan resumes from a cursor, so
they never block newer orphans. Asynchronous wallets are never released or failed this way.

The widget maps its selection codes through an explicit table (`WIDGET_METHOD_CATEGORY_BY_CODE`
in `components/booking/toss-payment-widget.tsx`); any other code is refused before prepare and
handoff. Card issuer shortcut codes (`SHINHAN`, `KOOKMIN`, `BC`, ...) stay out on purpose: most
are also bank codes, and a transfer guessed as `CARD` would be charged and then compensated as
`checkout_method_mismatch`, so the `DEFAULT` variant keeps issuer and bank shortcuts off. When
the widget cannot load (no client key, SDK script or render failure) it reports its message to
checkout, which shows it as the disabled pay button label instead of asking for payment terms
the buyer cannot see. Server rejections carry Korean text: checkout shows locale copy for the
sales cutoff and every queue admission 403, and outside `ko` it replaces any other server,
provider SDK or network message with the generic payment-request failure (messages the widget
raises itself are already localized).

Widget initialization and rendering stop after an awaited SDK or teardown operation if
their React effect has been superseded. An old amount request must not clear the new
payment iframe. Each rendered handle is owned as soon as the SDK returns it, so cleanup
can destroy a partially initialized widget; late handles are destroyed without updating
the active checkout's selected method or readiness.

### 6.4 Payment Confirm

`ReservationService.confirmAndCreateReservation` and payment services coordinate:

- payment confirm lock by order ID (contention or loss is a retryable 503, never a compensation cancel),
- a confirm-attempt marker recorded under that lock (Valkey, 30 minutes), which keeps Provider Handoff release closed after the request ends,
- amount, payment identity and frozen checkout method checks,
- lock extension before provider confirmation,
- a provider confirm marker (Valkey `{payment-provider-confirm}:<orderId>`, 24 hours) written right before every Toss confirm call; an order without it was never sent to Toss confirm, so the rejections below skip the provider lookup,
- pre-approval rejections (expired hold, ticket limit, lost seat hold) on an order with the marker and without a payment row first look up the same paymentKey; an approval left by an earlier attempt is claimed with a `DONE`/`cancel_pending` payment row (so neither a commit nor a late DONE webhook can issue it), compensated and recorded before the rejection, and a failed lookup is a 503,
- showtime sales cutoff (`now >= showtimes.date_time`) right before provider confirmation; an already approved payment is not rejected by it, and a failed provider lookup is a 503 rather than a 403,
- the confirm route must match the frozen Checkout Payment Method in both directions: a PayPal or USD overseas card request needs that checkout method, and a PayPal or overseas card checkout is never confirmed on the domestic route (400 before Toss),
- provider approval validation (paymentKey/orderId, `DONE`, currency, amount in KRW or USD cents, and the method) with immediate compensation cancel on mismatch. The approved `method` (with `easyPay.provider` for 간편결제 and the `easyPay` wallet code for 해외간편결제, Korean or English labels) must be allowed for the route, equal the frozen Checkout Payment Method category (and its provider for `SIMPLE_PAY` and `FOREIGN_EASY_PAY`: Toss `ALIPAY`/`알리페이` and the other 중국 및 동남아 wallets Toss settles through the same Alipay+ checkout read as `ALIPAY_PLUS`, `PAYPAL`/`페이팔` as `PAYPAL`, `TRUEMONEY` as `TRUEMONEY`), and be in the enforced performance policy; virtual account, mobile phone, gift certificates, unsupported easy pay providers (PAYCO and others) and a foreign wallet with a missing or unknown code never pass. This applies to a new approval, one recovered by lookup after a failed confirm, and one looked up at the sales cutoff; a mismatch answers 400 `PAYMENT_APPROVAL_MISMATCH` after the compensation below,
- bounded Toss timeouts; an unknown outcome is resolved by a provider lookup of the same paymentKey, otherwise answered with 503 without cancelling (the 503 links the Toss error as its `cause`). A definite 4xx rejection (card declined, stopped card, daily limit, expired payment session) is a 400 with the provider message and `code`, which the client does not retry; merchant key or integration errors (`UNAUTHORIZED_KEY`, `FORBIDDEN_REQUEST`, `INVALID_API_KEY` and similar) stay a 502 with a `toss.code` Sentry event. A lookup that shows the payment already `CANCELED` with no local row records it like a completed compensation (payment `CANCELED/compensation_cancelled`, reservation `FAILED`, `CONFIRM_APPROVAL_COMPENSATED`) before the 409,
- conditional sold transition in PostgreSQL, retried on transient DB failures after re-reading the committed state; a dropped connection whose commit cannot be read back is a 503, not a cancel,
- compensation cancellation if provider confirmation succeeds but the approval mismatches, the seat hold is lost after the approval, or finalization definitively fails: like the pre-approval gates, the approval is first claimed with a `DONE`/`cancel_pending` row carrying `confirmCompensationClaim` (a late DONE webhook or pending return then answers `DONE_CANCEL_PENDING`), and a completed cancel is recorded (`CANCELED/compensation_cancelled`, reservation `FAILED`, `CONFIRM_APPROVAL_COMPENSATED`); a cancel still `IN_PROGRESS` or failed hands the order to the reconcile job, and a claim the database cannot write falls back to a provider-only cancel plus the reconcile job. An approval when the order was already committed with another payment is cancelled at the provider only,
- best-effort QR ticket issuance after the commit (failures self-heal on the next read),
- a client-independent `payment-confirm-reconcile` pg-boss job for every approval that may be left unrecorded (unknown-outcome 503, failed or pending compensation cancel, failed duplicate cancel, unexpected post-approval error). It runs under the same order lease as confirm and the webhooks, never issues tickets, waits while a client confirm could still finalize the order, and then records the order, or claims, cancels and records the approval, retrying with backoff for about eight hours.

The confirm contract and its operational alerts are detailed in the [show relaunch runbook](runbooks/show-relaunch-reliability.md#결제-승인-확인-계약-2026-09-30-오픈-감사-반영).

`POST /api/v1/payments/confirm?locale=` returns the Reservation detail in the buyer's
display locale, like reservation lookup.

The buyer confirm path runs QR issuance once, in that awaited detail read; standalone
finalizers still issue immediately after commit. The detail's owner-filtered SELECT
joins its payment/email context and aggregates seats, Ticket Items, benefits and tier
colors in one snapshot. JSON rows use the schema column decoders so timestamps remain
Dates. The fixed query uses bound owner/order placeholders and a named prepared statement;
only SQL compilation is cached, never buyer data. Receipt/QR failures keep the existing
post-commit recovery behavior. See [the cloud confirmation and queue measurements](research/girl-rules-600-capacity-2026-10-27.md)
for the tested concurrency, resource requirements and remaining capacity limits.

Only the returning browser holds the paymentKey, so the complete page repeats the confirm
POST on transient failures (lost request/response, 408/425/429/5xx without a decided
outcome, and a busy confirm lease) up to three times with 1s/2s/4s backoff, then offers a
manual resend. Definite rejections go straight to order lookup. Once the order is confirmed,
whether by the confirm response or by order lookup after a failed confirm, the page replaces
the one-time provider return parameters with `pending=true&orderId=...`, so a reload reads the
order instead of confirming again.

Toss webhook processing records provider events, handles replay/idempotency, and verifies provider state before applying final mutations. Successful and duplicate deliveries return HTTP 200; validation and processing failures retain non-200 responses. An authentic out-of-order event whose status the provider has already moved past is acknowledged with `IGNORED_STALE_PROVIDER_STATE`; identity disagreements (paymentKey, orderId, amount, unknown cancel request) stay 400. Cancel events are matched by `cancelRequestId` through local primary keys and the full id stored on seat-level commands, refund attempts and compensation records.

For a KRW virtual account, Grabit holds the seats for at least five minutes after observing the deposit. A dedicated one-minute Cloud Scheduler check and the existing background recovery sweep query Toss before issuing tickets. A bank reversal cancels the pending verification, and a new deposit starts a new five-minute window. [Virtual account operations](runbooks/toss-virtual-account.md)

Async DONE (webhook or pending return) is issued only when the provider-verified charge matches the reservation in amount and currency: a stored USD quote requires a USD/`MUSD` charge, otherwise KRW; PayPal DONE events are checked the same way but stay acknowledgements of the synchronous confirm. The DONE must also pass the same payment method policy as confirm, decided on the method and easy pay provider of the provider lookup (`providerVerified`), never on callback or client values; Korean labels are stored as their category (`가상계좌` as `VIRTUAL_ACCOUNT`, `휴대폰` as `MOBILE_PHONE`). The stored provider and method (and with them the refund and compensation cancel key scope) follow the lookup as well: when it reports a method, only a verified foreign easy pay keeps a wallet (`provider`/`easyPay`, the callback's only when the lookup names no recognized wallet), so a callback naming Alipay never stores a domestic card as `ALIPAY_PLUS`/`FOREIGN_EASY_PAY`; the callback wallet is used only when the lookup reports no method. A DONE that fails it is refunded in full as `payment_method_not_allowed` (`ASYNC_DONE_PAYMENT_METHOD_NOT_ALLOWED_CANCELLED`); a deposited virtual account is never cancelled automatically (its full refund needs the buyer's refund account) and is recorded at once as an `attention` compensation with `ASYNC_DONE_COMPENSATION_ATTENTION` and an error log. The pending return (`POST /payments/async-return`) only serves orders whose Checkout Payment Method is an asynchronously approved foreign wallet (Alipay+, TrueMoney); any other order gets 409 without a provider call, and the wallet comes from the provider lookup or the frozen checkout method, never from the client's `provider`. For a `PENDING_PAYMENT` order the buyer's checkout locks are extended through the commit, or a reservation-scoped recovery lock is taken when they expired; a late `FAILED` order only takes seats nobody holds under that recovery lock, because the same buyer's live lock then belongs to a newer checkout. A seat held by another checkout is never taken. A DONE that cannot be issued (seat conflict, ticket limit, amount or currency mismatch, unsupported provider such as TrueMoney, a second paymentKey for an order whose payment is already accepted, cancelled or compensated) is cancelled in full and tracked in `payments.provider_metadata`. The order's own payment row stays `DONE/cancel_pending` until the cancel completes; a second paymentKey has no row of its own, so the existing payment row keeps its status and the cancel is recorded in its `duplicatePaymentCompensations[]`; the webhook stale filter forwards such a different-paymentKey DONE instead of ignoring it. `payments.amount` stays the integer KRW ledger, so an unquoted non-KRW charge is stored as the reservation total and the provider amount stays in the compensation record. Each unfinished compensation row has one owner, in both directions: a `DONE/cancel_pending` row payment confirm claimed (`confirmCompensationClaim: true` and no `asyncDoneCompensation` record) belongs to its `payment-confirm-reconcile` job; every other row (its own record, or a legacy row without either marker) belongs to the async DONE recovery. The reconcile job resolves a row it does not own as `async_compensation_owned` without a provider lookup, cancel or diagnostic; the recovery never adopts or synthesizes a record for a confirm claim (only duplicate-charge records on it are advanced) and ignores a provider `ABORTED` for its cancel; and a completed-cancel record only converges a row its writer still owns, so it never overwrites the other owner's diagnostic. A `CANCELED` webhook that completes an unissued compensation records its owner's code (`CONFIRM_APPROVAL_COMPENSATED` or the `ASYNC_DONE_*` code of its kind). `AsyncDoneCompensationRecoveryWorker` re-checks the compensations it owns, re-cancels provider `ABORTED` or lost requests with bounded retries, converges completed ones to `CANCELED/compensation_cancelled`, and marks `attention` with a payment failure diagnostic and an error log when retries are exhausted, the provider query has kept failing for an hour, or the provider has kept a cancel `IN_PROGRESS` for 24 hours after the first request. It reads candidates in creation order page by page and skips rows that are provably not due yet, so not-yet-due compensations never hide a due one. The pending-return endpoint skips the provider query for an order whose same payment is already settled and has its own per-account rate limit. The admin booking list counts every failed reservation carrying one of these compensation diagnostics (`ASYNC_DONE_*_CANCELLED`, and `CONFIRM_APPROVAL_COMPENSATED` from payment confirm and its reconcile job) in the `compensated_cancel` payment failure bucket, not as a buyer cancellation.

### 6.5 Refund And Cancelled Seat Reopen

`RefundModule` owns refund preview/request/admin refund. Buyer refund requests are blocked after the Cancellation Window (`cancel_deadline`) and after showtime start. Default admin refund follows the same window; after it only the Administrative Full Refund Override can refund (show cancellation, company fault, mistaken entry together with Entered Ticket Override). Refund state can be terminal or provider-processing. pg-boss schedules:

- refund cancel retry,
- delayed cancelled-seat release.

Admin refund writes audit evidence and can hold seats before manual reopening.

Refund failure handling (2026-10):

- Before revoking any right, the request compares the provider balance with the local ledger and refuses with 409 on a known mismatch. The admin preview runs the same check and returns `blockedReason`. A new admin refund fails closed when the provider payment cannot be queried: the preview returns `providerCheckUnavailable` and is not requestable, and the request answers 503 before inserting the refund or revoking any right. A buyer request still proceeds (the frozen-command preflight after revocation re-checks and keeps the refund retryable), and a 0 KRW local-only cancellation makes no provider call.
- Full-booking cancellation fixes the fee and provider amount when the customer confirms. Toss reports `isPartialCancelable=false` on overseas cards regardless of card-specific eligibility. On the overseas-card merchant, both the request handler and the retry worker submit the verified USD amount using the stored idempotency key, including during acquisition. For other partial refunds with a false or missing flag, the worker checks eligibility against the frozen quote. The timeline stays `requested` before the first POST and records `AWAITING_POLICY_REFUND` while waiting. Reconciliation can continue after the buyer deadline. Unresolved cases follow the support escalation and the 15-day retry limit.
- Only definite provider rejections (`NOT_CANCELABLE_*`, `INVALID_REQUEST`, `REFUND_REJECTED`, `EXCEED_MAX_REFUND_DUE` …) are final, and rights are restored only when the provider balance proves no money moved. Toss 5xx codes, `FORBIDDEN_CONSECUTIVE_REQUEST`, unknown codes and non-JSON gateway pages are ambiguous: the refund stays `sent_to_pg` and the same frozen command is retried with backoff 1m→2m→5m→10m→30m→1h→2h→4h→8h→12h→daily until the 15-day provider idempotency window closes. After three unresolved attempts the refund shows the customer-service CTA and `manualReviewRequired`; polling a matching asynchronous provider cancel that is still `IN_PROGRESS` is the normal path and never raises them (the buyer timeline still shows the CTA after 3 days).
- A frozen command is not resent after the window, nor when the provider balance is lower than the frozen ledger (unknown cancellation); those refunds become `failed` for manual review with rights still revoked. The result code tells them apart: `REFUND_RETRY_WINDOW_EXPIRED` means only the window closed (the balance still matches the frozen ledger), `BALANCE_RECONCILIATION_REQUIRED` means the balance differs or a legacy refund has no frozen ledger. A provider balance higher than the frozen ledger, or a provider-aborted async cancel with an unchanged balance, restores the rights.
- Retry jobs are claimed per attempt (`refundCancelRetryClaim`), so duplicated jobs never fork into parallel chains. Every background-processing process (and each bounded worker run) sweeps non-terminal refunds whose `refundCancelRetry.nextAttemptAt` is more than 10 minutes overdue, or that never recorded a schedule for 20 minutes, and runs the attempt inline without depending on pg-boss. Each swept row is first pushed back 30 minutes with a conditional update, so a concurrent sweep skips it and a row the attempt cannot move does not starve the others. On shutdown the sweeps stop taking rows and the bounded worker waits (bounded) for the row in flight before closing the database. A bounded worker run (Cloud Run Job, 120 s task timeout) runs the pending-payment expiration sweep, including the abandoned payment handoff review, during its 30 s processing window, then closes the application before pg-boss stops so drained recovery rows can still schedule their retries, and finally stops pg-boss and closes Valkey and PostgreSQL. The run sets a deadline 15 s before the Job timeout (`common/run-deadline.ts`): the handoff review ends 20 s before it, and the refund, held-seat and async DONE compensation drains stop waiting at it, leaving unfinished rows to their leases and the next run.
- Admin recovery of a `failed` refund whose rights are still revoked: the admin preview offers it with `adminRecoveryAvailable`, `adminRecoveryReason` (the recorded failure) and the stored quote; `canRequestRefund` stays false because no new refund starts. The refund form shows "이전 환불 재조정" and enables **환불 확인**, which posts the request without fee overrides but with the stored quote it shows as the expected amounts (`expectedRefundableAmount`, and `expectedProviderRefundAmountMinor` when the preview has a provider amount). Reconciliation ignores them; they matter only when another tab or operator restored the rights in between, so this request becomes a new refund quoted now: a re-quote that differs from the amounts on screen returns 409 before any right is revoked or the PG is called. A refund still in progress at the PG (`requested`/`sent_to_pg`/`processing_at_pg`) is blocked in the preview, and a failed refund whose stored quote, ledger snapshot, command or `cancellation_pending` items are missing gets a manual-reconciliation `blockedReason` instead. The request reconciles with the provider first (503 if the provider cannot be queried): a matching completed cancel is finalized, an untouched balance inside the idempotency window resumes the same frozen command (the stored quote the preview shows), and an unknown provider cancellation is refused for manual reconciliation. Past the window, or after the provider aborted the command, the rights are restored and the request stops with 409: the new attempt needs a fresh quote, so the operator re-checks the refreshed preview and requests again. The inline admin attempt counts as the next attempt and defers the sweep for the attempt lease, so it never runs concurrently with a sweep or a stray job.
- A quote with nothing refundable (a 0 KRW tier after the booking day) is cancelled locally without a provider call; the captured payment keeps its status and the refund completes with `NO_PROVIDER_REFUND`.
- The cancellation transaction writes the preallocated release job id onto held seats before the job is sent; if the send fails the seats are marked `JOB_ENQUEUE_FAILED`. Background-processing processes sweep `held_cancelled` seats whose hold expired more than 15 minutes ago and release them with the release worker's guards (no active/pending Ticket Item on the seat, never within 5 minutes of showtime). This covers whole-reservation and single Ticket Item cancellations. A partial index on `seat_inventories.reopen_hold_until` (non-null only for held seats) keeps the sweep off the full table.
- A provider-cancelled reservation finalizes even when a Ticket Item never received a QR credential; it aborts only if a credential of a cancelled item would stay valid. A quote-less provider cancellation (for example a PG console cancel) cancels only still-valid Ticket Items and leaves earlier seat cancellations, their fees and their seats untouched. The provider amount of that cancellation (cancelled total minus the refunds already recorded) is compared with the remaining items' price + service fee: a single remaining item records the provider amount as its refund, several items keep price + service fee and the difference is stored on the payment as `quotelessCancellationReconciliation` (`UNATTRIBUTED`), and non-KRW or incomplete provider amounts are marked `UNVERIFIED` for finance reconciliation.

When a definitive provider rejection restores rights, Benefit Entitlements revoked as
`cancellation_pending` are re-validated under the showtime benefit lock: a limited right
returns only while its run is still the latest completed live run, an included right only
while the current configuration still includes it for the tier, and included rights added
meanwhile are created (`apps/api/src/database/benefit-entitlement-restoration.ts`).

Admin refund contract (`POST /api/v1/admin/bookings/:id/refund`):

- The admin refund preview runs the same provider amount and PG balance check as the buyer preview. It returns `providerRefund` (including USD minor units) and `blockedReason`. A PG query failure blocks the admin preview (fail closed): it returns `providerCheckUnavailable: true` with `blockedReason` "결제사 결제 상태를 확인하지 못했습니다. 잠시 후 미리보기를 다시 조회해주세요.", and the request answers 503 with the same message before any right is revoked. The refund form shows an amber warning with **다시 조회** (refetches the preview, disabled while it runs) and keeps **환불 확인** disabled; a preview request that failed without a server answer or with 5xx is shown the same way, while a 4xx answer (for example an entered ticket without Entered Ticket Override) is shown as a blocker with its server message. A quote that cannot become a PG cancel command is blocked up front because the request path would reject it too. A blocked preview, or one for a refund still in progress, is not requestable; a failed refund with revoked rights is offered for recovery instead (see above).
- The request carries the amounts the operator confirmed (`expectedRefundableAmount`, `expectedProviderRefundAmountMinor`); a recovery request carries the stored quote it showed, which reconciliation ignores but which guards a recovery that became a new refund because the rights were restored meanwhile. If the server quote changed, for example after a KST fee-tier boundary, the request returns 409 before any PG call. An admin recovery that had to restore rights (see above) also stops with 409, and a provider that cannot be queried returns 503 (nothing changed). The UI keeps the modal open, shows the server message of a 4xx or 503 and reloads the preview. An error without an HTTP status (network failure) or any other 5xx (an unhandled 500, a 502/504/524 from the proxy, which may have come after the PG call) is shown as "환불 요청 결과를 확인하지 못했습니다. 예매 상세에서 환불 상태를 확인한 뒤 다시 시도해주세요." with the modal kept open, because the request may have reached the PG.
- The response is `AdminRefundResult.outcome`. `completed` means the PG cancel finished. `processing` means the PG has not confirmed yet (sent/processing, automatic retry). `rights_restored` means the PG rejected the cancel and tickets/payment stay valid. `failed` means manual follow-up is needed. Only `completed` is shown as a finished refund. The admin audit status is `failed` for `rights_restored`/`failed` and `success` otherwise, with `after.refund.outcome` and `currentState`.

Admin booking list (`GET /api/v1/admin/bookings`): list and aggregate reads run in a read-only transaction with `SET LOCAL statement_timeout = 5000`. A timed-out statement returns 503 with a message to narrow the scope by event, showtime or reservation/payment status (the dashboard has no date filter), and logs a warning with the elapsed time, the page, the hashed aggregate cache key and the non-personal filter dimensions as `key=value` (`performanceId`, `showtimeId`, `reservationStatus`, `funnelStatus`, `paymentStatus`, `paymentMethod`, `audienceRegion`, `seatTier`, `floorKey`, `all` when unset, plus `hasDateFrom`/`hasDateTo`/`hasSearch`/`hasSeatQuery`), so the warnings show which performance, showtime and filter ranges repeatedly exceed 5 seconds. The raw search and seat query text and the dates are never logged. The dashboard keeps its header and filters on that error and shows the message with **다시 조회** in the results area; the list query does not retry a 503. Filter-wide `stats`/`tierStats` (and `total`) are cached in Valkey for 30 seconds under a hashed key of all filters except the page, so paging and repeated clicks reuse one aggregation; the result count says so next to it. Rows on the page are always read live.

## 7. QR And Field Operations

### 7.1 QR Ticket Model

When enabled, issuance of all seat QR credentials starts Toss escrow delivery registration for domestic digital ticket orders. The API and pg-boss worker share a per-payment claim and reconcile existing provider deliveries before retrying. See the [Toss escrow operations runbook](runbooks/toss-virtual-account.md#qr-티켓-에스크로-전달-등록).

`TicketModule` owns QR issue/read/verify.

- QR credentials are seat-level: each Ticket Item has at most one active `tickets` row (`tickets.ticket_item_id`, unique partial index `idx_tickets_ticket_item_active`), per ADR 0001/0003. A reservation with several seats therefore has several independent QR credentials.
- Legacy reservation-level rows (`ticket_item_id IS NULL`, guarded by `idx_tickets_legacy_*`) are compatibility-only. Issue, read and venue-entry paths join through `ticket_items` and reject them; do not reissue, scan or repair QR at reservation level.
- `tickets` stores QR JTI, signing version, status, issue/email timestamps, use/revoke/expiry state.
- Reservation detail read path can self-heal missing QR for confirmed completed payments. Reads that find every credential stay lock-free; a missing credential is issued only inside a transaction that share-locks the reservation row and re-reads Ticket Item status, so it serializes with cancellation prepare, full refund, rights restoration and field consume (all lock the reservation first). A `cancellation_pending` Ticket Item never receives a new active credential, and concurrent issuers converge through `idx_tickets_ticket_item_active` (`ON CONFLICT DO NOTHING`).
- The lock-free QR read joins active credentials into its issue context. The locked path takes a fresh SELECT snapshot after acquiring the reservation lock, returns newly inserted credentials with `RETURNING`, and re-reads only insert conflicts after the competing issuer commits. Pooled reads reuse compiled, parameterized SQL; locked reads execute on their own transaction connection. With reminders disabled, first issuance uses six SQL statements including BEGIN/COMMIT and a later read uses one, independent of the number of seats.
- New reservations have one automatic booking confirmation email due at ticket issuance. Existing scheduled times are preserved. The email links to the authenticated reservation detail and contains booking information only. An immediate post-commit attempt and the durable worker share the same delivery lease. The `qr-ticket-email-resend` queue uses pg-boss' standard policy; `singletonKey` is not a deduplication guarantee. Scheduling still records `tickets.email_job_id` with compare-and-set and skips superseded jobs. Delivery ownership is a separate row in `qr_reminder_deliveries`, with an atomic five-minute lease and a random fencing token. Only provider acceptance followed by a successful DB transaction sets `sent_at`/`tickets.email_sent_at`. A crash before sending leaves the delivery unsent; a crash after provider acceptance replays the identical email with the same Resend idempotency key and then records the receipt. The finalizer and failure release only affect the current lease owner.
- `QrReminderRecoveryWorker` runs at startup and every five minutes in background-processing instances, including the bounded Cloud Run worker, independently of pg-boss availability. It finds up to 20 due, unsent reservations with active seats, verified recipients and a future showtime, respecting lease expiry and retry backoff (one to 30 minutes). It covers lost enqueue operations, exhausted jobs and killed processes. It stops selecting work during shutdown and drains within the process deadline. Recipient verification and active seats are re-read after claiming; expired/sent/superseded claims never authorize a second worker to overwrite completion.
- Resend receives a stable key scoped to the reservation. The ledger freezes a SHA-256 of the exact payload immediately before the first provider request; no email address, message body or QR token is stored. Identical requests are deduplicated for the provider's 24-hour window. If the verified recipient, active seat set, sender or content changes during an unresolved attempt, the worker records `payload_changed` attention without issuing another email. A request that is ineligible or cannot build its QR payload never starts the provider retry clock. Requests have a ten-second timeout. Automatic attempts stop 23 hours after the first prepared provider attempt, retain unsent status, and emit `QR_REMINDER_REQUIRES_ATTENTION` to logs/Sentry for provider reconciliation instead of risking a duplicate outside the provider window. The [recovery runbook](runbooks/qr-reminder-recovery.md) covers these exceptions and rollout/rollback. Existing/manual `email_sent_at` values suppress the automatic send through `suppressed_at`, without inventing a new provider receipt. Existing `email_sent_at` values are preserved: before migration 0051 they meant claimed-or-sent and cannot be retrospectively treated as provider receipts. New timestamps mean provider acceptance, never confirmed inbox delivery; `inboxReceipt` remains `unverified`.
- Ticket emails (manual `POST /tickets/reservations/:id/email` and the reminder) list every active seat with its Seat Identity and seat-level token, in seat order, plus the reservation detail link.
- QR signing uses `QR_TICKET_SECRET`/`QR_TICKET_SECRET_VERSION` and verification keeps earlier versions in `QR_TICKET_SECRET_KEYRING_JSON`. A credential whose version is missing from the keyring never answers 401, so the web client does not refresh the session. Reservation detail still answers 200 but shows no seat QR for that reservation (one missing version fails the whole self-heal read, so a reservation with mixed versions loses every seat's QR): its self-heal read logs the warn `QR self-heal issuance failed during reservation read` next to the CRITICAL keyring log and retries on the next read. `GET /tickets/reservations/:id` answers HTTP 500. Booking confirmation emails only link to the reservation and do not sign QR credentials. Field scans of such tokens stay `tampered`. At startup the API compares the keyring with the versions of `active`/`used` credentials and reports missing versions as critical, and reports a keyring JSON entry for the current version that differs from `QR_TICKET_SECRET` (a mismatched secret/version pair; `QR_TICKET_SECRET` wins on that instance). Keyring lookups match own entries only, so a token-supplied version such as `constructor` is rejected as `tampered`. Rotation follows the [QR secret rotation runbook](runbooks/qr-ticket-secret-rotation.md).
- Customer QR display is read-safe after field entry.

Credential validity and venue entry state are separate:

- credential status answers whether the QR credential is valid,
- `entryStatus` and `enteredAt` answer whether entry was processed.

The API `entryStatus`/`enteredAt` fields on a QR ticket are derived values (from the credential row's `used_at`, written in the same transaction as the consume). The admission source of truth is the Ticket Item: `ticket_items.admission_state` and `ticket_items.entered_at`. Manual recovery and CS investigation read admission per Ticket Item.

### 7.2 Field Check-In

`FieldOperationsModule` provides:

- showtimes: scanner showtime choices from the start of the current KST day (or 12 hours ago, whichever is earlier), nearest first,
- verify: parse token or QR URL, load ticket context, return processable outcome; a non-processable or unverifiable result is recorded in `ticket_scan_events` once per scanner attempt (`deviceAttemptId`), skipping the re-check of an attempt consume already recorded (one QR read is one attempt, see the web client rules below); a scanned Ticket Item in `cancellation_pending` keeps the `refunded_cancelled` outcome but returns `ticket.cancellationPending=true`, a `resultLabel` headline (`취소 처리 중 · 입장 불가`) that the scanner shows instead of the refunded label, and a distinct rejection reason (cancellation not yet confirmed, refuse entry and escalate) that is also stored on the scan event; consume and its receipt replay return the same fields,
- consume: manually process only the scanned Ticket Item after staff confirms, preserving companion seats and the buyer's QR access (ADR 0011). Every consume of one attempt, valid or unverifiable, runs under the same transaction-scoped advisory lock on the attempt id, so concurrent requests of one attempt leave one receipt instead of a unique-index 500,
- benefit redeem: the transaction sets `lock_timeout 3s` and `statement_timeout 10s` before its locks. A first redemption takes the showtime row `FOR NO KEY UPDATE`, which waits behind payment confirmation's `FOR SHARE`; a lock timeout answers 409 (no record, retry the same request) and a statement timeout 503,
- offline sync: requires `field.scan.sync` and `field.scan.consume`; server-reverify pending attempts and return pending/synced/rejected state; transient failures remain pending,
- monitor: KPI summary and scan logs. Admission counts come from valid Ticket Items; duplicate/rejection counts, alerts and logs come from `ticket_scan_events` attributed to the gate showtime (`requested_showtime_id`). The log outcome filter uses the KPI groups: `duplicate` matches `duplicate` and `already_used`, `entered` matches `success` and `offline_synced`; other outcomes match their own result. Unverifiable QR scans have no ticket identity. Device-local pending attempts are not observable by the server.

Scanner-only access is represented through admin capability bundles, not a separate auth stack.

Customer-phone benefit confirmation uses the separate authenticated `POST /tickets/benefits/redeem` route. It verifies Reservation Owner access before receipt replay and again after acquiring the shared redemption locks; the scanner route still requires its existing admin capability. Both paths consume one entitlement atomically and share cancellation, credential validity and attempt-id guards. `ticket_benefit_redemption_records.redemption_channel` distinguishes `buyer_device` (the authenticated owner account, not an authenticated staff identity) from `scanner_qr`. The buyer UI requires a separate confirmation with all four supported language warnings, distinguishes an existing redemption from a new success, and refreshes reservation detail on return to the screen after five seconds of staleness. See the [field handoff runbook](runbooks/benefit-physical-handoff.md).

The `/field/check-in` web client keeps these device-side rules ([runbook](runbooks/seat-level-field-operations.md)):

- the scanner's showtime choice is stored per account in localStorage. It is restored in camera-opened tabs only when it is at most 12 hours old, still listed with the same start time, and today in KST, starting within the next 12 hours or started at most 6 hours ago (last night's show is not restored the next morning). A restore, or a listed `?showtimeId=` in the link, saves the choice again with a new selection time.
- the page owns the scan attempt: one QR read gets one `deviceAttemptId`, used by verify (also part of its query key), consume and the offline queue record. A new read of any QR, even the same one, another showtime or another account issues a new id; queue changes do not remount the scan screen. Benefit redemption ids are kept per scan attempt and benefit, so a retry repeats the same request. After sync the scan screen shows its own queue record's server result.
- the raw `?ticket=`/`?token=` value moves into memory, is removed from the URL with `history.replaceState`, never goes into the `/auth` returnTo, and is masked by the browser Sentry `beforeSend`/`beforeSendTransaction`/`beforeSendSpan`/`beforeBreadcrumb` hooks.
- an offline pending scan is stored only for a ticket verified before the connection dropped. A QR first scanned while offline shows an offline notice and is not queued. The IndexedDB queue allows one unsynced record per QR token, and that check and the write run in one readwrite transaction.
- while another unsynced record of the same QR is queued the scan shows the duplicate guard. When that record leaves the queue (synced in this or another tab), the scan re-runs verify with its own attempt id before it can offer entry again, so the server's `already_used` replaces the cached `processable`.
- each scan attempt scrolls its first settled view (result, offline notice or error) into view once. Scan notices render as cards inside the page's single `main`; synced/rejected receipts are folded and held rows show the seat label recorded with the entry (optional, absent on older records). The site-wide offline banner is not rendered under `/field`, because its reload would drop results verified before the connection dropped.
- an account without `field.scan.verify` gets an access-denied screen with home and "login with another account" (logout API, query cache clear, auth store clear, then `/auth` with the check-in returnTo); it never calls `/auth/refresh` itself.
- unsynced records of every account and showtime on the device stay visible. A scanner with both `field.scan.sync` and `field.scan.consume` (the server's offline sync requirement) syncs all of its own records automatically when online; this widens ADR 0011's scanner/showtime-scoped sync to every showtime of the account. Tabs share one Web Locks sync lock without waiting for it: an automatic sync skips quietly while another tab holds it, and a manual sync reports that another tab is syncing. Synced/rejected receipts, which no longer hold the token, are pruned after 7 days.

### 7.3 Settlement

Admin settlement uses `FinanceLedgerService` through `GET /admin/settlement/ledger` and `POST /admin/settlement/ledger/export`:

- event/showtime lifetime totals through the cutoff, or KST period activity by approval and refund completion, with opening and closing balances. The older approval/cancellation cohort queries are still available.
- one payment row binds the order-price KRW figures to the original charge currency. Completed refunds reduce the balance. Active ticket price, add-ons and booking fees are components of the retained booking subtotal. The pre-processor-fee projection subtracts pending refunds from the closing balance once, in order KRW and separately in each original charge currency.
- provider amounts use integer won or cents internally. The screen and Korean exports show won or dollars.
- optional current PG settlement reads by sold date or payout date, including cancelled payments and signed cancellation rows;
- the report and CSV use the same scoped rows. A preview version on the export request detects changed source records. Legacy cohort exports retain their original column names and units.

Unknown amounts are nullable. Missing/failed PG evidence cannot become a successful zero result or a bank-deposit/closing confirmation. Legacy summary/reconciliation/export endpoints return authenticated HTTP 410 with migration guidance; their ambiguous monetary implementation is removed. Browser URLs are retained. See [ADR 0012](adr/0012-finance-evidence-ledger.md) and the [finance runbook](runbooks/finance-ledger-reconciliation.md). External bank evidence and finance-system integration remain separate.

## 8. Infrastructure And Deployment

### 8.1 Cloud Run Services

Production deploy uses two Cloud Run services and one bounded Cloud Run Job:

| Service | Image | Port | Notes |
| --- | --- | --- | --- |
| `grabit-api` | `apps/api/Dockerfile` | `8080` | NestJS built output, Cloud SQL attached, Redis/Valkey required in production |
| `grabit-web` | `apps/web/Dockerfile` | `3000` | Next.js standalone output |
| `grabit-background-worker` | `apps/api/Dockerfile` | N/A | runs `dist/worker-main.js` for a bounded pg-boss/expiration processing window |

Both images use the monorepo root as their build context. Each installs its app and its workspace dependencies from the frozen lockfile and package manifests before copying source. The shared package builds before the app. Web public build arguments take effect at the Web build step. The API runtime image also copies the cutover gate ledger. When adding a workspace dependency, include its manifest and build inputs in the consuming Dockerfile.

During the no-sale posture, Web and API use minimum instances `0` and request-based CPU. The [2026-11-02 production capacity profile](research/booking-production-cutover-2026-11-02.md) uses Cloud SQL 4 vCPU/15 GiB, at most eight API instances at 2 vCPU/512 MiB, API application pool eight, worker application pool two, and an initial 150 active admissions per performance. The NAMTANFILM sale uses 200 active admissions, a four-connection application pool per API instance, and up to twelve four-vCPU/2 GiB API instances. Web is capped at twelve 1 vCPU/1 GiB instances after the public-read rehearsal. The API sets `BACKGROUND_PROCESSING_ENABLED=false`: pg-boss remains available for durable job enqueueing, while its scheduler, supervisor, queue workers, and the pending-payment interval do not run inside a CPU-throttled request service. Cloud Scheduler executes the bounded worker every five minutes with background processing explicitly enabled. Prewarm all eight API and twelve Web instances before a planned opening; run `scripts/managed-demo/warm-web-routes.mjs` and verify the serving revision and instance count; the scheduled prewarm remains paused until an event time is known. ADR 0009 and `docs/runbooks/managed-demo-cost-floor.md` govern capacity transitions.

`apps/edge-proxy` maps only `heygrabit.com`, `www.heygrabit.com`, and `api.heygrabit.com` to authenticated Google HTTPS load balancer routes in production. Cloud Run accepts internal and load-balanced traffic; the Google-only analytics host is path-restricted. See the [origin, booking verification and DDoS runbook](runbooks/booking-origin-defense.md). It streams requests/responses, preserves WebSocket upgrades, overwrites forwarded-host metadata, and rejects unknown hosts. Production Worker Routes are a separate, explicitly authenticated cutover and are not deployed by the GCP workflow.

Cloud Run session affinity remains enabled for Socket.IO polling and WebSocket upgrades. For all other API-origin requests, the edge proxy removes only the `GAESA` routing cookie from the upstream request and suppresses only that cookie in the upstream response. Stateless API calls can therefore use any API instance without overwriting the browser's socket affinity. Authentication cookies, authorization headers, request bodies, response status/body and Web-origin affinity remain unchanged.

### 8.2 CI

On pull requests to `main` and on manual dispatch, three jobs start independently on Ubuntu 24.04. Each checks out the candidate and installs the frozen workspace on its own runner.

- `unit` runs lint, typecheck, workspace unit tests, the managed-demo tests and the load, smoke, preflight and cleanup script tests.
- `integration` builds the shared package and runs the API integration suite against its Testcontainers PostgreSQL and Valkey instances.
- `e2e` builds the shared package, migrates and seeds its PostgreSQL 16 service, checks the seed, and enforces the Toss test-key check for same-repository PRs and manual dispatch. It installs Chromium, builds and starts the API, runs the login smoke and executes the Playwright suite.

The required GitHub check is still named `check`. It evaluates all three job results and passes only when each succeeded.

### 8.3 Deploy

`.github/workflows/deploy.yml` runs on push to `main` and manual dispatch:

The migration job and both image builds start together. Each Buildx job reads its own GHA cache scope and exports with `mode=min` to limit synchronous cache writes. A fresh runner can repeat the filtered install if the intermediate layer is absent.

1. validate production origins and repository-variable deploy inputs (exports migration `lock_timeout`/`statement_timeout` as `PGOPTIONS`),
2. install dependencies,
3. authenticate to GCP via Workload Identity Federation,
4. refuse to reopen a live closed `BOOKING_ENABLED` API/Web unless a manual dispatch sets `allow_booking_reopen=true` (an approved reopen is annotated), and record each service's start-of-run gate value and latest revision as job outputs for the deploy jobs,
5. start Cloud SQL Auth Proxy for migration,
6. database preflight: read back the session timeouts, enforce `MIGRATION_FREEZE`, report or enforce the connection budget (with `PGBOSS_POOL_MAX` unset it also counts a value an earlier deploy left on the live API service, read from step 4's describe output, and warns to remove it),
7. run Drizzle migrations,
8. build and push API image,
9. build and push web image,
10. after the migration and API image succeed, validate and patch the bounded background worker Job through the Cloud Run v2 API and wait for its smoke execution to succeed,
11. after the worker smoke and both images succeed, when scale-to-zero is selected, verify the separately provisioned five-minute schedule is enabled; re-read the live API `BOOKING_ENABLED` (a close made during the run is kept, an unreadable value fails the job; in an `allow_booking_reopen=true` run a closed service is reopened only when it was already closed at the start of the run and its revision is unchanged, an unreadable value is reopened with a warning only for a service that was not open at the start, and a service open at the start that is unreadable now fails the job), then deploy API,
12. re-read the live Web `BOOKING_ENABLED` the same way, then deploy web after API deploy (deploy-web also needs migrate-production for its start-of-run snapshot).

API deploy injects runtime values through Cloud Run environment variables and Secret Manager bindings. Documentation must name required settings without printing raw values.

Important non-sensitive production invariants:

- region: `asia-northeast3`
- services: `grabit-api`, `grabit-web`
- API `NODE_ENV=production`
- API/worker `VALKEY_MODE` comes from a repository variable and defaults to `standalone`, matching the bounded deployment profile
- API uses Cloud SQL attachment
- API requires Redis/Valkey runtime wiring
- workflow defaults are minimum `0`, maximum `2` API / `4` Web, producer-only background processing and application pool `2`; repository variables override them. The API receives admission cap `200`, request concurrency `1000` and a Node old-space cap of `256 MiB` while keeping the 512 MiB container limit
- the bounded Job always enables processing; the enabled five-minute Scheduler is required before scaling the API to zero. Connection-budget enforcement defaults to true: `2 × (2 + 1) + (2 + 3) + 5 = 16` usable connections, plus any explicitly budgeted rollout overlap
- worker interval is disabled inside the Job and replaced by one immediate sweep plus a 30-second bounded processing window; the async DONE compensation recovery sweep also runs once at the start of each window (`ASYNC_DONE_COMPENSATION_RECOVERY_INTERVAL_MS`, default 60000, `0` disables it); a sweep failure does not skip the window, and both a sweep failure and a pg-boss that is not processing jobs end the execution with a non-zero exit code; if handles still hold the process 5 seconds after cleanup (for example timers of a pg-boss instance discarded after a failed start), the Job exits with that status instead of running until the task timeout
- web build receives public API/WS/R2/Sentry/Toss public values at image build time
- API, Web and worker `BOOKING_ENABLED` come from one repository variable (unset deploys `true`); a deploy never writes `true` over a live closed API/Web without `allow_booking_reopen=true`, and even an approved reopen run keeps a service closed when it was open at the start of the run or its latest revision changed during the run (both annotated as warnings; an unreadable snapshot reopens with a warning); see the kill switch in `docs/runbooks/managed-demo-cost-floor.md`
- API request timeout is `3600s` for Socket.IO; the startup probe uses `/api/v1/health` (Valkey PING only, so a new revision takes traffic once Valkey answers), and the liveness probe (every 10 s, 6 failures) uses `/api/v1/health/live`, which does no dependency I/O and fails only while a Valkey client (shared or Socket.IO subscriber) is stuck in the ioredis `end` state, so neither a database nor a Valkey outage restarts instances
- prewarm changes the service-level minimum (no new revision; `PREWARM_SCALING_SCOPE=template` is the revision-template fallback), is capped by `API_MAX_INSTANCES`, and confirms completion by reading the service back (`run.services.get`), not the operation; a readback that has not settled within `PREWARM_OPERATION_WAIT_MS` (default 45000) answers `202` with `state: pending`

### 8.4 Runtime Configuration

Local development convention:

- root `.env` is the local environment file.
- `apps/web/next.config.ts` explicitly loads root `.env`.
- `apps/api/app.module.ts` loads `../../.env`.
- local ports are web `3000`, API `8080`.

Production convention:

- no `.env` file in Cloud Run.
- Cloud Run environment variables and Secret Manager bindings provide runtime configuration.
- API validates production frontend origin and Redis/Valkey pub/sub readiness at bootstrap.
- Missing production Redis URL or invalid Valkey mode fails startup.
- pg-boss initialization is retried `PGBOSS_START_MAX_ATTEMPTS` times (default `3`); in production a final failure aborts startup instead of serving with background jobs disabled. Non-production processes keep a degraded producer that never enqueues.
- The worker deployment accepts `WORKER_DB_POOL_MAX` independently of the API `DB_POOL_MAX` (workflow default `2`). Its container still receives the application setting as `DB_POOL_MAX`; this is a deploy input, not a new runtime variable. The connection-budget guard counts the separate value. The 600-seat cloud profile can therefore use API pool `5` and worker pool `2`, with producer/worker pg-boss pools `1`/`3` and reserve `5`: `2 × (5 + 1) + (2 + 3) + 5 = 22`. Revision overlap and additional worker executions remain outside that steady-state budget.
- Each process has two PostgreSQL pools: the application pool (`DB_POOL_MAX`) and the pg-boss pool (`PGBOSS_POOL_MAX`, default `3` with background processing, `1` producer-only). The Deploy workflow's connection-budget preflight counts each process's actual cap: the `PGBOSS_POOL_MAX` repository variable when set. Without the variable, the API service counts the larger of the code default (`1` producer-only with `BACKGROUND_PROCESSING_ENABLED=false`, `3` with processing) and the live API service's `PGBOSS_POOL_MAX`, because the API deploy merges env vars and a variable removed from the repository keeps its last value on the service; the preflight then warns to remove it from the service. The worker Job is recreated on every deploy, so it counts the variable or the code default `3`. Connections are labeled by `DB_APPLICATION_NAME` (`grabit-api` or `grabit-background-worker`, plus a `-pgboss` suffix). The connection budget is in `docs/runbooks/managed-demo-cost-floor.md`.
- The application pool observes connection loss (Cloud SQL failover or maintenance, `pg_terminate_backend`) on idle clients and on checked-out clients, including a client held by a transaction that is awaiting an external call, instead of crashing the process. The affected query or transaction fails and the client is discarded. Optional `DB_STATEMENT_TIMEOUT_MS` and `DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS` session limits are unset by default. The Deploy workflow passes these, `PGBOSS_POOL_MAX` and `PGBOSS_START_MAX_ATTEMPTS` to the API and worker only when the repository variable of the same name is set, so an unset variable keeps each process's code default (`scripts/managed-demo/deploy-guards.mjs runtime-env`).
- The API enables Nest shutdown hooks for `SIGTERM` and `SIGINT` only, and a listener registered before them sets a 1-second run deadline (`API_SHUTDOWN_DRAIN_BUDGET_MS`, `common/run-deadline.ts`) when the signal arrives. Shutdown then runs within Cloud Run's 10 seconds before SIGKILL: the recovery sweep drains (held seats, refund recovery, async DONE compensation) wait at most 1 second, and a row cut off there converges through its lease and the next sweep; pg-boss stops gracefully for up to 7 seconds (`PGBOSS_SHUTDOWN_TIMEOUT_MS`) and fails unfinished jobs back for retry (failWip) while its pool stays open; the HTTP server closes, so requests in flight at SIGTERM can still enqueue refund retries and cancelled-seat releases; only then is pg-boss marked unavailable and its pool closed, so later producers take the "not enqueued" path. The bounded worker keeps its own earlier run deadline.
- After startup, the shared ioredis client and the duplicated Socket.IO subscriber reconnect indefinitely with a bounded backoff (200 ms steps, capped at 1 second) in both standalone and cluster mode, so a Valkey failover or network flap does not leave an instance permanently disconnected. An unexpected `end` state is logged and reconnected about a second later. `/api/v1/health` reports Valkey reachability, but recovery does not depend on a probe restarting the instance; the liveness route `/api/v1/health/live` fails only for a client that stays in `end` (it stopped recovering), and stays up while clients reconnect during a Valkey outage.
- Commands issued while the shared client is disconnected wait in its offline queue and fail every `maxRetriesPerRequest + 1` (4) reconnect attempts instead of waiting for the outage to end and then running late (for example seat locks for requests that already timed out). Standalone ioredis does this itself; in cluster mode, whose offline queue has no per-request limit, the provider's `clusterRetryStrategy` drops the queue at the same cadence. Each standalone connect attempt is bounded by a 3 second connect timeout and each cluster attempt by the 1 second slot refresh timeout, so a queued request fails within about 4 seconds when connections are refused, and within about 16 seconds (standalone, 4 × (3 s + 1 s backoff)) or 8 seconds (cluster) when packets are dropped. The Socket.IO subscriber never drops queued commands. Subscriptions it already had are re-sent by ioredis after a reconnect (`autoResubscribe`, and the cluster subscriber in cluster mode), but a `SUBSCRIBE`/`PSUBSCRIBE` issued while it is disconnected, such as the adapter's own on an instance that starts during an outage, exists only in that queue until it succeeds. `quit()` on a disconnected provider client fails queued commands and stops reconnecting, so the bounded worker can exit during an outage. Commands issued after that `quit()` (for example a drain cut off by the run deadline) fail immediately instead of waiting in the offline queue; an explicit `connect()` that reaches `ready` restores the offline queue.
- `DEEPL_AUTH_KEY` is optional. With a DeepL Free API key, admin translation draft generation calls `api-free.deepl.com` (10-second timeout; a provider failure returns 503 without creating partial drafts). Without it, drafts contain the Korean source behind a `[manual-review:deepl-unavailable]` prefix. The API rejects review and publish while the text still starts with `[manual-review:`, so an operator must enter the translation by hand. Public pages also ignore already published drafts that carry the prefix and show the Korean source instead.
- Optional `EDGE_PROXY_SHARED_SECRET` (API env and edge Worker secret, same value) switches client-IP trust to the edge-secret check described in 10.1. Provision the Worker secret first, then the API. Unset keeps the Cloudflare-peer `cf-connecting-ip` fallback. The API accepts a comma-separated list for rotation; the Worker holds one value. Remove the API binding before any Worker rollback or load-balancer fallback that would not send the secret (managed-demo runbook, Phase 4).
- The IP-based limits (email verification, signup, login, password reset) are per visitor only when the secret is set on both the API and the Worker: on Worker subrequests the fallback's `cf-connecting-ip` is the Worker egress address, so every visitor shares one bucket. A production API (`NODE_ENV` or `GRABIT_ENV` = `production`) without the secret therefore logs `CRITICAL: EDGE_PROXY_SHARED_SECRET is not set in production...` at startup and sends a Sentry `fatal` message; `EDGE_PROXY_SHARED_SECRET_REQUIRED=true` (unset by default, set by hand) makes it refuse to start instead. While running, a resolved client IP inside Cloudflare's own ranges (for example the Worker egress range `2a06:98c0::/29`) logs `Resolved client IP ... is a Cloudflare address` at most once per minute.
- The Deploy workflow reads repository variables for the deploy posture and its safety checks (`BOOKING_ENABLED`, `MIGRATION_LOCK_TIMEOUT`, `MIGRATION_STATEMENT_TIMEOUT`, `MIGRATION_FREEZE`, `API_CONCURRENCY`, the connection-budget inputs `DB_CONNECTION_RESERVE` and `DB_CONNECTION_BUDGET_ENFORCE`, `CUTOVER_GATE_LEDGER_PATH`, `CUTOVER_GATE_LEDGER_MAX_AGE_DAYS`, `PREWARM_SCALING_SCOPE`). It passes `PGBOSS_POOL_MAX`, `PGBOSS_START_MAX_ATTEMPTS`, `DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS` and `PAYMENT_HANDOFF_ABANDON_SWEEP_ENABLED` to the API and worker, and the `SMS_*` limits (section 10.4) to the API, only when the variable of the same name is set. Defaults are in the managed-demo runbook ("Deploy safety settings", "Optional runtime settings").
- Optional `AX_SYNC_SECRET` (16 to 128 characters of letters, digits, `_`, `-`) opens the AX read route `GET/POST /api/v1/internal/ax/data` (section 10.1); unset keeps it closed (401). `AX_SYNC_PERSONAL=on` additionally exports the personal-data columns and stays unset until the legal basis is confirmed. The edge Worker secret `AX_READ_ALLOWED_IPS` (comma-separated addresses) is the second door; unset answers 404. None of the three is wired into the Deploy workflow. See `docs/runbooks/ax-data-read.md`.
- `ASYNC_DONE_COMPENSATION_RECOVERY_INTERVAL_MS`, `PREWARM_OPERATION_WAIT_MS`, `DEEPL_AUTH_KEY`, `EDGE_PROXY_SHARED_SECRET` and `EDGE_PROXY_SHARED_SECRET_REQUIRED` are not wired into the Deploy workflow. Set them on the API service by hand when needed: deploys keep service env vars and secret bindings they do not set, but rebuild the worker Job, so a value set by hand on the Job lasts only until the next deploy.

### 8.5 Object Storage And Uploads

Cloudflare R2 stores poster images, detail images, SVG seat maps, and uploaded public assets. API upload endpoints issue presigned upload data or local-upload fallbacks where configured for local development.

SVG seat maps are product-critical and must be treated as data with validation/safety constraints, not as arbitrary HTML.

- Rendering boundary: every inline render (buyer seat viewer, admin visual tier editor) passes the parsed document through `apps/web/lib/svg/safety.ts` `sanitizeParsedSvg`. It is an allowlist: the root must be an SVG `<svg>`, comments and processing instructions are removed, CDATA becomes text, only allowlisted SVG elements and attributes survive (`data-*`/`aria-*` kept), `title`/`desc` keep text only, and URL-bearing attributes, event handlers, SMIL animation, external `url(...)` references, image functions with string arguments (`image-set()`, `image()`, `cross-fade()`, `element()`, `src()`), CSS escapes and CSS comments in presentation values are dropped. Every `url(` is found and checked on the original value: a case-folded copy can change length (`İ` lowercases to two code units) and would shift the checked argument. `id` and each `class` token must start with a letter or `_` and contain only letters, digits and `_.:-` (at most 128 characters), and `url(#...)` may only name such an id; anything else is removed. This blocks XML→HTML re-serialization mXSS (`<!-->`, `<?x >`, HTML breakout tags). Do not inject seat-map markup without this function; a non-SVG root (`false`) renders the parse-error fallback, never the neutralized document.
- Upload check: `hasUnsafeSvgPayload` rejects security-relevant content (script/style/foreignObject/animation, HTML breakout tags, markup-like comment/PI/CDATA data, event handlers and script URLs in any attribute, unsafe URLs, image functions or CSS escapes in allowlisted attributes and styles, non-SVG roots) but accepts harmless design-tool metadata, which the renderer strips: namespaced or non-allowlisted attributes (`inkscape:*`, `sodipodi:*`, including Windows paths with backslashes) and ids outside the name rule. Presigned PUT or an externally set `svgUrl` can bypass the upload check, so the rendering sanitizer is the security boundary.
- Seat viewer rendering: the SVG is parsed, sanitized and serialized once per SVG URL, floor and tier configuration. Realtime `seat-update` events only patch the attributes of seats whose visual state changed on the mounted DOM; they never re-parse the SVG or replace `innerHTML`. The desktop MiniMap is a static tier-color copy: `prefixSvgDefsIds` renames `<defs>` ids and their `url(#id)`/`href="#id"` references on the parsed DOM (never by string replacement on serialized markup), re-parses the result through `sanitizeParsedSvg`, and renders an empty MiniMap if either step fails.

## 9. Observability And Operations

- Sentry is initialized in both web and API.
- Sentry redaction contract (API `apps/api/src/common/observability/`, web `apps/web/lib/sentry-redaction.ts`; `sentry-redaction.parity.spec.ts` keeps the two copies on the same results, and only the web copy also handles the Next.js request path): request bodies, cookies and query strings are never attached; `Authorization`, `Cookie`, Toss webhook secret and other credential-named headers, and client IP headers (`X-Forwarded-For`, `CF-Connecting-IP`, `True-Client-IP`, `X-Grabit-Client-IP`, `Forwarded` and similar), are replaced with `[Filtered]`; query strings are stripped from request URLs, `Referer`, span URL attributes, breadcrumbs, the Next.js request path and URLs inside free text (exception values, messages, transaction and span names, console breadcrumbs); bound SQL parameter values (`DrizzleQueryError` `params: ...`, `drizzle.query.params`, `db.query.parameter.*`) become `[Filtered]`; E.164 phone numbers (`+` and 6–15 digits, the same pattern as the Redis error sanitizer; digits without `+` are kept) become `[redacted phone]` in that free text and in database statements (`db.statement`, `db.query.text`), which the default Redis instrumentation fills with every command argument, including SMS keys such as `{sms:+8210...}:verified`; client address span attributes (`client.address`, `client.port`, `http.client_ip`, `net.peer.ip`, `net.peer.port`, `network.peer.address`, `network.peer.port`, `net.sock.peer.addr`, `user.ip_address`) become `[Filtered]` in `contexts.trace.data` and every span's data. `TwilioVerifyApiError` messages carry only the HTTP status and Twilio code; the provider body is kept in `providerBody` with phone numbers masked. Redaction is name- and pattern-based, so other personal data inside a free-form error message is not removed. Sentry project Data Scrubbers are the second layer; confirming them is a Gate 11 pre-research item in `docs/runbooks/ticketing-open-evidence-gates-2026-06-03.md`.
- API 5xx and Toss `502` responses create Sentry events; Cloud Run 5xx rate alerts are a separate Cloud Monitoring policy. A Toss 5xx or timeout during payment confirm is reported as a `503` (`PAYMENT_CONFIRM_OUTCOME_UNKNOWN`) whose `cause` is the `TossPaymentError`, so its Sentry event carries the provider error but no `toss.code` tag; Gate 11 alerts on `http.status_code:503` spikes for that reason.
- Cloud Run stdout/stderr and Cloud Logging are the primary runtime log stream.
- Health endpoint includes Redis/Valkey health evidence.
- Phase 26/27 scripts under `scripts/phase26` and `scripts/phase27` provide gate validation, infra evidence, load evidence recording, field scan smoke, and retrospective validation.
- `docs/runbooks/phase26-cutover-ops.md` remains the active cutover incident runbook referenced by Phase 26 evidence scripts; older phase runbooks are historical artifacts unless a live tool references them.

Operational truth order for production incidents:

1. live Cloud Run revision/service state,
2. live API response,
3. runtime flags and Cloud Run environment shape,
4. logs/Sentry,
5. database/cache evidence,
6. local code hypothesis.

## 10. Security Model

### 10.1 API Security

- Public endpoints require explicit `@Public`.
- The AX read route (`modules/ax-read`) is `@Public` and guarded by `AxReadGuard`: a timing-safe comparison of `Authorization: Bearer` with `AX_SYNC_SECRET`. It is read-only, exports only the tables and columns in `ax-export.tables.ts` (every schema table must be listed there as exported or withheld), blocks secret-shaped column names, and records each read in `ax_read_log` without row values. The edge Worker answers 404 on `/api/v1/internal/ax` unless the visitor IP is in `AX_READ_ALLOWED_IPS`.
- JWT guard protects authenticated endpoints by default.
- Roles guard and admin capability guard protect admin operations.
- Throttler guard is global and uses Redis-backed storage when real Redis is configured (block-aware script; blocked requests are not counted).
- Request IP handling is centralized in `common/request-ip.ts` for throttling, consent, audit and allowlist features. When `EDGE_PROXY_SHARED_SECRET` is set, the API trusts only `x-grabit-client-ip`, or else `cf-connecting-ip`, on requests whose `x-grabit-edge-secret` matches it (timing-safe). The Grabit edge Worker sets both headers. Every other request, including other Cloudflare Workers calling the public `run.app` origin, is identified by its peer IP. Until the secret is provisioned, a Cloudflare peer may name the client through `cf-connecting-ip` only. `True-Client-IP` and `X-Forwarded-For` are never trusted. Admin audit context uses the same resolver (`resolveTrustedRequestIp`) and bounds `user-agent` to the audit column length.
- The admin IP allowlist (`ADMIN_IP_ALLOWLIST_CIDRS` / `ADMIN_ACCESS_ALLOWLIST_CIDRS` env CIDRs and `admin_access_allowlist` rows) is monitoring-only: no guard, middleware or edge rule blocks admin requests by IP. `GET /admin/security/status` reports `mode=monitoring` in production (`disabled` elsewhere), never `enforced`, shows whether the current IP would match, and writes no audit row. Only allowlist record creation writes `security.allowlist.update`. Enforcing it requires a separate guard, deployed CIDRs and a field-scanner exemption policy.
- Toss payment exceptions are filtered to avoid leaking provider internals.
- Refresh tokens rotate per use inside a family. A just-rotated token replayed within 30 seconds returns the family's active child (multi-tab and retry safety); later reuse revokes the family, and logout revokes the presented token's whole family. The web serializes refreshes across tabs with a Web Lock, keeps its refresh retries within 20 seconds of the first attempt, and signs out only on a rejected refresh session, not on 5xx/429/network failures. See [Auth session runbook](runbooks/auth-session-operations.md).
- Social OAuth uses a signed, nonce-bound `state` checked against an httpOnly cookie before the provider code is exchanged. Social registration completion requires the httpOnly binding cookie issued to the browser that finished the provider login, and automatic identity linking never targets admin or scanner accounts.
  - Naver transports the entire signed state as `naver1.<base64url>` because its callback can append the decoded value without escaping query delimiters. The API unwraps this envelope before the existing signature/provider/expiry/nonce checks and before reading safe locale/returnTo hints. Google/Kakao and existing signed states keep their format. Malformed envelopes do not bypass verification, and split top-level callback parameters are never reconstructed into a trusted state.
- Login emails are stored in lower case for new accounts and looked up case-insensitively (`idx_users_email_lower`). Every write that gives an account an address (sign-up, social sign-up, account email change) takes a transaction-scoped advisory lock on the lower-case address (`lockAuthEmailClaim`) and re-checks it in that transaction, so a concurrent claim of the same address answers 409 instead of failing on `users_email_unique`, and a refused email change keeps its code; there is still no `UNIQUE (lower(email))`. Social-only accounts are email-verified at sign-up (and legacy ones on their next social login); a linked password account's email becomes verified through a social login only when the provider asserts verification of the same address.
- Post-auth `returnTo` values are normalized by `resolveAuthReturnTo` and rejected unless the normalized result is still a same-site path (no protocol-relative output after dot-segment removal).

### 10.2 Admin Capabilities

Shared admin capability bundles include:

- `operator`
- `reviewer`
- `approver`
- `finance`
- `scanner`
- `admin`

Scanner-only accounts can verify/consume/sync field scan attempts but must not gain broad admin, finance, support, user, security, refund, or raw export authority.

Permission update rules (`PATCH /admin/users/:id/permissions`, `security.manage`):

- The `admin` bundle is the superuser bundle. Stored capability lists are ignored for it, so the API rejects a narrowed list with this bundle and stores the canonical empty list. Narrowed access, including shared field scanner accounts, must use a non-admin bundle such as `scanner`.
- A non-admin bundle saved without capabilities stores that bundle's defaults explicitly. `role=user` clears bundle and capabilities in one request.
- Audit snapshots record the stored fields plus the guard-effective access (`adminSuperuser`, `effectiveAdminCapabilities`).
- Only a superuser can grant, change or remove superuser access. A non-superuser `security.manage` holder can only change or withdraw accounts whose before/after access stays within the actor's own capabilities, and cannot widen their own access.
- Admin withdrawal (`POST /admin/users/:id/withdrawal`) uses the same blocker as self-withdrawal: a `PENDING_PAYMENT` reservation, a `CONFIRMED` reservation whose showtime has not started, or a `FAILED` Alipay-family reservation updated in the last 24 hours (`checkout_payment_method.provider` or the payment provider is `ALIPAY`/`ALIPAY_PLUS`; a late `DONE` can still revive it, so it counts as a payment in progress) returns 409 `ACCOUNT_WITHDRAWAL_BLOCKED`. Cancel/refund those reservations, or let the pending payment settle, before withdrawing the member. The 409 counts every blocking reservation; only the listed sample is capped at 10.
- Both withdrawals lock the member's `users` row `FOR UPDATE` first and re-check the status and the blockers under that lock. Reservation prepare re-reads `account_status` with `FOR KEY SHARE` as the first statement of its insert transaction and answers 403 `탈퇴 처리된 계정입니다` for a withdrawn or merged account. The two locks conflict (profile updates do not), so a prepare either commits before the withdrawal reads blockers (409) or waits and is refused; both sides lock `users` before `reservations`.
- The list and detail responses carry the server-resolved `adminSuperuser` and `effectiveAdminCapabilities`. The console prefers them over re-resolving the normalized bundle, so an unrecognized stored bundle never shows as superuser.

`GET /api/v1/admin/consent-audit` requires `audit.read` and returns keyset-paginated pages (default 100, maximum 500 rows); without a `from` or user/email/IP filter it reads only the 7 days ending at `to` (or now), and every page of one query keeps the first page's window.

`/api/v1/admin/dashboard/*` requires `reservations.read` (the same capability as the admin home menu), and `GET /api/v1/admin/_sentry-test` requires `security.manage`. Legacy `role=admin` accounts with no bundle or capabilities remain superusers. A stored bundle value the build does not recognize keeps only an explicit capability list; without one it grants nothing, instead of falling back to that legacy superuser rule.

### 10.3 Data Redaction

Documents, evidence, UI tests, and logs must not include:

- raw QR payloads,
- full JTI values,
- cookies,
- OTP values,
- raw customer export rows,
- unmasked phone/email values where not required,
- provider credential values,
- full payment identifiers in public surfaces.

Use masked references and evidence paths instead.

### 10.4 Phone Verification Abuse Controls

`/sms/send-code` and `/sms/verify-code` skip the IP throttler because shared IPs (carrier NAT, venue Wi-Fi) blocked signups during the 2026-05 hotfix. `SmsService` applies limits that do not depend on client IP, backed by Valkey:

- per phone: 30-second resend cooldown, 5 sends per hour, 10 verify attempts per 15 minutes. `SMS_LOCAL_RATE_LIMITS_ENABLED=false` turns these off as an incident switch; unset means on. SENS's local OTP verifier always enforces its own ten-check/15-minute budget and send serialization, even with this incident switch off, because SENS has no managed verification limiter.
- send-code `429` responses distinguish `SMS_RESEND_COOLDOWN`, `SMS_PHONE_SEND_LIMIT`, and `SMS_GLOBAL_SEND_LIMIT` with `errorCode` plus `retryAfterMs`. The hourly wait comes from the existing Valkey counter TTL (at least the newly acquired 30-second cooldown), not a fresh hour on each rejection. The phone verification UI disables resend even when the first request is rejected, shows the reason and a remaining-time countdown in all four locales, and uses an absolute deadline so returning from a background tab catches up. A send limit does not disable verification of an already received code. A phone-specific wait is scoped to that phone; a service-wide wait also applies after editing the number. Twilio `60410` gets a provider-block explanation; an application country restriction keeps the generic recipient-block explanation. No automatic SMS retry or provider protection bypass is performed.
- service-wide send budgets per fixed minute and per fixed hour: `SMS_GLOBAL_SEND_LIMIT_PER_MINUTE` (default `300`) caps bursts, `SMS_GLOBAL_SEND_LIMIT_PER_HOUR` (default `3000`) caps sustained cost; `0` disables either one. Requests over a budget get `429` and give back their per-phone and minute slots. The first rejection in each window sends a Sentry warning. Raise both values before a ticket opening that expects more new signups.
- optional destination allowlist: `SMS_ALLOWED_COUNTRIES` (comma-separated ISO alpha-2 codes, unset = all countries). Twilio Verify Geo Permissions remain the provider-side control. The API logs `sms.allowed_countries_unset` at startup in production when it is unset; it does not refuse to start.
- a failed Twilio call caused by a transient error (5xx, 429, network) returns every slot it reserved. So does a Valkey error part-way through reserving them. SENS releases slots only before transport or on an explicit HTTP 429 rejection: a timeout/5xx can have sent a billable SMS, so it retains quota and the verifiable candidate without automatically retrying.
- verify-code calls Twilio only for a number with a pending marker (`{sms:<e164>}:pending`, set for 10 minutes, the Twilio Verify code lifetime, by send-code; dev mock skips it). Without it the request gets `410` before the verify counter or Twilio, so verify-code (which skips the IP throttler) cannot spend Twilio rate and concurrency limits on arbitrary numbers. An approved check deletes the marker; so does Twilio "no pending verification" (404/20404) or "max check attempts" (60202). A Valkey error while reading the marker fails the request before Twilio (fail closed, like the counters). send-code writes the pending marker before calling Twilio: a Valkey error on that write fails the request with nothing sent and gives the reserved slots back, and a failed Twilio send deletes the marker best effort (a marker left behind is cleared by the next verify's Twilio 404). The `410`/`200` difference still shows whether someone requested a code for that number in the last 10 minutes. Codes sent by an API revision without this check have no marker, so right after its first deploy those buyers get `410` once and resend.
- the verify counter counts only checks Twilio evaluated against a live verification. Twilio "no pending verification" (404/20404, also after expiry) and "max check attempts" (60202) give the slot back, so requests for a number nobody sent a code to cannot lock it out. Someone who first triggers send-code for a number (under the send limits above) can still spend that number's verify attempts; Twilio also caps checks per verification.
- SMS logs name the phone only masked (`+821*******78`), and error text in logs goes through the Sentry free-text redaction. Twilio failures reach Sentry with `twilio.status` and `twilio.code` tags. SENS uses `provider: naver_sens`, `sens.status` and `sens.outcome`; its errors never retain request/response bodies or causes. Both SENS authentication headers are filtered from telemetry.
- Cloud Monitoring separates API 5xx, non-SMS/platform 429, SMS provider/whole-service quota failures, and bursts of app-side SMS limits. See [launch monitoring](runbooks/launch-monitoring.md). Expected SMS limits do not enter the server-error numerator. `sms.sent` means the provider accepted the API request, not device delivery. Twilio attempt outcomes or SENS message results, OTP verification and signup completion are separate evidence.

Mainland China can opt into NAVER SENS with `SMS_CN_PROVIDER=sens`; the default `twilio` preserves the current route. All other countries retain Twilio Verify. SENS sends `[ICONS] verification: <six digits>` with `countryCode=86`; only the configured company label can vary. `SensOtpStore` generates cryptographically random codes, stores only nonce-bound HMACs for ten minutes in the phone's Valkey hash slot, atomically limits guesses and consumes a matching code once. Failed resends preserve the last accepted code. A code consumed during the provider request cannot be revived by a late acknowledgement.

Verification follows the stored challenge regardless of the current send switch. Switching to SENS waits for a live Twilio pending marker; switching back waits for active SENS state before a new Twilio send. A SENS request with an unknown outcome keeps its candidate and refuses new sends until consumption or expiry. `400 SMS_SEND_OUTCOME_UNKNOWN` carries `retryAfterMs`; the four-language UI opens code entry and shows a resend countdown without asserting delivery. Accepted resends replace the previous accepted code; definite rejections remove only the new candidate. The existing purpose-bound, single-use phone verification token remains the write credential.

The Deploy workflow explicitly defaults `SMS_CN_PROVIDER` to `twilio`, passes SENS sender/service settings to the API only, and attaches SENS secret references only for the `sens` switch. First deploy compatible API and web revisions with Twilio still selected, then enable SENS after account setup and controlled live evidence. See the [SENS setup, cutover and rollback runbook](runbooks/china-sms-sens.md).

Recommended production settings, checked before each opening: `SMS_ALLOWED_COUNTRIES` set to the countries buyers actually verify from (currently `KR,TH,CN`, plus any newly supported market), both global budgets sized for the expected new-signup rate, and Twilio balance, usage and Verify rate-limit alerts in place. A Cloudflare rate-limit rule or Turnstile on `/api/v1/sms/send-code` is the complementary edge control and is not in application code.

A phone verification token from `/sms/verify-code` backs exactly one write. Signup, social registration completion, and profile phone change claim the token nonce in Valkey (`SET NX`) right before their database write and release it if that write fails. A second use returns `400` with `errorCode: PHONE_VERIFICATION_TOKEN_USED`; the signup, social completion and profile screens then drop the token, keep the other entered values and show phone verification again. These three writes therefore also need Valkey: while Valkey is unavailable they fail with `500`, the same as send-code and verify-code.

## 11. Testing Strategy

| Area | Current commands |
| --- | --- |
| Workspace build | `pnpm build` |
| Workspace lint | `pnpm lint` |
| Workspace typecheck | `pnpm typecheck` |
| Workspace tests | `pnpm test` |
| API integration | `pnpm --filter @grabit/api test:integration` |
| Web E2E | `pnpm --filter @grabit/web test:e2e` |
| Shared focused tests | `pnpm --dir packages/shared exec vitest run <files>` |
| API focused tests | `pnpm --filter @grabit/api exec vitest run <files>` |
| Web focused tests | `pnpm --filter @grabit/web exec vitest run <files>` |

API integration specs start PostgreSQL only through `apps/api/test/helpers/postgres-container.ts` (`startPostgresContainer`). It waits for both "ready to accept connections" log lines of the image entrypoint (the initdb server and the final one) and then retries a fresh-connection `SELECT 1` through startup errors (`57P03`, connection refused or reset) before a spec creates its pool or runs migrations, so a spec never races PostgreSQL startup. `apps/api/test/postgres-container-usage.integration.spec.ts` fails if a spec starts a `postgres` container inline.

Docs-only updates normally require:

- `git diff --check`
- stale-term search for removed architecture/product claims
- sensitive-pattern search for accidental credential or raw payload exposure

## 12. Documentation Ownership

- This architecture document describes current implementation, not target-state aspirations.
- If code and this document disagree, trust code and update the document.
- Public API descriptions must be refreshed from controller files.
- Data model descriptions must be refreshed from Drizzle schema files.
- Cross-package contracts must be refreshed from `packages/shared/src`.
- Deployment descriptions must be refreshed from `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, and Dockerfiles.

### Announcement-only performance cards

`performances.announcement_visible` opts an unpublished performance into the public
home, genre/catalog, venue and search listings. It defaults to false. Operators can
change it with **상세 공개 전 목록에 공지** in the performance form. This setting
exposes the poster, title, date range, venue name and booking-opening schedule only;
announcement cards return `detailAvailable: false` and no price, and render without
an anchor or Next.js prefetch. Unpublished announcements remain upcoming even after
the opening schedule passes, and do not enter the on-sale/hot list.

Public detail and booking authorization still require `publish_state = published`;
announcing a draft does not publish its descriptions, seat maps, benefits or booking.
Admin previews retain their existing guarded access. To withdraw an announcement,
clear the flag. To open the detail and sale normally, use the existing publication
review workflow; the public card then becomes clickable regardless of the flag.
Admin updates invalidate catalog generations using the existing freshness service.

Banner uploads accept JPG, PNG and WebP up to 20 MiB (shown as 20MB in the admin UI).
The browser enforces this editorial limit before requesting a presigned upload URL;
the file is PUT directly into R2, so the API JSON body-parser limit does not apply.
Other media forms keep their existing limits. Production banner delivery still uses
Next.js image optimization, and the carousel preserves the image aspect ratio.
The 20MB choice follows [Shopify's image-upload guidance](https://help.shopify.com/en/manual/online-store/images/theme-images);
it is a product choice, not a universal industry standard.

### Partner promo cards

`components/promo/areun-gl-promo.tsx` shows the Areun (areun.ai) GL partner card on
the home page (below the genre grid, every visitor), the booking-complete screen
(between the QR tickets and the CTA buttons) and a confirmed reservation's detail
(under the QR tickets). Campaign values live in `lib/promo/areun-gl-promo.ts`:

- The card disappears at `endsAt` (2027-02-14 00:00 KST); no deploy is needed to end it.
- Booking-complete and reservation-detail cards appear only when the booked
  performance's genre is in `targetGenres` (`artist_celebrity`). The genre is
  `ReservationDetail.performanceGenre`, returned by the reservation detail and payment
  confirm responses, so the booking screens make no extra catalog read. (The public
  performance detail read records a view that feeds popularity ranking.) A response
  without the field hides the card.
- Korean screens show Korean copy; other locales show English copy that notes Areun
  is Korean-only. The card is labelled as an advertisement and opens in a new tab
  with `rel="sponsored noopener"`.
- Grabit records no click data. Every link carries `utm_source=grabit`,
  `utm_campaign=girlrules-fanmeeting-2026-11`, `utm_medium` per slot
  (`home_banner`, `booking_complete`, `reservation_detail`) and `utm_content`
  (`ko`/`en`). Arrivals appear in Areun's `/admin/analytics` campaign table,
  grouped by source, medium and campaign.


### Identifier-free usage counters (2026-11-12)

`POST /api/v1/analytics/counts` accepts only bounded public-screen category/event counters. It stores no visitor/session/user/event identifiers or raw events, and adds directly to hourly `analytics_counters`. The separate `AGGREGATE_ANALYTICS_ENABLED` environment and `aggregate_enabled` DB switches control it; the personal analytics switch remains independent. `/admin/analytics` includes these counts and source-labelled `analytics_traffic_history` snapshots from pre-existing Cloudflare aggregates. Neither represents unique people. See the [analytics runbook](runbooks/visitor-analytics.md) for collection boundaries, retention and the reviewed history import job.
