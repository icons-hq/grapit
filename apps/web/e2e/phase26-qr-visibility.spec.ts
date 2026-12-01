import { expect, test, type Page, type Route } from '@playwright/test';
import {
  buildQrCheckInUrlPattern,
  getQrCheckInUrlsForVisibleTextGuard,
} from './helpers/qr-origin';

const rawPaymentKey = 'phase26-raw-payment-key-should-not-render';
const rawQrToken = 'phase26-raw-qr-token-should-not-render';
const rawQrJti = 'phase26-qr-jti-1234567890';
const maskedQrJti = 'phase26...7890';
const rawJwtPayload = '"jti":"phase26-qr-jti-1234567890"';
const qrCheckInUrlPattern = buildQrCheckInUrlPattern(rawQrToken);
const qrCheckInUrlsForVisibleTextGuard = getQrCheckInUrlsForVisibleTextGuard(rawQrToken);

function createReservationDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'phase26-qr-reservation',
    reservationNumber: 'GRP-26-QR-0001',
    status: 'CONFIRMED',
    performanceTitle: 'Phase 26 QR Visibility Performance',
    posterUrl: null,
    showDateTime: '2026-07-18T10:00:00.000Z',
    venue: 'Phase 26 QR Venue',
    seats: [
      {
        seatId: 'A-1',
        tierName: 'VIP',
        price: 77000,
        row: 'A',
        number: '1',
        floorKey: '1F',
        floorLabel: '1층',
        seatKey: '1F:A-1',
      },
    ],
    totalAmount: 77000,
    createdAt: '2026-05-20T06:00:00.000Z',
    paymentMethod: 'CARD',
    paidAt: '2026-05-20T06:01:00.000Z',
    cancelDeadline: '2026-07-15T14:00:00.000Z',
    cancelledAt: null,
    cancelReason: null,
    paymentKey: rawPaymentKey,
    queueAdmission: {
      queueSessionId: 'queue-phase26-qr',
      admissionToken: 'admission-phase26-qr',
      refreshFamilyId: 'family-phase26-qr',
      deviceSlotKey: 'device-phase26-qr',
      admittedAt: '2026-05-20T05:55:00.000Z',
      activeUntilAt: '2026-05-20T06:10:00.000Z',
      reentryGraceUntilAt: '2026-05-20T06:12:00.000Z',
    },
    paymentDeadlineAt: '2026-05-20T06:08:00.000Z',
    bookingPolicy: {
      maxTicketsPerOrder: 1,
      cancellationChangePolicy: 'CANCEL_ONLY',
      sameGradeChangeEnabled: false,
      paymentWindowMinutes: 7,
      seatHoldMinutes: 10,
    },
    refundTimeline: {
      currentState: 'COMPLETED',
      requestedAt: '2026-05-20T06:01:00.000Z',
      customerServiceCtaVisible: false,
    },
    cancelledSeatHold: null,
    qrTicket: {
      token: rawQrToken,
      jti: rawQrJti,
      status: 'ACTIVE',
      entryStatus: 'NOT_ENTERED',
      issuedAt: '2026-05-20T06:02:00.000Z',
      emailScheduledAt: '2026-07-17T10:00:00.000Z',
      emailedAt: null,
    },
    ticketItems: [
      {
        id: '00000000-0000-4000-8000-000000000261',
        reservationId: '00000000-0000-4000-8000-000000000262',
        paymentId: '00000000-0000-4000-8000-000000000263',
        showtimeId: '00000000-0000-4000-8000-000000000264',
        seatId: 'A-1',
        seatKey: '1F:A-1',
        floorKey: '1F',
        floorLabel: '1층',
        row: 'A',
        number: '1',
        tierName: 'VIP',
        price: 77000,
        serviceFee: 0,
        status: 'ACTIVE',
        admissionState: 'NOT_ENTERED',
        enteredAt: null,
        qrCredential: {
          id: '00000000-0000-4000-8000-000000000265',
          token: rawQrToken,
          jti: rawQrJti,
          status: 'ACTIVE',
          issuedAt: '2026-05-20T06:02:00.000Z',
        },
        cancellation: null,
      },
    ],
    ticketEmailDelivery: {
      email: 'phase26-buyer@example.com',
      isEmailVerified: true,
      isPlaceholderEmail: false,
      canSend: true,
      status: 'ready',
      scheduledAt: '2026-07-17T10:00:00.000Z',
      lastSentAt: null,
    },
    ...overrides,
  };
}

async function enableBooking(page: Page) {
  await page.route('**/api/runtime-flags', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ bookingEnabled: true }),
    });
  });
}

async function mockAuthenticatedSession(page: Page) {
  await page.route('**/api/v1/auth/refresh', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accessToken: 'phase26-qr-access-token' }),
    });
  });

  await page.route('**/api/v1/users/me', async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'phase26-user-id',
        email: 'admin@grabit.test',
        name: 'Phase26 QR Tester',
        role: 'user',
        phone: '+821000000000',
        isEmailVerified: true,
        isPhoneVerified: true,
      }),
    });
  });
}

async function expectNoRawSecrets(page: Page) {
  await expect(page.getByText(rawPaymentKey, { exact: true })).toHaveCount(0);
  await expect(page.getByText(rawQrToken, { exact: true })).toHaveCount(0);
  await expect(page.getByText(rawQrJti, { exact: true })).toHaveCount(0);
  await expect(page.getByText(rawJwtPayload, { exact: true })).toHaveCount(0);
  for (const qrCheckInUrl of qrCheckInUrlsForVisibleTextGuard) {
    await expect(page.getByText(qrCheckInUrl, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByText(maskedQrJti, { exact: true })).toHaveCount(0);
  await expect(page.getByText('티켓 ID', { exact: true })).toHaveCount(0);
}

test.describe('phase26 QR visibility', () => {
  test('wallet list and detail show an unissued charge reversal without a ticket or another payment action', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);
    const detail = createReservationDetail({ status: 'FAILED', walletState: 'refund_pending', paymentInfo: null,
      refundTimeline: null, ticketItems: [], paidAt: null, tossOrderId: 'wallet-test',
      qrTicket: { status: 'REVOKED', token: '', jti: '', entryStatus: 'NOT_ENTERED', issuedAt: new Date().toISOString() },
      checkoutStartedAt: new Date().toISOString(), checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS' } });
    await page.route('**/api/v1/users/me/reservations**', route => route.fulfill({ json: [detail] }));
    await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({ json: detail }));
    await page.goto('/zh-CN/mypage?tab=wallet');
    await page.getByRole('link', { name: /未出票款项正在撤销/ }).click();
    await expect(page.getByRole('heading', { name: '未出票款项正在撤销' })).toBeVisible();
    await expect(page.getByRole('button', { name: '重新预订同一场次' })).toHaveCount(0);
    await expect(page.getByTestId('qr-ticket-image')).toHaveCount(0);
  });

  test('payment complete page exposes active QR access after confirmed payment', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);

    // The confirm request carries the display locale (`?locale=`), so match any query.
    await page.route('**/api/v1/payments/confirm**', async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createReservationDetail()),
      });
    });

    await page.goto(
      `/booking/phase26-qr-performance/complete?paymentKey=${rawPaymentKey}&orderId=phase26-order-id&amount=77000`,
    );

    await expect(
      page.getByText('QR 티켓이 준비되었습니다. 입장 시 현장 스태프가 QR을 확인합니다.').first(),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: 'QR 티켓', exact: true })).toBeVisible();
    await expect(page.getByText('QR 활성').first()).toBeVisible();
    await expect(page.getByTestId('qr-ticket-image')).toBeVisible();
    await expect(page.getByTestId('qr-ticket-image')).toHaveAttribute(
      'data-qr-url',
      qrCheckInUrlPattern,
    );
    await expect(
      page.getByText('현장 검표 결과가 최종 입장 기준입니다.'),
    ).toBeVisible();
    await expectNoRawSecrets(page);
  });

  for (const width of [390, 1280]) {
    test('buyer corrects a rejected refund account at ' + width + 'px', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await enableBooking(page);
      await mockAuthenticatedSession(page);
      const requestId = '0f590b4d-31f6-40b3-965e-8bc730c90d11';
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      let submissions = 0;
      await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({
        json: createReservationDetail({ paymentMethod: 'VIRTUAL_ACCOUNT',
          qrTicket: { ...createReservationDetail().qrTicket, status: 'REVOKED', token: null },
          ticketItems: createReservationDetail().ticketItems.map(item => ({ ...item, status: 'CANCELLATION_PENDING', qrCredential: null })),
          refundTimeline: { currentState: submissions ? 'SENT_TO_PG' : 'REQUESTED', requestedAt: '2026-05-21T05:00:00.000Z',
            customerServiceCtaVisible: false, ...(!submissions && { accountCorrection: { requestId, refundableAmount: 382000 } }) } }),
      }));
      await page.route('**/api/v1/reservations/phase26-qr-reservation/refund/account', route => {
        expect(route.request().postDataJSON()).toEqual({ requestId, bank: '20', accountNumber: '1234567890', holderName: '테스트' });
        submissions++;
        return route.fulfill({ json: { accepted: true } });
      });
      await page.goto('/mypage/reservations/phase26-qr-reservation');
      const title = page.getByRole('heading', { name: '환불계좌 확인이 필요합니다' });
      await expect(title).toBeInViewport();
      await expect(page.getByText('추가 요청 없이 진행 현황을 확인해주세요.')).toHaveCount(0);
      await expect(page.locator('[data-analytics-private]').filter({ has: title })).toContainText('382,000');
      expect(await page.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath('refund-account-' + width + '.png') });
      await page.getByRole('combobox', { name: '은행', exact: true }).selectOption('20');
      await page.getByLabel('예금주명').fill('테스트');
      await page.getByLabel('계좌번호', { exact: true }).fill('123-456-7890');
      await page.getByLabel('계좌번호 다시 입력').fill('1234567891');
      const submit = page.getByRole('button', { name: '계좌 정정하고 환불 재개' });
      await submit.click();
      await expect(page.getByRole('alert').filter({ hasText: '두 계좌번호' })).toBeVisible();
      expect(submissions).toBe(0);
      await page.getByLabel('계좌번호 다시 입력').fill('1234567890');
      await submit.click();
      await expect(title).toHaveCount(0);
      expect(submissions).toBe(1);
      expect(errors).toEqual([]);
    });
  }

  for (const [locale, width, heading, bankNotice, cardNotice] of [
    ['ko', 1280, '결제 건별 환불', '등록한 환불계좌', '체크카드는 연결 계좌'],
    ['en', 1280, 'Refunds by payment', 'registered refund account', 'Debit card refunds return to the linked account'],
    ['th', 390, 'การคืนเงินแต่ละรายการชำระ', 'บัญชีรับเงินคืนที่ลงทะเบียนไว้', 'บัตรเดบิตจะคืนเงินเข้าบัญชีที่ผูกไว้'],
    ['zh-CN', 390, '各笔支付退款明细', '登记的退款账户', '借记卡退款退回关联账户'],
  ] as const) {
    test(`shows separate posting guidance for mixed payment methods (${locale})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await enableBooking(page);
      await mockAuthenticatedSession(page);
      const firstTicket = createReservationDetail().ticketItems[0]!;
      const detail = createReservationDetail({
        status: 'CANCELLED', paymentMethod: 'CARD', totalAmount: 64000,
        ticketItems: [1, 2].map(n => ({ ...firstTicket, id: '00000000-0000-4000-8000-00000000026' + n,
          seatId: 'A-' + n, number: String(n), seatKey: '1F:A-' + n, status: 'CANCELLED', price: 30000,
          serviceFee: 2000, qrCredential: null, cancellation: { cancelledAt: '2026-05-20T06:10:00.000Z',
            cancelReason: 'Cancellation', refundableAmount: 32000, cancellationFee: 0, serviceFeeRefund: 2000,
            refundStatus: 'COMPLETED', reopenState: 'AVAILABLE', reopenAt: null } })),
        ticketRefundAmount: 32000, refundProviderAmount: { currency: 'USD', amountMinor: 6400, amountDecimal: '64.00' },
        addonRefundReceipts: [
          { reservationNumber: 'ADDON-1001', products: [], status: 'completed', refundableAmount: 80000,
            paymentMethod: 'CARD', paymentCurrency: 'KRW', providerRefund: null },
          { reservationNumber: 'ADDON-1002', products: [], status: 'completed', refundableAmount: 77000,
            paymentMethod: '가상계좌', paymentCurrency: 'KRW', providerRefund: null },
        ],
      });
      await page.route('**/api/v1/users/me/reservations**', route => route.fulfill({ json: [detail] }));
      await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({ json: detail }));
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));

      await page.goto(`${locale === 'ko' ? '' : '/' + locale}/mypage?tab=wallet`);
      await page.getByRole('link', { name: /Phase 26 QR Visibility Performance/ }).click();
      await expect(page).toHaveURL(/mypage\/reservations\/phase26-qr-reservation/);
      const charges = page.getByRole('heading', { name: heading });
      await expect(charges).toBeVisible();
      const card = charges.locator('xpath=ancestor::*[@data-slot="card"][1]');
      await expect(card).toContainText(bankNotice);
      await expect(card).toContainText(cardNotice);
      await expect(card).toContainText('64,000');
      await expect(card).toContainText('USD 64.00');
      await expect(card).toContainText('221,000');
      await card.screenshot({ path: test.info().outputPath(`refund-by-payment-${locale}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    });
  }

  test('links the buyer to the add-on that needs a refund account without marking the combined refund complete', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);
    const childId = '0f590b4d-31f6-40b3-965e-8bc730c90d12';
    const number = 'ADDON-1001';
    const detail = createReservationDetail({ status: 'CANCELLED', ticketItems: [], ticketRefundAmount: 77000,
      addonRefundReceipts: [{ reservationNumber: number, products: [], status: 'failed', refundableAmount: 80000,
        paymentMethod: 'VIRTUAL_ACCOUNT', paymentCurrency: 'KRW', providerRefund: null, accountCorrectionReservationId: childId }],
    });
    await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({ json: detail }));
    await page.route(`**/api/v1/reservations/${childId}*`, route => route.fulfill({ json: createReservationDetail({
      id: childId, reservationNumber: number, addonParentReservationId: detail.id, ticketItems: [],
      refundTimeline: { currentState: 'REQUESTED', requestedAt: '2026-05-21T05:00:00.000Z', customerServiceCtaVisible: false,
        accountCorrection: { requestId: '0f590b4d-31f6-40b3-965e-8bc730c90d11', refundableAmount: 80000 } },
    }) }));
    await page.goto('/mypage/reservations/phase26-qr-reservation');
    await expect(page.getByText('총 예상 환불액', { exact: true })).toBeVisible();
    await expect(page.getByText('총 취소 금액', { exact: true })).toHaveCount(0);
    await expect(page.getByText(/ADDON-1001 · 환불계좌 정정/)).toBeVisible();
    await page.getByRole('link', { name: '환불계좌 정정' }).click();
    await expect(page.getByRole('heading', { name: '환불계좌 확인이 필요합니다' })).toBeVisible();
    await expect(page.locator('[data-analytics-private]').filter({ hasText: '환불계좌 확인이 필요합니다' })).toContainText('80,000');
  });

  test('opens the buyer-device coupon at Korean midnight while the booking is already open', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);
    await page.clock.install({ time: new Date('2027-02-12T14:59:50Z') });
    const detail = createReservationDetail();
    const right = { id: '00000000-0000-4000-8000-000000000268', showtimeId: detail.ticketItems[0]!.showtimeId,
      ticketItemId: detail.ticketItems[0]!.id, benefitIdentity: 'paid-hi-touch', kind: 'paid', state: 'active',
      displayCopy: Object.fromEntries(['ko', 'en', 'th', 'zh-CN'].map(loc => [loc, { name: '하이터치', description: '' }])) };
    await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({
      json: { ...detail, showDateTime: '2027-02-13T06:00:00Z', refundTimeline: null,
        ticketItems: detail.ticketItems.map(item => ({ ...item, benefitEntitlements: [right] })) },
    }));
    await page.goto('/mypage/reservations/phase26-qr-reservation');
    const notice = page.getByText(/공연 당일 0시/);
    await expect(notice).toBeVisible();
    const coupon = page.getByTestId('benefit-coupon-' + right.id);
    await expect(coupon.getByText('미사용')).toBeVisible();
    await expect(coupon.getByRole('button')).toHaveCount(0);
    await page.clock.fastForward(11000);
    await expect(coupon.getByRole('button', { name: /현장 사용/ })).toBeVisible();
    await coupon.getByRole('button', { name: /현장 사용/ }).click();
    await expect(page.getByRole('alertdialog')).toContainText('현장 직원만 눌러주세요');
    await page.route('**/api/v1/tickets/benefits/redeem', route => route.fulfill({ json: {
      outcome: 'not_eligible', benefitEntitlement: null, rejectionReason: 'BENEFIT_REDEMPTION_CORRECTED',
    } }));
    await page.getByRole('button', { name: '직원이 확인하고 1개 사용 처리' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('이전 사용 기록이 미지급으로 정정됐습니다');
    await expect(page.getByText('사용 완료 · Used · 已使用 · ใช้แล้ว')).toHaveCount(0);
  });

  test('shows one operator review receipt for an escrow refund and keeps the active QR', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);
    await page.clock.setFixedTime(new Date('2026-05-21T07:00:00.000Z'));
    const detail = createReservationDetail();
    await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, route => route.fulfill({
      json: { ...detail, totalAmount: 79000, paymentMethod: 'VIRTUAL_ACCOUNT',
        ticketItems: detail.ticketItems.map(item => ({ ...item, serviceFee: 2000 })),
        refundTimeline: { currentState: 'REQUESTED', requestedAt: '2026-05-21T05:00:00.000Z', customerServiceCtaVisible: false,
          operatorReview: { lastAttemptAt: '2026-05-21T06:00:00.000Z', refundableAmount: 77000 } } },
    }));
    await page.goto('/mypage/reservations/phase26-qr-reservation');
    const receipt = page.getByRole('status').filter({ hasText: '환불 조건 확인 중' });
    await expect(receipt).toBeVisible();
    await expect(receipt).toBeInViewport();
    await expect(receipt).toContainText('77,000');
    await expect(receipt).toContainText('다시 신청할 필요 없이');
    await expect(page.getByRole('button', { name: '예매 취소', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('qr-ticket-image')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('escrow-buyer-review.png'), fullPage: true });
  });

  test('My Page reservation detail exposes a real active QR image without raw tokens', async ({ page }) => {
    await enableBooking(page);
    await mockAuthenticatedSession(page);

    await page.route(/\/api\/v1\/reservations\/phase26-qr-reservation(?:\?.*)?$/, async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createReservationDetail()),
      });
    });

    await page.goto('/mypage/reservations/phase26-qr-reservation');

    await expect(page.getByRole('heading', { name: 'QR 티켓' })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('QR 활성').first()).toBeVisible();
    await expect(page.getByTestId('qr-ticket-image')).toBeVisible();
    await expect(page.getByTestId('qr-ticket-image')).toHaveAttribute(
      'data-qr-url',
      qrCheckInUrlPattern,
    );
    await expect(
      page.getByText('현장 검표 결과가 최종 입장 기준입니다.'),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: '예매번호' })).toBeVisible();
    await expect(page.getByText('GRP-26-QR-0001').first()).toBeVisible();
    await expect(page.getByText('Phase 26 QR Visibility Performance').first()).toBeVisible();
    await expect(page.getByText('Phase 26 QR Venue').first()).toBeVisible();
    await expect(page.getByText('VIP A열 1번').first()).toBeVisible();
    await expectNoRawSecrets(page);
  });
});
