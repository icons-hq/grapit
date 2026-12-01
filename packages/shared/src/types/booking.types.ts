import type { AddonRefundReceipt, BuyerRefundSummary } from '../schemas/booking.schema';
import type { ConsentCaptureItem } from '../schemas/consent.schema';
import type { Genre, PerformanceAllowedPaymentMethod } from './performance.types';
import type {
  TicketItem,
  TicketItemCancellationPolicyCode,
  TicketItemCancellationPreview,
} from '../schemas/ticket-item.schema';

export type SeatState = 'available' | 'locked' | 'sold' | 'held' | 'disabled';

export interface SeatSelection {
  seatId: string;
  tierName: string;
  tierColor?: string;
  price: number;
  row: string;
  number: string;
}

export interface FloorAwareSeatSelection extends SeatSelection {
  floorKey: string;
  floorLabel: string;
  seatKey: string;
}

export interface QueueAdmissionContext {
  queueSessionId: string;
  admissionToken: string;
  refreshFamilyId: string;
  deviceSlotKey: string;
  admittedAt: string;
  activeUntilAt: string;
  reentryGraceUntilAt: string;
}

export type CancellationChangePolicy =
  | 'CANCEL_ONLY'
  | 'SAME_GRADE_CHANGE'
  | 'MANUAL_REOPEN_ONLY';

export interface BookingPolicy {
  allowedPaymentMethods?: PerformanceAllowedPaymentMethod[];
  maxTicketsPerOrder: number;
  cancellationChangePolicy: CancellationChangePolicy;
  sameGradeChangeEnabled: boolean;
  paymentWindowMinutes?: number;
  seatHoldMinutes?: number;
}

export type PaymentMethodType =
  | 'CARD'
  | 'VIRTUAL_ACCOUNT'
  | 'TRANSFER'
  | 'MOBILE_PHONE'
  | 'FOREIGN_EASY_PAY'
  | 'SIMPLE_PAY';

export type PaymentProvider =
  | 'CARD'
  | 'TOSS_PAY'
  | 'NAVER_PAY'
  | 'KAKAOPAY'
  | 'ALIPAY_PLUS'
  | 'TRUEMONEY'
  | 'PAYPAL';

export interface OverseasPaymentConsent {
  required: boolean;
  agreed: boolean;
  agreementVersion: string;
  agreedAt?: string | null;
  fxRateDisclaimer?: string | null;
  refundDelayNotice?: string | null;
}

export interface ProviderChargeQuote {
  currency: 'USD';
  amountMinor: number;
  amountDecimal: string;
  rate: string;
  quotedAt: string;
}

export type TicketEmailDeliveryStatus =
  | 'verification_required'
  | 'ready'
  | 'sent';

export interface TicketEmailDelivery {
  email: string;
  isEmailVerified: boolean;
  isPlaceholderEmail: boolean;
  canSend: boolean;
  status: TicketEmailDeliveryStatus;
  scheduledAt: string | null;
  lastSentAt: string | null;
}

export interface PaymentMethod {
  method: PaymentMethodType;
  provider: PaymentProvider;
  currency?: string;
  pendingUrlRequired?: boolean;
  overseasPaymentConsent?: OverseasPaymentConsent;
}

export interface LockSeatResponse {
  success: boolean;
  lockId: string;
  seatId: string;
  seatKey?: string;
  floorKey?: string;
  floorLabel?: string;
  expiresAt: number;
}

export interface UnlockAllResponse {
  unlockedSeats: string[];
}

/**
 * Payload of the `seat-update` event in the unauthenticated `showtime:{id}`
 * Socket.IO room. It never identifies who locked or bought a seat; clients
 * learn the outcome of their own lock from the lock API response.
 */
export interface SeatUpdateEvent {
  seatId: string;
  seatKey?: string;
  floorKey?: string;
  status: SeatState;
}

export interface SeatStatusResponse {
  showtimeId: string;
  seats: Record<string, SeatState>;
  /**
   * Server time (epoch ms) at which the underlying snapshot was read. It can
   * be up to about 1s old; a seat-update event received after this instant is
   * newer than the snapshot for that seat. Optional for older servers.
   */
  generatedAt?: number;
}

export type ReservationStatus =
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'CANCELLED'
  | 'FAILED';

export type PaymentStatus =
  | 'READY'
  | 'IN_PROGRESS'
  | 'DONE'
  | 'PARTIAL_CANCELED'
  | 'CANCELED'
  | 'ABORTED'
  | 'EXPIRED';

export type RefundTimelineState =
  | 'REQUESTED'
  | 'SENT_TO_PG'
  | 'PROCESSING_AT_PG'
  | 'COMPLETED'
  | 'FAILED';

export interface RefundTimeline {
  accountCorrection?: { requestId: string; refundableAmount: number };
  operatorReview?: { lastAttemptAt: string; refundableAmount: number };
  currentState: RefundTimelineState;
  requestedAt: string;
  sentToPgAt?: string | null;
  processedAtPgAt?: string | null;
  completedAt?: string | null;
  failedAt?: string | null;
  expectedDepositAt?: string | null;
  customerServiceCtaVisible: boolean;
}

export type CancellationQuoteItem = TicketItemCancellationPreview;

export interface CancellationQuote {
  originalPaymentAmount: number;
  ticketSubtotal: number;
  addonSubtotal?: number;
  ticketServiceFeeTotal: number;
  cancellationFeeTotal: number;
  serviceFeeRefundTotal: number;
  refundableAmount: number;
  policyCodes: TicketItemCancellationPolicyCode[];
  items: CancellationQuoteItem[];
}

export interface RefundPreviewResponse {
  buyerSummary?: BuyerRefundSummary;
  reservationId: string;
  reservationNumber: string;
  paymentKey: string;
  refundableAmount: number;
  canRequestRefund: boolean;
  cancelledSeatHoldWindowMinutes: {
    min: number;
    max: number;
  };
  refundTimeline: RefundTimeline | null;
  cancellationQuote: CancellationQuote | null;
  providerRefund?: { currency: 'KRW' | 'USD'; amountMinor: number; amountDecimal: string } | null;
  blockedReason?: string | null;
  /**
   * Admin preview only: the PG payment could not be queried. The refund is blocked (fail closed) until
   * the operator re-checks the preview; the request answers 503 in the same case.
   */
  providerCheckUnavailable?: boolean;
  /**
   * Admin preview only: a failed refund whose tickets are still revoked can be reconciled by requesting
   * the admin refund again. `cancellationQuote` is the stored quote of that attempt; `canRequestRefund`
   * stays false because no new refund starts.
   */
  adminRecoveryAvailable?: boolean;
  /** Admin preview only: the recorded failure of the refund offered for recovery. */
  adminRecoveryReason?: string | null;
}

export interface TicketItemRefundPreviewResponse extends RefundPreviewResponse {
  selectedTicketItemId: string;
  remainingTicketItemIds: string[];
}

export interface CancellationExpectation {
  expectedBuyerQuoteVersion?: string;
  expectedRefundableAmount: number;
  expectedProviderRefundAmountMinor?: number;
}

/**
 * Result of an admin refund request.
 * - completed: the PG cancel finished and the reservation was cancelled.
 * - processing: the PG has not confirmed yet (sent/processing, automatic retry).
 * - rights_restored: the PG rejected the cancel; tickets and payment stay valid.
 * - failed: the refund was recorded as failed and needs manual follow-up.
 */
export type AdminRefundOutcome = 'completed' | 'processing' | 'rights_restored' | 'failed';

export interface AdminRefundResult {
  outcome: AdminRefundOutcome;
  message: string;
  currentState: RefundTimelineState | null;
  idempotent: boolean;
  retryEnqueued: boolean;
  refundableAmount: number;
  refundTimeline: RefundTimeline | null;
  providerRefund: RefundPreviewResponse['providerRefund'];
}

export type CancelledSeatHoldStatus = 'HELD' | 'RELEASED' | 'MANUAL_OPENED';

export interface CancelledSeatHold {
  status: CancelledSeatHoldStatus;
  releaseJobId?: string | null;
  releaseAt?: string | null;
  releaseWindowMinutes: {
    min: number;
    max: number;
  };
  manualOverrideAllowed: boolean;
}

export type QrTicketStatus = 'ACTIVE' | 'REVOKED' | 'USED' | 'EXPIRED';
export type QrTicketEntryStatus = 'NOT_ENTERED' | 'ENTERED';

export interface QrTicketSeatIdentity {
  seatId: string;
  seatKey: string;
  floorKey: string;
  floorLabel: string;
  row: string;
  number: string;
  tierName: string;
}

export interface QrTicket {
  id?: string;
  ticketItemId?: string | null;
  seatIdentity?: QrTicketSeatIdentity;
  token: string;
  jti: string;
  status: QrTicketStatus;
  entryStatus?: QrTicketEntryStatus;
  enteredAt?: string | null;
  issuedAt: string;
  emailScheduledAt?: string | null;
  emailedAt?: string | null;
}

export type WalletRecoveryState = 'checking' | 'finalizing' | 'paid' | 'expired' | 'ended' | 'buyer_closed' | 'refund_pending' | 'refunded';

export interface ReservationListItem {
  refundAccountRequired?: boolean;
  walletState?: WalletRecoveryState | null;
  id: string;
  reservationNumber: string;
  status: ReservationStatus;
  /** True for a confirmed reservation with a completed seat cancellation. */
  isPartiallyCancelled?: boolean;
  performanceTitle: string;
  posterUrl: string | null;
  showDateTime: string;
  venue: string;
  seats: FloorAwareSeatSelection[];
  totalAmount: number;
  createdAt: string;
}

export interface ReservationDetail extends ReservationListItem {
  walletReview?: {
    checkedAt: string | null;
    nextCheckAt: string | null;
    supportOpened: boolean;
    chargeReported: boolean;
    canCloseAndRebook?: boolean;
  };
  addonTicketItemId?: string;
  addonParentReservationId?: string;
  ticketRefundAmount?: number | null;
  addonRefundReceipts?: AddonRefundReceipt[];
  ticketAddonAccess?: { ticketItemId: string; hasOrders: boolean }[];
  addons?: import('../schemas/booking-addon.schema').BookingAddonChoice[];
  performanceId?: string;
  /** Booked performance's genre; lets buyer screens target genre-specific content without another catalog read. */
  performanceGenre?: Genre;
  showtimeId?: string;
  tossOrderId?: string | null;
  checkoutPaymentMethod?: PaymentMethod | null;
  checkoutStartedAt?: string | null;
  providerChargeQuote?: ProviderChargeQuote;
  paymentMethod: string | null;
  paidAt: string | null;
  cancelDeadline: string;
  cancelledAt: string | null;
  cancelReason: string | null;
  paymentKey: string | null;
  paymentInfo: PaymentInfo | null;
  queueAdmission: QueueAdmissionContext;
  paymentDeadlineAt: string;
  bookingPolicy: BookingPolicy;
  refundTimeline: RefundTimeline | null;
  cancelledSeatHold: CancelledSeatHold | null;
  refundProviderAmount?: RefundPreviewResponse['providerRefund'];
  cancellationRecovery?: { kind: 'reservation' } | { kind: 'ticket'; ticketItemId: string } | null;
  qrTicket: QrTicket;
  ticketEmailDelivery: TicketEmailDelivery;
  paymentFailureDiagnostic: PaymentFailureDiagnostic | null;
  ticketItems: TicketItem[];
}

export interface PaymentInfo {
  virtualAccount?: { bankCode: string; accountNumber: string; dueDate: string; verifyingUntil?: string; reviewRequired?: boolean };
  paymentKey: string;
  method: string;
  amount: number;
  status: PaymentStatus;
  paidAt: string | null;
  paymentDeadlineAt?: string | null;
  paymentMethod?: PaymentMethod;
  providerChargeQuote?: ProviderChargeQuote;
}

export interface BookingStats {
  walletRecovery?: {
    delayedOrders: number; expiredGroups: number; retriedGroups: number; rebookedGroups: number;
    expiredOrders: number; beforeSdk: number; sdkDismissed: number; sdkRejected: number; branchUnknown: number;
  };
  totalBookings: number;
  totalRevenue: number;
  cancelRate: number;
  soldCount: number;
  pendingPaymentCount: number;
  paymentProcessingCount: number;
  failedCount: number;
  expiredPaymentCount: number;
  abortedPaymentCount: number;
  localDeadlineExpiredCount: number;
  providerExpiredCount: number;
  providerAbortedCount: number;
  buyerCancelledBeforeConfirmCount: number;
  unreconciledProviderExpiredCount: number;
  compensatedCancelCount: number;
  otherPaymentFailureCount: number;
  cancelProcessingCount: number;
  cancelledCount: number;
  partialCancelledCount: number;
  completedRevenue: number;
}

export interface AdminBookingTierStats {
  tierName: string;
  price: number;
  soldSeats: number;
  activeRevenue: number;
  averageTicketAmount: number;
  cancelProcessingSeats: number;
  cancelledSeats: number;
  enteredSeats: number;
  totalSeats: number | null;
  remainingSeats: number | null;
  sellThroughRate: number | null;
}

export type AdminBookingFunnelStatus =
  | 'SOLD'
  | 'PAYMENT_PENDING'
  | 'PAYMENT_PROCESSING'
  | 'PAYMENT_FAILED'
  | 'CANCEL_PROCESSING'
  | 'CANCELLED'
  | 'PARTIAL_CANCELLED';

export interface AdminTicketStatusCounts {
  ACTIVE: number;
  CANCELLATION_PENDING: number;
  CANCELLED: number;
  EXPIRED: number;
}

export interface PaymentFailureDiagnostic {
  kind: string;
  code: string;
  message: string;
  source: string;
  recordedAt: string;
  providerCheckStatus: string;
  providerCheckedAt: string | null;
  providerCheckMessage: string | null;
}

export interface PaymentMethodAttribution {
  label: string;
  method: string | null;
  provider: string | null;
  currency: string | null;
  source: string;
}

export type PaymentFailureBucket =
  | 'local_deadline_expired'
  | 'provider_expired'
  | 'provider_aborted'
  | 'buyer_cancelled_before_confirm'
  | 'unreconciled_provider_expired'
  | 'compensated_cancel'
  | 'other';

export interface AdminBookingListItem {
  id: string;
  reservationNumber: string;
  tossOrderId: string | null;
  userName: string;
  userEmail: string;
  userCountry: string;
  performanceTitle: string;
  showDateTime: string;
  seats: FloorAwareSeatSelection[];
  totalAmount: number;
  status: ReservationStatus;
  funnelStatus: AdminBookingFunnelStatus;
  paymentStatus: PaymentStatus | null;
  paymentMethod: string | null;
  paymentFailureBucket: PaymentFailureBucket | null;
  paymentFailureDiagnostic: PaymentFailureDiagnostic | null;
  paymentMethodAttribution: PaymentMethodAttribution;
  ticketStatusCounts: AdminTicketStatusCounts;
  createdAt: string;
}

export interface AdminBookingListResponse {
  bookings: AdminBookingListItem[];
  stats: BookingStats;
  tierStats: AdminBookingTierStats[];
  total: number;
}

export type AdminTicketItemStatus =
  | 'ACTIVE'
  | 'CANCELLATION_PENDING'
  | 'CANCELLED'
  | 'EXPIRED';

export type AdminTicketItemAdmissionState = 'NOT_ENTERED' | 'ENTERED';

export type AdminTicketItemReopenState =
  | 'NOT_REQUIRED'
  | 'HELD_CANCELLED'
  | 'AVAILABLE'
  | 'MANUAL_OPENED';

export interface AdminTicketItem extends FloorAwareSeatSelection {
  id: string;
  reservationId: string;
  paymentId: string;
  showtimeId: string;
  serviceFee: number;
  status: AdminTicketItemStatus;
  admissionState: AdminTicketItemAdmissionState;
  enteredAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancellationFee: number;
  serviceFeeRefund: number;
  refundableAmount: number;
  reopenState: AdminTicketItemReopenState;
  reopenHoldUntil: string | null;
}

export interface AdminBookingDetail extends AdminBookingListItem {
  userPhone: string;
  paymentAttemptedAt: string | null;
  paymentCompletedAt: string | null;
  paymentInfo: PaymentInfo | null;
  ticketItems: AdminTicketItem[];
}

export interface AdminBookingSupportEvidence {
  generatedAt: string;
  originalOrderAmount: number;
  provider: {
    currency: string;
    originalAmountMinor: number | null;
    storedStatus: string;
    approvedAt: string | null;
    checkedAt: string | null;
    checkStatus: string | null;
  } | null;
  refundTimeline: RefundTimeline | null;
  refundProviderAmount: RefundPreviewResponse['providerRefund'];
  rights: {
    seatStatesKnown: boolean;
    activeSeats: number;
    cancelledSeats: number;
    pendingSeats: number;
    enteredSeats: number;
    benefits: Array<{ id: string; seat: string; name: string; state: string; redeemedAt: string | null }>;
  };
  delivery: {
    scheduledAt: string | null;
    lastSentAt: string | null;
    inboxReceipt: 'unverified';
    history: Array<{ id: string; seat: string; credentialStatus: string; scheduledAt: string | null; sentAt: string | null }>;
  };
}

export interface PrepareReservationRequest {
  /** Set by the ticket-holder checkout route, never by the ordinary seat checkout. */
  addonTicketItemId?: string;
  addons?: import('../schemas/booking-addon.schema').BookingAddonSelection[];
  orderId: string;
  showtimeId: string;
  seats: FloorAwareSeatSelection[];
  amount: number;
  consentItems: Array<ConsentCaptureItem & { sourceFlow: 'booking' }>;
  queueAdmission: QueueAdmissionContext;
  paymentDeadlineAt: string;
  bookingPolicy: BookingPolicy;
  paymentMethod: PaymentMethod;
}

export interface PrepareReservationResponse {
  reservationId: string;
  orderId: string;
  queueAdmission: QueueAdmissionContext;
  paymentDeadlineAt: string;
  bookingPolicy: BookingPolicy;
  paymentMethod: PaymentMethod;
  providerChargeQuote?: ProviderChargeQuote;
  checkoutEnabled?: boolean;
  disabledReason?: string;
}

export type ConfirmPaymentRequest = {
  paymentKey: string;
  orderId: string;
  amount: number;
  provider?: never;
  providerChargeAmount?: never;
} | {
  paymentKey: string;
  orderId: string;
  provider: 'PAYPAL';
  providerChargeAmount: string;
  amount?: never;
} | {
  paymentKey: string;
  orderId: string;
  provider: 'OVERSEAS_CARD';
  providerChargeAmount: string;
  amount?: never;
} | {
  paymentKey: string;
  orderId: string;
  provider: 'OVERSEAS_CARD';
  amount: number;
  providerChargeAmount?: never;
};

export interface CancelReservationRequest {
  reason: string;
}

export interface CancelTicketItemRequest {
  reason: string;
}

/**
 * Body of `POST /api/v1/admin/bookings/:id/refund` (validated by `adminRefundSchema`). The expected
 * amounts are the ones the operator confirmed in the preview; a recovery of a failed refund omits them.
 */
export interface AdminRefundRequest extends Partial<CancellationExpectation> {
  reason: string;
  fullRefundOverride?: boolean;
  enteredTicketOverride?: boolean;
  confirmedPartialRefundAttemptAt?: string;
}
