# Ticket Cancellation Reconciliation Runbook

Use this for a full-reservation refund that differs from the provider record, or a historical seat cancellation that still needs reconciliation.

## Scope

- `ticket_items.status = 'cancellation_pending'`
- reservations with some `ticket_items.status = 'cancelled'` and reservation `status = 'CONFIRMED'`
- Toss cancellation completed but Grabit state did not finalize
- Grabit ticket item marked pending but Toss cancellation failed or was never accepted

The former per-seat cancellation and preview endpoints return HTTP 410. The wallet can check a previously accepted seat cancellation via `POST /api/v1/reservations/:id/ticket-items/:ticketItemId/cancellation-status`. This operation reconciles the stored command under the original idempotency key. New full-booking cancellations also cover any remaining valid seats on a historically partially cancelled booking.

## Read-Only Triage

1. Search by reservation number in admin.
2. Record reservation id, payment id, payment key presence, reservation status, payment status, and ticket item statuses.
3. Check Toss payment cancellation history by payment key in Toss dashboard.
4. Compare the cancellation scope, completed cancellation sum, provider balance and remaining Ticket Items with Grabit state. Provider and local status names need not match.
5. Do not issue a second cancellation until Toss cancellation history is understood.

## Matching a Toss cancellation

Check the original payment with the credential for its merchant. Compare the payment key, order ID,
charge currency, original charge and remaining balance with the frozen command. A completed refund needs
a unique completed cancellation for the expected amount. The transaction key identifies the individual
cancellation. Asynchronous wallet cancellations also carry a merchant-generated request ID. A pending
or aborted cancellation is never evidence of a completed refund.
[Toss Payment and cancellation objects](https://docs.tosspayments.com/reference) ·
[Toss webhook events](https://docs.tosspayments.com/reference/using-api/webhook-events)

Grabit sends a short ASCII reference for each new refund and keeps the customer's reason in Grabit.
When the cancel response is received, Grabit binds the returned transaction to the command after
checking the before/after balance in provider currency. A later lookup can contain other transactions.
For older commands where Toss changed the human-readable text, the complete bracketed UUID must
match the attempt in the stored idempotency key. A matching amount or a fragment of a reason is
insufficient to attribute that refund.

To correct a previously failed refund, re-read the original payment and replay the verified result
through the payment cancellation finalizer using its stored quote. Keep earlier webhook results as
audit history. Read back the buyer's reservation detail, refund timeline, ticket items, QR validity,
benefit states and the release job for each newly held seat. A separately charged add-on has its own
payment and refund record.

## Resolution Rules

- If any Ticket Item remains `cancellation_pending`, do not start Full Reservation Cancellation for that reservation until the pending item is manually reconciled.
- If Toss has no successful cancellation and Grabit is pending, restore the ticket item to active only after confirming the customer should keep the ticket.
- Before restoring, confirm the pending item has no other active QR credential: `SELECT id, issued_at FROM tickets WHERE ticket_item_id = '<ticket_item_id>' AND status = 'active'`. Self-healing issuance now re-checks Ticket Item status under the reservation lock, but rows created before 2026-10 could hold one. If a row is returned, restoring the revoked credential fails on `idx_tickets_ticket_item_active`; revoke the extra row in the same reviewed transaction first and keep before/after evidence.
- If Toss has a successful partial cancellation and Grabit is pending, finalize only the matching ticket item. If active Ticket Items remain, preserve parent `reservation=CONFIRMED` and `payment=DONE`; `PARTIAL_CANCELED` at the provider does not by itself justify changing the local parent payment.
- A Full Reservation Cancellation retaining cancellation/service fees is different: the Reservation and all Ticket Items are cancelled, while local payment may be `PARTIAL_CANCELED` with the retained provider balance. Validate against the stored Cancellation Quote.
- If Toss has full payment cancellation, finalize full reservation cancellation.
- For `AWAITING_POLICY_REFUND`, check the original quote, merchant scope, currency, Toss balance, pending cancel entries and next scheduled attempt. The buyer has already requested cancellation. Keep the quoted amount and idempotency key on retry.
- Toss reports `isPartialCancelable=false` for overseas cards because card-specific eligibility is unavailable. For a USD payment on the overseas-card merchant, submit the quoted partial amount even during acquisition once the payment and remaining balance match the stored command. The cancel response and subsequent payment lookup determine the outcome. A previously deferred refund follows the same rule on its next worker attempt. Other merchant scopes retain their eligibility checks.
- An escrow payment can be partially cancelled only after purchase confirmation. For a rejected domestic virtual-account refund destination, see [buyer account correction](toss-virtual-account.md#구매자의-환불계좌-정정). The worker verifies the original charge and balance before asking the buyer to correct the account. A new command uses the original quote and a fresh idempotency key. Network errors and uncertain provider outcomes stay on their existing reconciliation path.
- If Toss explicitly rejected a cancel POST, check the recorded rejection, provider balance and rights restoration before taking further action.

## Safety

- Never bulk update all pending rows.
- Never trust reservation number as Toss order id.
- Never expose payment key, secret key, cookies, or authorization headers in support replies.
- Capture before and after state for each reservation.

## Seat ownership and refund timing (2026-09 relaunch)

- Finalize only the reviewed reservation/payment. A historical reservation's seat list does not prove ownership of shared `seat_inventories` rows.
- Every reopen must preserve other `active` / `cancellation_pending` Ticket Items on the same showtime and seat key, including manual recovery SQL. Use the [relaunch ownership and preflight procedure](show-relaunch-reliability.md#수동-취소재고-복구-보호).
- Cancellation confirmation means the PG accepted/completed the cancellation. It does not prove a bank deposit or card-statement adjustment. Historical locally generated `expected_deposit_at` values are not issuer promises; the API now omits them.
- For a buyer asking why only one refund is visible, compare the ticket and each separately purchased add-on against their own Toss cancellation transactions. The immediate API response can finalize a card cancellation before its `PAYMENT_STATUS_CHANGED` webhook arrives. The buyer receipt tracks each payment separately and shows a completed total once every payment is cancelled. The receipt explains posting per completed payment. Domestic cards usually take 3–4 business days after capture or a partial cancellation. Debit refunds for a later or partial cancellation may take 2–5 business days to appear in the linked account. Bank transfers return to the original account immediately for Quick Transfer and in about 2–3 business days for BankPay. Virtual account refunds normally post to the registered refund account two business days after the request, or up to nine business days for additional transaction checks. [Toss cancellation timing](https://docs.tosspayments.com/guides/v2/cancel-payment) · [Toss credit and debit card refunds](https://docs.tosspayments.com/resources/glossary/card-payment) · [Toss bank transfer timing](https://docs.tosspayments.com/resources/glossary/transfer-payment) · [Toss webhook events](https://docs.tosspayments.com/reference/using-api/webhook-events)
- A late cancellation event racing with issuance must retry through the full cancellation finalizer; updating payment status alone is insufficient to revoke tickets, QR credentials and benefits.

## Historical state repair and correction (2026-09-18)

Girl Rules의 저장된 승인/취소 결제 1,190건을 PG 원거래와 읽기 전용으로 대조했다. 원거래 금액 차이는 없었다. 상태명 차이 55건 중 47건은 PG `PARTIAL_CANCELED`·잔액 0과 내부 `CANCELED`의 정상적인 표현 차이였다. 남은 8건 중 4건도 활성 티켓이 남은 부분 티켓 취소로, 내부 `DONE` 유지가 정상이다. 실제 전액취소 미수렴은 4결제·4예매였다.

최초 실행은 활성 티켓이 남은 4건까지 `PARTIAL_CANCELED`로 변경하는 오류가 있었다. 티켓·QR·재고 등 원본 행의 hash는 보존됐지만, 부모 payment의 상태를 사용하는 QR·명단·매출 조회에서 활성 7티켓·2,254,000원이 제외됐다. 단순 status 문자열 대조와 행 보존만으로는 조회 계약을 검증하지 못한 사례다.

12:22 KST, 최초 실행의 정확한 4개 reference만 allowlist로 고정했다. 새 PG GET으로 identity·통화·완료 취소액·잔액을 재검증하고, 검토 hash `a4f28766b487aa0dbd25b4691e641278c17d3e422558284a782f7bc2ede71412`가 일치할 때 4행의 `payments.status`만 `DONE`으로 복원했다. 예약 전체, 대상 결제의 나머지 필드, 비대상 결제, 티켓·QR·재고·특전·수령·환불 hash가 모두 보존됐다. 전액취소 4결제·4예매와 기본 특전 13개 복구는 유지했다.

복원 후 읽기 전용 집계는 `CONFIRMED`/`DONE` 활성 711티켓·199,462,000원이다. 부분 취소 finalizer부터 남은 QR 조회·구매자 명단·관리자 및 정산 매출까지 실제 PostgreSQL 통합 회귀로 검증한다. 원본 실행 증거는 지우거나 덮어쓰지 않고 정정 증거를 별도 보관한다. 추가 결제·취소·환불 API 호출은 없다.

이 이력은 다른 데이터에 적용할 포괄 SQL이 아니다. 이후 복구에는 해당 원거래·취소 범위·보호 권리·변경 행 수와 수정 후 실제 조회 흐름을 개별 검토한다.

[정정 실행 증거](https://console.cloud.google.com/storage/browser/grapit-ops-evidence-491806/2026-09-18-partial-cancellation-correction?project=grapit-491806): 최초 실행 증거는 보존하며 이 정정 이력이 최종 상태 해석의 기준이다.

## Refund retry, recovery and held seats (2026-10)

Ambiguous provider answers (Toss 5xx codes, `FORBIDDEN_CONSECUTIVE_REQUEST`, unknown codes, non-JSON gateway pages) no longer end a refund. The refund stays `sent_to_pg`/`processing_at_pg` and the same frozen command (same idempotency key and reason) is retried with a long backoff until the 15-day provider idempotency window closes. After three unresolved attempts it shows the customer-service CTA and `provider_metadata.manualReviewRequired = true`. A provider-accepted asynchronous cancel that is still `IN_PROGRESS` is polled without raising them.

Read-only triage queries:

```sql
-- Refunds still being retried or needing review, oldest first.
SELECT id, reservation_id, status, retry_count, result_code,
       provider_metadata->'refundCancelRetry'->>'nextAttemptAt' AS next_attempt_at,
       provider_metadata->>'manualReviewRequired' AS manual_review,
       provider_metadata->>'manualReviewReason' AS manual_review_reason
FROM refunds
WHERE status IN ('requested', 'sent_to_pg', 'processing_at_pg', 'failed')
  AND provider_metadata->>'rightsRestoredAt' IS NULL
ORDER BY requested_at;

-- Quote-less provider cancellations (for example a Toss console cancel) whose provider amount differs from the
-- remaining items' price + service fee, or could not be verified.
SELECT id, reservation_id, provider_metadata->'quotelessCancellationReconciliation' AS reconciliation
FROM payments
WHERE provider_metadata ? 'quotelessCancellationReconciliation';

-- Cancelled seats still held after their hold expired (the recovery sweep releases them).
SELECT showtime_id, seat_key, reopen_job_id, reopen_hold_until
FROM seat_inventories
WHERE status = 'held_cancelled' AND reopen_hold_until < now() - interval '15 minutes';
```

`failed` refunds with rights still revoked, by `result_code` (also in `manualReviewReason`):

- `REFUND_RETRY_WINDOW_EXPIRED`: the 15-day provider idempotency window closed while the PG balance still matched the frozen ledger. No money moved for this command; recover it in admin (below), which restores the rights and asks for a freshly quoted refund.
- `BALANCE_RECONCILIATION_REQUIRED`: the PG balance is lower than the frozen ledger (an unknown cancellation), or a legacy refund without a frozen ledger cannot be proven untouched (window closed or provider-aborted cancel). Compare the Toss cancellation history first.
- `CANCEL_COMMAND_UNAVAILABLE`: a legacy refund whose cancel command cannot be rebuilt. Reconcile manually.
- `RETRY_EXHAUSTED` (legacy three-attempt budget) and other provider codes: recover it in admin (below).

Recovery rules:

- A non-terminal refund without a live retry job is re-driven automatically by the background sweep (10 minutes after its `nextAttemptAt`, or 20 minutes after the last update when no schedule was recorded). No manual action is needed while the provider is down. The sweep pushes each row it takes 30 minutes ahead first, so a row it cannot move is retried later instead of blocking the batch. A legacy refund without a frozen command whose command cannot be rebuilt becomes `failed` with `CANCEL_COMMAND_UNAVAILABLE` (rights stay revoked); reconcile it manually.
- A `failed` refund whose rights are still revoked (no `rightsRestoredAt`, for example a legacy `RETRY_EXHAUSTED` or `REFUND_RETRY_WINDOW_EXPIRED`) is recovered in admin with the `refund.admin_refund` capability: open the booking detail, press **환불 처리** and enter a reason. The preview shows "이전 환불 재조정" with the stored refund amount and the recorded failure (fee overrides are hidden because the stored quote is reused); press **환불 확인**. The recovery request also sends that stored amount as the expected amount. If another tab or operator restored the rights in the meantime, the request is handled as a new refund quoted now, and when that quote differs from the stored amount on screen it stops with 409 ("환불 금액이 변경되었습니다…") before any QR is revoked or the PG is called; reload the preview and decide on the new amount as below. If the preview shows a manual-reconciliation message instead (stored quote, ledger or command missing, or ticket items no longer `cancellation_pending`), reconcile in the Toss dashboard first. A refund still `requested`/`sent_to_pg`/`processing_at_pg` cannot be recovered from the form; wait for the retry or the sweep. The API first queries the provider (503 "결제사 결제 상태를 확인하지 못했습니다…" if it cannot; nothing changes, retry later):
  - matching completed cancel: finalized without another POST;
  - untouched balance inside the 15-day window: the same frozen command is resent;
  - untouched balance after the window, or a provider-aborted async cancel: rights are restored and the request stops with 409 ("환불 미리보기를 다시 확인한 뒤 환불을 요청해주세요"). The form reloads the preview with the recalculated amount (the fee schedule may have moved on since the original request). Before pressing **환불 확인** again:
    - compare it with the original quote: `provider_metadata->'cancellationQuote'` of the restored refund (after the next request it moves to `provider_metadata->'previousAttempts'`, one entry per earlier attempt with its `cancellationQuote`);
    - if the delay was caused by Grabit or the PG (for example a provider outage), not by the buyer, decide whether to use the Administrative Full Refund Override (수수료 없이 전액 환불). The override refunds ticket price and service fee in full, which can exceed the original quote, so record the decision in the reason;
    - after the Cancellation Window (`cancel_deadline`) a default admin refund is blocked, so only the override can refund; add Entered Ticket Override for entered tickets.
  - provider balance higher than the frozen ledger: rights are restored without a POST;
  - provider balance lower than the frozen ledger (unknown cancellation) or ticket items no longer `cancellation_pending`: the API refuses with 409. Reconcile in the Toss dashboard first.
- A new admin refund needs the PG: if the provider payment cannot be queried, the preview shows an amber "결제사 결제 상태를 확인하지 못했습니다" warning with **다시 조회** and the request answers 503 without revoking any ticket. Press **다시 조회** once the PG answers. A network error without a server answer is shown as "환불 요청 결과를 확인하지 못했습니다…"; check the refund state in the booking detail before retrying.
- After a seat-level cancellation, refund the remaining balance through the app (admin refund), not the Toss console. A console cancel is reconciled by webhook only for still-valid Ticket Items; earlier seat cancellations keep their own fee and refund, and the console amount is reconciled automatically when it can be: with one remaining item the item records the provider amount as its refund (`ATTRIBUTED`); with several items, or a non-KRW payment, the payment carries `quotelessCancellationReconciliation` (`UNATTRIBUTED`/`UNVERIFIED`) and finance must attribute the difference using the query above.
- Held seats whose release job never ran (pg-boss unavailable, crash, `JOB_ENQUEUE_FAILED`) are released by the background sweep 15 minutes after their hold expires, with the same ownership and showtime guards as the release worker. Seats within 5 minutes of showtime stay held. Manual open is still available for cancelled reservations.
- After the Cancellation Window only the Administrative Full Refund Override can refund (show cancellation, company fault). Add Entered Ticket Override for entered tickets.
