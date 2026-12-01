# Use NOL Ticket cancellation fee policy for ticket items

Grabit applies a NOL Ticket-style cancellation policy per Ticket Item. Each Ticket Item has a 2,000 KRW Ticket Service Fee, and cancellation fees are computed per ticket even when the Buyer cancels the whole Reservation. Same-day booking cancellation before 24:00 KST is the first-priority special case; otherwise show-date rules take priority over booking-date rules.

**Policy**

| Cancellation timing | Cancellation fee |
| --- | --- |
| Booking day before 24:00 KST, within the cancellation window | No cancellation fee, and the Ticket Service Fee is refunded |
| Within 7 days after booking | None |
| 8 days after booking through 10 days before show date | `min(4,000 KRW, Ticket Item price * 10%)` |
| 9 to 7 days before show date | 10% of the ticket price |
| 6 to 3 days before show date | 20% of the ticket price |
| 2 to 1 days before show date | 30% of the ticket price |

**Consequences**

- Cancellation and refund calculations must operate per Ticket Item.
- Buyers and operators may initiate only Full Reservation Cancellation. It includes all remaining valid Ticket Items and their add-ons. Checks of a previously initiated Ticket Item Cancellation use its stored command.
- If a confirmed Reservation reaches Full Reservation Cancellation without Ticket Items, Grabit should automatically create the missing Ticket Items from the existing reservation seat and payment records before calculating the refund.
- Historical cancelled or failed Reservations are not backfilled by the buyer cancellation flow.
- Buyer cancellation confirmation must show a Cancellation Quote with the original payment amount, cancellation fees, Ticket Service Fee refundability, and final refundable amount.
- Per-Ticket Item quote amounts are stored on the Ticket Item cancellation fields, while Reservation-level quote summary is stored with the Refund request metadata so retries and webhook reconciliation have a stable anchor.
- Cancellation preview is advisory. Cancellation confirmation recalculates the authoritative request-time quote and stores that quote before provider cancellation.
- A definitively rejected virtual-account partial refund with restored rights remains one buyer request. The background worker can resume the earliest recorded quote once after verifying the original Toss escrow is purchase-confirmed and the payment is untouched. Current deadline, admissions, redeemed benefits, and separately paid add-ons are rechecked. Other rejected cases stay under operator review. An approved full refund override is a separate decision. See the [virtual-account runbook](../runbooks/toss-virtual-account.md).
- Cancellation Quote values are fixed at request time. Provider retries, asynchronous completion, and webhook reconciliation must reuse the stored quote instead of recalculating against a later date.
- When Full Reservation Cancellation leaves any policy-retained captured balance, the Reservation and target Ticket Items become cancelled while the payment record preserves provider partial-cancellation semantics instead of being treated as a full payment cancellation.
- For Full Reservation Cancellation, provider `CANCELED` or zero remaining balance is stored locally as `CANCELED`; a positive policy-retained balance may remain `PARTIAL_CANCELED` while the Reservation and all target Ticket Items are cancelled.
- Historical Ticket Item Partial Cancellation has a different local contract: while valid Ticket Items remain, the parent Reservation stays `CONFIRMED` and its payment stays `DONE`, even if Toss reports `PARTIAL_CANCELED`. The cancelled Ticket Items, revoked QR Credentials, and provider cancellation amounts carry the partial-cancellation evidence. Do not copy the provider status into the parent payment without checking this contract; QR retrieval, active-ticket manifests and active sales queries require `DONE`.
- Reconciliation must compare the cancellation scope, completed cancellation sum, provider balance, remaining Ticket Items and their credentials. Equality of provider and local status strings is not a completion condition.
- Admin cancellation defaults to the same per-Ticket Item fee policy as buyer cancellation.
- The same-day booking cancellation exception applies to default admin cancellation as well as buyer cancellation.
- Admins can use a separate Administrative Full Refund Override for cases such as company fault or show cancellation; this must be explicit rather than the default admin refund behavior.
- Administrative Full Refund Override changes refund economics only; cancelled seats still follow the normal delayed reopen policy.
- Admin refund preview and execution require the `refund.admin_refund` capability. Override flags do not bypass this capability check.
- After the Cancellation Window closes (including on and after the show date) only the Administrative Full Refund Override can cancel; the fee schedule defines no show-day rule, so default admin cancellation and Entered Ticket Override alone stay blocked (2026-10 clarification).
- Buyer cancellation and default admin cancellation do not apply to Ticket Items whose Venue Entry has already been processed.
- Admins can use a separate Administrative Entered Ticket Cancellation Override for controlled test cleanup or exceptional operations cases; this must be explicit and never buyer-facing.
- Administrative Entered Ticket Cancellation Override bypasses entered-ticket eligibility only. It does not imply Administrative Full Refund Override, and both overrides must be selected explicitly when both are needed.
- The Ticket Service Fee is not an order-level fee.
- Same-day booking cancellation before 24:00 KST is the only case currently defined to refund the Ticket Service Fee.
- The booking day used by the same-day exception and the booking-date rules is the KST date of the payment approval (`payments.paid_at`); legacy payments without it fall back to the reservation creation time (2026-10 clarification).
- A Ticket Item whose quote refunds nothing (for example a 0 KRW tier after the booking day) is cancelled locally without a provider cancellation; the captured payment keeps its provider status.
- Buyer cancellation is not allowed on the show date; the Cancellation Window ends no later than 23:59 KST on the day before the show date.
- Reservation `cancel_deadline` remains the stored API/UI contract, but new and corrected confirmed Reservations must store the Cancellation Window end instead of a rolling `showtime - 24h` deadline.
- A migration should correct existing `CONFIRMED` and still-in-payment `PENDING_PAYMENT` Reservation cancellation deadlines to the Cancellation Window end; historical `CANCELLED` and `FAILED` Reservations are not corrected by this policy migration.
- When a booking-date rule and a show-date rule both match, the show-date rule applies.
- Cancellation fee percentages and caps apply only to Ticket Item price, not to the Ticket Service Fee.
- Percentage cancellation fees are floored to integer KRW.
- Cancellation fees retained after refund are Cancellation Fee Revenue and must remain explainable per Ticket Item for settlement and support.
- For non-KRW provider charges, Full Reservation Cancellation uses the existing provider-currency partial cancellation allocation pattern. Cancellation Quotes remain KRW-facing, while provider cancel amounts are computed internally from the original provider charge snapshot.
- This policy is an end-to-end cancellation contract across API calculation, stored quote, provider cancellation, buyer UI, admin UI, shared schemas, settlement support, and tests; partial implementation is not acceptable.
- Reservation payment surfaces preserve the Original Payment Amount and show per-Ticket Item cancellation and refund effects in Cancellation History.
- Settlement exports use Ticket Item as the atomic row unit, while event-level summaries may group Ticket Items by Reservation or showtime.
