# Grabit Product Requirements Document

## 1. Product Position

Grabit is a live-entertainment ticketing and event-operations platform. The product is built around one critical path:

`discover -> authenticate -> select seats -> pay -> receive QR ticket -> venue entry -> refund or settlement operations`

Grabit retains its fanmeet and live-event booking operations, with a multi-genre ticket discovery storefront. Current source-of-truth code lives in:

- `apps/web`: Next.js public, booking, mypage, field, legal, and admin surfaces
- `apps/api`: NestJS API modules and Drizzle schema
- `packages/shared`: Zod schemas, DTO-like TypeScript types, locale constants, and feature flag contracts

Historical planning artifacts in `.planning/` are useful for context, but current source code and package manifests take precedence.

## 2. Users And Jobs

| User | Primary job | Current product support |
| --- | --- | --- |
| Buyer | Find and save an event, verify account, reserve seats, pay, view QR ticket, cancel or request refund when allowed | Home, categories, genre, ranking, opening-soon, venue, search/detail, favorites/recent, auth, booking, payment, My Page reservation detail, QR display |
| Overseas buyer | Use localized UI and phone verification, understand payment/refund caveats | `ko`, `en`, `th`, `zh-CN` UI, country/phone inputs, localized booking copy |
| Field scanner staff | Open QR ticket URLs, verify ticket context, manually complete entry, sync offline attempts | `/field/check-in`, scanner capability bundle, field check-in APIs, offline sync |
| Operator | Create events, manage seat maps, monitor bookings, handle support, manage banners and notices | Admin event, booking, support, banner, seat operation, operations inbox surfaces |
| Finance/operator reviewer | Check sales/refund/entry data and export settlement datasets | Admin settlement dashboard and export API |
| Admin/security owner | Manage users, permissions, audit, allowlist, and launch/cutover gates | Admin users, audit, security, cutover, consent audit surfaces |

## 3. Current Scope

### 3.1 Public Discovery

The ticket storefront follows the NOL ticket reference's discovery layout while retaining the Grabit brand, catalog and booking contracts. See [capture and implementation evidence](research/nol-ticket-redesign-2026-10-26.md).

- Shared and admin contracts accept all ten existing database genres: `musical`, `concert`, `sports`, `exhibition`, `classic`, `kids_family`, `play`, `artist_celebrity`, `ip_popup`, and `leisure_camping`. Existing genre values and performance IDs are retained; this change does not create or publish performances.
- `/` and `/ticket` show the same home: device-targeted banners, genre entry points, opening-soon shows, genre rankings, the catalog, conditional genre curation, and published-performance venues. `/categories`, `/ranking`, `/upcoming`, and `/venues` are dedicated discovery routes.
- Rankings use cumulative views, including ended shows, and explicitly label that basis. Sales share, daily/weekly sales rankings, reviews, discounts, memberships and non-ticket travel products are not inferred from missing data.
- Listing and search support genre, venue, Korean region, inclusive KST calendar-date overlap, public sale status, locale and bounded pagination. Lists support latest/view/opening/performance-date ordering; search supports relevance/latest/views/performance-date. Omitted list genre means all genres. Browser discovery defaults to including ended shows; API callers retain the explicit `ended` contract.
- `/wishlist` stores at most 200 favorites per authenticated Buyer Account. `/recent` stores at most 24 public performance IDs and view timestamps on the device for 30 days and provides a clear action. Neither is a reservation or a seat hold.
- Mobile root navigation provides categories, search, home, favorites and My Page. Genre, ranking and opening-soon pages use a compact context header and hide the root tab bar. Detail replaces it with a fixed booking CTA and an expandable date/showtime picker; desktop detail has a sticky calendar panel. Korean, English, Thai and Simplified Chinese navigation remain available.
- Empty search results let the buyer reset active filters while keeping the search term. With no filters applied, the buyer can clear the term and type a new one immediately.
- Performance detail surfaces show title, venue, schedule, price tiers, castings, detail images, sales information, booking availability, and localized fallback indicators. Booking opens a selected future showtime. A show with no schedule displays its pending schedule on desktop and mobile. Invalid or missing performance links lead back to the localized catalog, and temporary lookup errors offer a retry.
- Every performance detail gallery includes the same ticket and admission guide. It follows the event artwork and also appears for events with no artwork. The original Girl Rules composite already contains the guide and displays it in place.
- The support page, public footer, and each performance’s sales or refund section direct general customer inquiries to WECORD on Instagram (@wecord_official).
- Buyer-facing sale status on list, search, and detail is judged against the booking start time: a booking start still in the future reads as upcoming even when the operator status is selling or closing soon, and an upcoming performance whose booking start has passed reads as on sale. The API list/search cards, catalog status filters, hot list, and the public detail API use the same rule; the admin detail read is a separate endpoint and does not apply it. Open pages switch the badge and schedule at the booking start without a reload. List rows, cards and the detail page judge the start on the same server-corrected clock as the booking button, so a skewed device clock cannot show "on sale" in the list and "coming soon" on the detail page. While the sitewide booking flag is still loading or failing with no known value, booking stays closed but badges keep the catalog status instead of reading as upcoming. A closing-soon performance whose booking start is still in the future therefore reads as upcoming and, right after its start, as on sale until the page fetches it again. The upcoming home filter refetches once, 5–60 seconds (per-client jitter, server clock) after the nearest booking start among its rows that was pending when the page was fetched, also in a background tab. The on-sale filter only holds rows whose start has passed and does not poll, so a newly opened performance appears there the next time the list is loaded (a revisit or filter change after the 60-second client stale time); the unfiltered list relies on the client-side switch. The hot list cache expires at the next booking start of any published performance, since a newly opened performance can enter it. A performance whose showtimes have all started reads as ended on list, search, home and detail even while its operator status is still selling or closing soon, so it never shows an on-sale badge or an active booking button; lists that hide ended performances hide it, and a performance without showtimes keeps the rules above. Before the booking start, the detail page keeps the performance period on its schedule card and adds the booking open time in KST, the same line the home list shows. When a sale is scheduled and booking is enabled, the detail page tells buyers that the booking button updates automatically. Visible sales information lists the payment categories allowed by the performance policy and supported by checkout. The payment window shows the card and wallet brands available to the buyer.

### 3.2 Auth, Verification, And Consent

Auth must protect scarce booking resources and admin surfaces.

- Email-based registration uses three visible steps: credentials, itemized consent, and profile/phone verification.
- Social login supports Kakao, Naver, and Google callback flows.
- Email verification and SMS/phone verification are required before ordinary buyers can book.
- Refresh-token state supports device-family management and logout. Several tabs refreshing at once, or a temporary API failure during refresh, must not sign the buyer out.
- Social sign-in is protected against login CSRF and forwarded registration links. Social-only sign-up completes without an email code; a password account linked to a social login keeps its own email verification unless the provider verified the same address.
- Login email matching is case-insensitive.
- Password reset acknowledges accepted requests without revealing whether the email belongs to an account. When a request fails, the buyer can retry with the same address.
- Itemized consent capture is shared by signup, social completion, and booking flows. Each row records the version and language of the legal document actually shown; booking records only the booking terms and privacy notice rows it displays.
- Legal pages are public and linked through the frontend legal routes.
- Account profile update and withdrawal are available from My Page/user endpoints.
- My Page accepts the same account country codes as the registration selector. An overseas wallet checkout with an unrecognized country links to this setting and returns to checkout after saving. A prepared order retains its order ID.

### 3.3 Queue And Booking

Booking is gated by runtime feature flags and queue admission.

- `BOOKING_ENABLED` is the API-side runtime flag. Client-public names are not accepted as API authority.
- When booking is disabled, non-admin buyers cannot create seat locks, prepare reservations, or confirm payment. Admin Booking Bypass belongs to full admins only; scanner, finance and other restricted admin bundles book like Buyers.
- Queue entry requires an active Buyer Account with verified email and phone. Each account has one waiting position or active admission per performance. Signed-in browsers on another device resume the same rank and original admission deadline. Booking mutations validate a credential issued to the requesting browser.
- A device change preserves the original purchase window. Once only payment recovery remains, the browser that prepared the order can resume it.
- Queue entry is refused for unknown, unpublished, or ended performances and when every showtime has already started; a buyer already waiting is told the same once the last showtime starts. Before the booking start, the booking route shows a countdown and joins the queue automatically at the open time; when the open time is not announced it re-checks about every 15 seconds.
- The waiting screen shows the position and an estimated maximum wait ("up to about N minutes") computed from the admission cycles (remaining seats of the showtimes still on sale and the longest admission window); because a confirmed purchase returns its slot early, it promises no minimum wait. The maximum holds only while the remaining seats stay as they are: when seats sell during the wait, the next estimate grows, and the screen says so. It does not show a per-position fixed estimate and shows "not available" instead of a misleading number when no estimate is possible.
- Queue admission is carried through the booking flow and checked again during reservation prepare and payment confirm.
- A date/showtime selected on detail is carried in `showtimeId` through login and verification to `/booking/[performanceId]`. It is applied only when it belongs to that performance and has not reached its sales cutoff. This preference does not acquire a seat lock or bypass queue admission; changing it uses the existing hold-release transition.
- An admission ends when its active window ends. Joining the queue again after that gives a new waiting position, unless an order prepared during that admission is still awaiting payment while its queue session is still retained (until 5 minutes after the payment-recovery grace or after the session expired): then the buyer can only complete (or cancel) that payment and is not admitted to choose seats again. After that retention, joining again gives a new waiting position even if the order is still payable.
- Same-millisecond queue entries are ordered by atomic admission order, with a stable sort value across heartbeats, re-entry and index recovery.
- Booking policy is event-specific and includes maximum tickets, payment window, seat hold window, change behavior, allowed payment methods, and manual open rules.
- The maximum-ticket limit is per person as identified by a verified phone number: confirmed tickets of every Buyer Account that verified the same phone (E.164) count together. A Buyer Account without a verified phone is limited on its own. Seat lock and reservation prepare also count seats another account of the same phone holds in an unexpired pending payment. Signup is not blocked; a stronger identity (CI/DI) is outside the current scope.
- Sales for a showtime close at its scheduled start time. Seat lock and reservation prepare reject a started showtime for every actor.
- Reservation prepare rejects a payment method that is not in the performance's allowed payment methods. Checkout keeps the selected seats and asks the buyer to choose another method. The admin performance form offers exactly the categories checkout can submit: card (domestic and overseas), bank transfer, domestic easy pay (Toss Pay, Naver Pay, Kakao Pay) and foreign easy pay.

### 3.4 Seat Selection

Seat selection is SVG-based and floor-aware.

- Admin event setup can store one or more seat map floors per performance.
- Operators can save immutable venue layout versions and reuse up to seven floors with sections across performances. A performance pins a version and sets its own tier prices; geometry edits detach its copy and never change older versions. Existing sales/history locks still prevent structural changes.
- Booking uses a compact schedule picker, floor/section remaining counts, actual seat-bound zoom, a desktop selection sidebar and mobile expandable summary. The keyboard seat list follows the chosen section; selections survive floor changes and are revalidated before checkout.
- Seat tier, color, price, and sale status are represented by shared contracts and Drizzle tables.
- Public booking groups seat selection by floor and seat key, not only by visible row/number labels.
- Seat locks are temporary, per user/showtime, and must be owned by the buyer before reservation prepare.
- Locked/sold/available seat state is broadcast through the real-time seat channel.

### 3.5 Payment, Reservation, QR

Payment and reservation finalization are server-authoritative.

- Toss Payments is the current payment provider integration.
- The queue admission token stays in its httpOnly cookie; reservations do not store it and responses do not echo it.
- The payment confirm response uses the buyer's display locale for translated performance titles.
- The payment branch API chooses synchronous or asynchronous handling based on payment method. It admits a Prepared Checkout by the same order binding as payment confirm, so resuming a payment works only in the browser session that prepared it (or one with a live queue admission); elsewhere it is refused before the buyer authenticates with the payment provider.
- Payment confirm validates amount, order identity, lock ownership, queue admission (bound to the pending order until its server payment deadline), and payment state before finalizing reservation state. A confirmed purchase returns its queue slot to the waiting line. When confirm succeeds, that queue admission ends: choosing more seats needs a new queue entry, while another order already prepared in the same admission can still be confirmed through its own order binding.
- Toss webhook handling records provider events and re-checks provider state before applying final state changes.
- A confirmed reservation with completed payment issues a seat-level QR credential per active Ticket Item and schedules one QR reminder email per reservation when eligible.
- Ticket emails (manual resend and D-1 reminder) include every active seat's Seat Identity and QR token; a reservation is reminded at most once even when background workers run in parallel.
- Reservation detail must remain readable after field entry.
- QR credential validity and venue admission state are intentionally separate:
  - `qrTicket.status` describes credential validity.
  - `entryStatus` and `enteredAt` describe whether venue entry has been processed.
  - Buyer-facing QR remains visible after entry when the credential is still valid.

### 3.6 My Page And Refunds

Buyers can review and manage reservations.

- My Page lists reservations and reservation details. A confirmed reservation with a cancelled seat appears once in the total and is labelled partially cancelled in both the confirmed and cancellation/refund filters. Each filter counts reservations.
- Reservation detail shows payment, refund, cancellation deadline, seats, QR ticket, and entry status.
- Before the cancellation deadline, a buyer can cancel an eligible reservation in full. This cancels every remaining ticket and its bundled and separately purchased add-ons. The same scope applies to admin refunds. Historical seat cancellations retain their original refund amounts and status.
- Buyer refund requests are blocked after the cancellation window (23:59 KST on the day before the show) and once the showtime start time has passed. After the window only an admin Full Refund Override can refund.
- A buyer can add remaining paid benefits from an issued ticket in My Reservations before the show starts and before admission. A separate payment charges the add-ons for one eligible seat. The original and later purchases share inventory and per-ticket limits. Cancelling the original reservation also refunds its supplemental charges under the ticket’s cancellation policy.
- The storefront displays the same cancellation policy for all events. Checkout creation records the applicable policy on the reservation. For new checkouts, cancellation from 8 days after booking until 10 days before the event deducts ₩4,000 per ticket, up to the ticket and add-on amount paid. Earlier checkouts retain the lower of ₩4,000 or 10% for that window.
- The cancellation schedule uses Korean calendar dates and the payment approval date as the booking date. Eligible cancellations on the booking date refund the booking fee. Starting the following day, the booking fee is retained. On event days D−9 through D−7, D−6 through D−3, and D−2 through D−1, the ticket and add-on cancellation fees are 10%, 20%, and 30% respectively. When at least 10 days remain until the event, canceling within 7 days of booking incurs no ticket cancellation fee.
- Refund preview and refund request APIs expose refund timeline and expected customer-service state.
- Admin refund can hold cancelled seats for controlled reopening and records operational audit evidence.

### 3.7 Field Operations

Field operations are web-first and scanner-account based.

- Buyer QR image points to a protected Grabit check-in URL.
- Opening a QR URL verifies ticket context but does not automatically mark entry complete.
- Scanner staff must be logged in with field scan capabilities.
- Normal user accounts are denied on scanner-only surfaces.
- Staff manually confirms entry after seeing ticket context.
- Consuming one QR processes only the scanned Ticket Item. Other seats, including those owned by the same buyer for the same showtime, remain independent. Historical batch admission results are preserved (ADR 0011).
- Duplicate, tampered, refunded/cancelled, expired, wrong-showtime, and already-used outcomes are recorded as distinct scan results, including rejections found at verification before any entry action. Each scan is attributed to the showtime the scanner selected.
- Benefit redemption requires the separate `field.benefits.redeem` capability and online confirmation; it never consumes admission.
- Offline handling is a local pending queue with server-authoritative sync; local pending state is not final admission evidence. Syncing confirms entry, so it requires both `field.scan.sync` and `field.scan.consume`.
- Field monitor focuses first on entered count, not-entered count, entry rate, duplicates, and rejections. Offline backlog stays on each field device until sync, so the monitor directs staff to the devices instead of showing a server count.

### 3.8 Admin Operations

Admin is an operational console, not a marketing CMS.

- Event management covers performance creation/editing, publish workflow, venue/transport fields, castings, detail images, price tiers, showtimes, banners, and seat maps.
  - Publication approval shows the server-computed sale opening: a scheduled KST start, manual opening when an upcoming performance has no start time, or immediate sale. A stored sale start that has already passed blocks approval, and publishing a performance whose sale is already open requires an explicit immediate-sale confirmation. Sale start inputs outside 2000–2100 KST are rejected.
  - Price tiers must be priced above 0 and tier names are trimmed on input. Preparation blocks publication until every configured seat has a sellable assignment charged at the displayed tier price.
  - Only never-published performances without booking, scan, or seat-operation history can be deleted, and each deletion is audited as `event.delete` with the deleted performance snapshot. Published performances are archived (sale status ended) instead.
- Booking admin covers reservation list/detail, CSV export, admin refund, and manual open.
- Seat operations cover disable, reactivate, manual open, and history.
- Support operations cover operations inbox, assignment, escalation, FAQ, notice, and support content review.
- Translation operations cover source capture, draft creation, review, and publish.
- Security operations cover allowlist, permission status, user permission updates, audit, and sensitive user actions.
- Settlement operations cover summary and export datasets for entry status, no-show reservations, reservation/payment/refund summary, and accounting input.

## 4. Functional Requirements

### 4.1 Buyer Requirements

| ID | Requirement | Acceptance criteria |
| --- | --- | --- |
| BUY-01 | Browse public events | Home, genre, search, and performance detail pages load localized event data without admin access. |
| BUY-02 | Register and verify account | Email registration, required consent, profile, email verification, and phone verification can be completed before booking. |
| BUY-03 | Use social auth | Kakao, Naver, and Google login callbacks return the user to the intended auth flow and require completion when profile/consent data is missing. |
| BUY-04 | Enter queue | Buyer can enter a performance queue and receive admission state before scarce booking mutations. |
| BUY-05 | Select seats | Buyer can choose floor-aware seats, see lock state, release locks, and recover from lock expiry. |
| BUY-06 | Prepare reservation | Server validates selected seats, amount, queue admission, consent rows, account verification, and booking policy before creating pending reservation. |
| BUY-07 | Pay and confirm | Server confirms Toss payment or awaits provider webhook depending on method, then marks reservation confirmed and seats sold. |
| BUY-08 | View QR | Booking complete and reservation detail show a scannable QR image without exposing raw QR values as visible text. |
| BUY-09 | Keep QR after entry | After venue entry, reservation detail still renders the QR and separately shows entry-complete state. |
| BUY-10 | Cancel/refund | Buyer can cancel eligible reservations and view refund timeline and delayed-seat-reopen guidance. |

### 4.2 Field Requirements

| ID | Requirement | Acceptance criteria |
| --- | --- | --- |
| FIELD-01 | Scanner-only access | Scanner capability can verify and consume ticket entry but cannot access unrelated admin or finance operations. |
| FIELD-02 | Verify before consume | QR URL opens ticket context and server verification result; entry is not processed until staff confirms. |
| FIELD-03 | Duplicate prevention | Re-scanning a consumed ticket returns duplicate/already-used context instead of processing a second entry. |
| FIELD-04 | Offline pending sync | Offline attempts stay pending locally and become synced or rejected only after server sync. |
| FIELD-05 | Monitor entry health | Monitor summary shows entry KPIs and abnormal scan alerts before raw logs. |

### 4.3 Admin Requirements

| ID | Requirement | Acceptance criteria |
| --- | --- | --- |
| ADM-01 | Manage events | Operator can create, edit, review, publish, and delete performances within permission boundaries. |
| ADM-02 | Manage seat maps | Operator can upload/store SVG seat maps, assign tiers, and operate seats without changing public API contracts. |
| ADM-03 | Manage reservations | Operator can inspect bookings, export masked/raw data when permitted, refund, and manually open seats. |
| ADM-04 | Manage support content | Operator can manage inbox, FAQ, notices, escalation, and review state. |
| ADM-05 | Manage security | Admin can inspect audit/security state, allowlist entries, and user permission bundles. |
| ADM-06 | Manage settlement | Finance-capable admin explicitly selects event/showtime, KST date basis and evidence cutoff; compares original order/payment, completed/pending cancellation, remaining tickets and separate provider currencies; exports payment/ticket/provider records with scope and reason. Unqueried/failed/empty evidence remains distinct, and bank deposits/closing remain unverified without external evidence (ADR 0012). |
| ADM-07 | Manage translations | Admin can create translation sources, review drafts, and publish reviewed localized content. |

### 4.4 Platform Requirements

| ID | Requirement | Acceptance criteria |
| --- | --- | --- |
| PLAT-01 | Shared contracts | API and web use `packages/shared` Zod schemas/types for cross-boundary payloads where available. |
| PLAT-02 | Runtime flag authority | API reads booking flags from server runtime only and fails closed for buyer booking mutations. |
| PLAT-03 | Production startup safety | Production API startup fails when required frontend origin or Redis/Valkey pub/sub wiring is invalid. |
| PLAT-04 | Redacted evidence | Operational documents and logs must not expose raw credentials, cookies, QR payloads, payment identifiers, or PII-heavy rows. |
| PLAT-05 | Docs follow code | PRD and Architecture must be updated from current controllers, routes, schema, manifests, and workflow files. |

## 5. Non-Functional Requirements

### 5.1 Reliability

- PostgreSQL is the final source of truth for users, performances, reservations, payments, refunds, tickets, scan events, audit, and content state.
- Redis/Valkey is used for low-latency locking, queue, throttling, cache, and real-time pub/sub. It is not the durable source of truth for reservation completion.
- Payment confirmation uses idempotency, provider state checks, confirm locks, and compensation cancellation paths to avoid double-selling.
- Field offline sync is conflict-aware and server-authoritative.
- Production startup must fail loudly rather than silently falling back to single-instance behavior.

### 5.2 Security And Privacy

- Public routes are unauthenticated only where explicitly marked public.
- Global JWT auth and role/capability guards protect API surfaces.
- Admin capability bundles separate operator, reviewer, approver, finance, scanner, and full admin abilities.
- Raw QR payloads, full JTI values, payment identifiers, cookies, OTP values, full phone numbers, and raw customer exports must not be rendered in public UI or committed to documentation.
- Raw PII export requires an admin reason and capability.
- Social auth, email verification, and SMS verification flows must avoid leaking account existence beyond intended availability checks.

### 5.3 Performance

- Public list/search/detail surfaces should remain cacheable where the current API cache layer supports it.
- Seat lock and status reads must stay fast under ticket-open traffic.
- Queue, throttling, and prewarm controls exist to absorb launch spikes.
- SVG seat map rendering must support desktop and mobile without blocking the booking flow.
- Admin tables and exports should prioritize operational scanning and predictable filters over decorative layout.

### 5.4 Accessibility And Localization

- Booking add-on holds, QR email reminders, optional analytics, terms, privacy and marketing consent use the buyer’s language. Published art may retain its original typography. Operators can save English, Thai and Simplified Chinese captions on each detail image, and register reviewed translations of custom running times, age limits and subcategories in the event translation form. The shared entry guide is available as accessible text.
- Public UI supports `ko`, `en`, `th`, and `zh-CN`.
- Korean routes are prefixless; foreign locales use locale-prefixed routes where the routing layer applies them.
- Localized date/time/currency formatting should be used for buyer-facing flows.
- The performance period is date-only: it is shown as KST calendar dates in the Gregorian calendar for every locale. Viewer-local time conversion is only for exact instants such as showtimes, and it also uses the Gregorian calendar.
- Every explicit language change (language switcher or the suggestion banner) stores the preference (cookie, and `preferredLocale` when signed in) and does a full page navigation so the next-intl provider locale and `<html lang>` follow the new URL.
- Booking, auth, QR, legal, and field-operation copy must avoid relying on color alone.
- Critical buttons and scanner workflows must remain usable on mobile browsers.

## 6. Data Model Overview

This is a product-level overview. The implementation source of truth is `apps/api/src/database/schema/*`.

| Area | Key tables |
| --- | --- |
| Identity and auth | `users`, `social_accounts`, `refresh_tokens`, `email_verification_tokens`, `terms_agreements` |
| Consent and legal | `consent_items`, `consent_audit_logs`, `legal_content` |
| Catalog | `performances`, `venues`, `showtimes`, `castings`, `price_tiers`, `banners` |
| Venue layout and seats | `venue_layouts`, `venue_layout_floors`, `venue_layout_sections`, `venue_layout_seats`, `seat_maps`, `performance_seat_tiers`, `performance_seat_assignments` |
| Booking | `booking_policies`, `seat_inventories`, `reservations`, `reservation_seats` |
| Payment and refund | `payments`, `payment_webhook_events`, `refunds` |
| QR and field entry | `tickets`, `ticket_scan_events` |
| Admin and audit | `admin_audit_logs`, `booking_operation_audit_logs`, `admin_access_allowlist`, `seat_operation_history` |
| Support and content | `support_threads`, `support_messages`, `support_faqs`, `support_notices`, `translation_sources`, `translation_drafts` |

## 7. Release State

| Milestone | Current state |
| --- | --- |
| v1.0 MVP | Shipped on 2026-04-09. |
| v1.1 stabilization | Shipped on 2026-05-04. |
| v2.0 Fanmeet Launch | Phases 22-27 implemented and shipped through PR #82 in project state. |

Current v2.0 implementation coverage includes preflight closure, launch foundation, traffic/booking/payment core, admin operations console, cutover gates, event operations, field check-in, and settlement/export.

Automated Phase 27 evidence is green in local project artifacts. Remaining external launch evidence is tracked separately:

- Real physical phone-camera QR scan
- External operational contact sign-off
- Production/venue settlement dataset sign-off

Those items are launch/manual evidence follow-ups, not missing code paths in the current implementation.

## 8. Out Of Scope For Current Codebase

The current repo does not implement a native mobile app, separate microservices, broad marketplace loyalty programs, external accounting integration, or seat-level transfer. Those should not be described as current product behavior unless future code implements them.

Future expansion candidates should start from current contracts:

- Add public categories by extending shared genre constants and public route filtering.
- Add seat-level entitlement by expanding ticket state beyond reservation-level QR.
- Add external finance integration after settlement CSV and dashboard evidence are accepted.
- Add native clients only after web QR/field operations prove the operational workflow.


## 관심 고객·마케팅 분석 (2026-11-12 구현)

- 회원은 `/mypage/interests`에서 관심 아티스트·활동·혜택을 선택하거나 건너뛰고, 이후 수정·철회할 수 있다. 가입·이메일 인증·예매 복귀 경로를 변경하지 않는다. 별도 선택 동의 및 최근 90일 범위를 적용한다.
- 관리자는 `/admin/audience`에서 관심 태그와 공연 연결, 직접 선택과 행동 추정의 근거, 현재 마케팅 수신 동의 상태를 확인한다. 민감 속성을 추정하지 않으며 새로운 발송 기능은 포함하지 않는다.
- 홍보 소재는 정제한 UTM 조합별 관측 세션·가입·찜·결제 전환을 비교한다. 한 주문은 가장 최근의 일치 결제 시작에만 연결하고, 표본·인과 효과·광고비 측정의 한계를 표시한다.
- Google 관심사는 별도 동의한 이용자 일부의 집계로만 표시한다. 회원 프로필과 결합하지 않으며 미설정·권한·quota·빈 결과·임계값을 구분한다. 계정 생성·코드 구현과 운영 배포·수집 활성화는 별도다. [상세 계약과 연결 절차](runbooks/audience-marketing.md).
