import { expect, test, type Page, type Route } from '@playwright/test';

/**
 * Payment recovery after the queue access window closed (audit #4, #32): the
 * route offers only the order awaiting payment, and checkout pays that order
 * without a new prepare (which AdmissionGuard refuses once activeUntilAt has
 * passed). The Toss SDK script is replaced by a stand-in that records the
 * provider request; no provider is contacted.
 *
 * Each scenario also renders the confirm screen at desktop and 375px with the
 * combinations of resume notices: (a) a resume after the queue window (pay button
 * open), (b) a resume refused with a queue 403 (no rejoin while the handoff is in
 * flight), (c) the showtime starting during a resume, (d) an unpayable method
 * chosen on a resumed order with a card-only policy.
 */

const PERFORMANCE_ID = '00000000-0000-4000-8000-000000000032';
const SHOWTIME_ID = '00000000-0000-4000-8000-000000000132';
const ORDER_ID = 'GRP-e2e-recovery';
const CARD = { method: 'CARD', provider: 'CARD', currency: 'KRW' };

const FAKE_TOSS_SDK = `
window.__tossAgreementHandlers = [];
window.__tossMethodHandlers = [];
window.__tossSelectedCode = 'CARD';
window.__tossSelect = function (code) {
  window.__tossSelectedCode = code;
  window.__tossMethodHandlers.forEach(function (handler) { handler({ code: code }); });
};
window.__tossAgree = function () {
  window.__tossAgreementHandlers.forEach(function (handler) {
    handler({ agreedRequiredTerms: true, agreements: [] });
  });
};
window.TossPayments = function () {
  return {
    widgets: function () {
      return {
        setAmount: async function () {},
        renderPaymentMethods: async function () {
          return {
            on: function (event, handler) {
              if (event === 'paymentMethodSelect') window.__tossMethodHandlers.push(handler);
            },
            getSelectedPaymentMethod: async function () { return { code: window.__tossSelectedCode }; },
            destroy: async function () {},
          };
        },
        renderAgreement: async function () {
          return {
            on: function (event, handler) {
              if (event === 'agreementStatusChange') window.__tossAgreementHandlers.push(handler);
            },
            destroy: async function () {},
          };
        },
        requestPayment: function (payload) {
          window.__tossRequested = payload;
          return new Promise(function () {});
        },
      };
    },
  };
};
`;

const VIEWPORTS = [
  { name: 'desktop', size: { width: 1280, height: 900 } },
  { name: '375px', size: { width: 375, height: 812 } },
] as const;

for (const viewport of VIEWPORTS) {
  test.describe(`booking payment recovery (${viewport.name})`, () => {
    test.use({ viewport: viewport.size });

    test('expired add-on deadline keeps the original ticket separate from the pending wallet payment', async ({ page }) => {
      const now = Date.now();
      const order = preparedOrder(now, {
        addonTicketItemId: 'ticket-e2e-addon', addonParentReservationId: 'reservation-e2e-parent',
        seats: [], totalAmount: 150000, addons: [{ addonId: 'photo', seatKey: '1F:A-34', unitIndex: 1, price: 150000,
          displayCopy: { 'zh-CN': { name: 'PHOTO 2:1', description: 'PHOTO 2:1' } } }],
        checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' },
        checkoutStartedAt: new Date(now - 20 * 60_000).toISOString(), paymentDeadlineAt: new Date(now - 10 * 60_000).toISOString(),
        providerChargeQuote: { currency: 'USD', amountDecimal: '102.00', amountMinor: 10200 },
        walletState: 'checking',
      });
      const calls = { prepare: 0, branch: 0 };
      await mockResumedOrder(page, order, calls);
      let checks = 0;
      await page.route('**/api/v1/payments/status-check', route => { checks++; return fulfillJson(route, 200, { outcome: 'checked' }); });
      await page.goto(`/zh-CN/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      const notice = page.getByText('加购付款时间已过。原门票不受影响，请查询本次加购的付款结果。');
      await expect(notice).toBeVisible();
      await expect(page.getByText('座位保留时间已过', { exact: false })).toHaveCount(0);
      await page.getByRole('button', { name: '重新查询付款状态' }).click();
      await expect.poll(() => checks).toBeGreaterThan(0);
      await expect(notice).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`addon-wallet-pending-${viewport.name}.png`) });
      expect(calls).toEqual({ prepare: 0, branch: 0 });
    });

    test('Chinese wallet browser return preserves the order, reports a debit and rebooks the verified expired showtime', async ({ page }) => {
      let expired = false, reported = false;
      const calls = { prepare: 0, branch: 0, report: 0, end: 0 };
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      const now = Date.now();
      const order = preparedOrder(now, {
        checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' },
        walletState: 'checking', checkoutStartedAt: new Date(now - 40 * 60_000).toISOString(),
        paymentDeadlineAt: new Date(now - 30 * 60_000).toISOString(),
      });
      await mockResumedOrder(page, order, calls);
      await page.route('**/api/v1/reservations?orderId=**', route => fulfillJson(route, 200, {
        ...order, walletState: expired ? 'expired' : 'checking', status: expired ? 'FAILED' : 'PENDING_PAYMENT',
        walletReview: { nextCheckAt: new Date(now + 5 * 60_000).toISOString(), checkedAt: new Date(now).toISOString(),
          chargeReported: reported, supportOpened: reported },
      }));
      await page.route('**/api/v1/payments/wallet/charge-report', route => {
        expect(route.request().postDataJSON().orderId).toBe(ORDER_ID);
        calls.report++; reported = true; return fulfillJson(route, 200, { received: true });
      });
      await page.route('**/api/v1/payments/status-check', route => {
        expired = true; return fulfillJson(route, 200, { outcome: 'checked' });
      });
      await page.route('**/api/v1/payments/checkout/end', route => {
        expect(expired).toBe(true); calls.end++; return fulfillJson(route, 200, { ended: true, canKeepSelection: false });
      });
      await page.route('https://wallet.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Wallet fixture</title>钱包' }));
      await page.goto(`/zh-CN/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      const heading = page.getByRole('heading', { name: '正在核实支付结果' });
      await expect(heading).toBeVisible();
      await page.goto('https://wallet.example.test/checkout');
      await page.goBack();
      await expect(heading).toBeVisible();
      await expect(page.getByRole('button', { name: '重新预订同一场次' })).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath(`wallet-checking-${viewport.name}.png`) });
      await page.getByRole('button', { name: '我的钱包已扣款' }).click();
      await expect(page.getByText('已收到您的扣款反馈。')).toBeVisible();
      await page.reload();
      await expect(page.getByText('已收到您的扣款反馈。')).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`wallet-return-${viewport.name}.png`) });
      await page.getByRole('button', { name: '重新查询付款状态' }).click();
      await expect(page.getByRole('heading', { name: '支付已过期' })).toBeVisible();
      await page.getByRole('button', { name: '重新预订同一场次' }).click();
      await expect(page).toHaveURL(new RegExp(`/zh-CN/booking/${PERFORMANCE_ID}\\?showtimeId=${SHOWTIME_ID}`));
      expect(calls).toEqual({ prepare: 0, branch: 0, report: 1, end: 1 });
      expect(errors).toEqual([]);
    });

    test('continue payment pays the prepared order after the queue access window without a new prepare', async ({
      page,
    }) => {
      const now = Date.now();
      const calls = { enter: 0, prepare: 0, branch: [] as Array<Record<string, unknown>> };

      await mockAuthenticatedSession(page);
      await page.route('**/api/runtime-flags', (route) => fulfillJson(route, 200, { bookingEnabled: true }));
      await page.route('https://js.tosspayments.com/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/javascript', body: FAKE_TOSS_SDK }),
      );
      await page.route('**/api/v1/queue/performances/**/enter', async (route) => {
        calls.enter += 1;
        await fulfillJson(route, 200, {
          queueSessionId: 'queue-session-recovery',
          state: 'PAYMENT_RECOVERY',
          position: 0,
          waitingCount: 0,
          etaSeconds: 0,
          remainingSeats: 10,
          autoEnter: false,
          admittedAt: new Date(now - 11 * 60_000).toISOString(),
          activeUntilAt: new Date(now - 60_000).toISOString(),
          reentryGraceUntilAt: new Date(now + 2 * 60_000).toISOString(),
          paymentRecoveryUntilAt: new Date(now + 2 * 60_000).toISOString(),
          recoveryOrderId: ORDER_ID,
        });
      });
      await page.route('**/api/v1/reservations?orderId=**', (route) =>
        fulfillJson(route, 200, {
          id: 'reservation-e2e-recovery',
          tossOrderId: ORDER_ID,
          performanceId: PERFORMANCE_ID,
          showtimeId: SHOWTIME_ID,
          status: 'PENDING_PAYMENT',
          performanceTitle: 'E2E Recovery Show',
          posterUrl: null,
          showDateTime: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
          venue: 'E2E Hall',
          seats: [{
            seatId: 'A-1', seatKey: '1F:A-1', floorKey: '1F', floorLabel: '1층',
            tierName: 'VIP', row: 'A', number: '1', price: 50000,
          }],
          totalAmount: 52000,
          paymentDeadlineAt: new Date(now + 5 * 60_000).toISOString(),
          paymentInfo: null,
          checkoutPaymentMethod: CARD,
          checkoutStartedAt: null,
        }),
      );
      await page.route('**/api/v1/reservations/prepare', async (route) => {
        calls.prepare += 1;
        await fulfillJson(route, 403, { statusCode: 403, message: '대기열 입장 시간이 만료되었습니다' });
      });
      await page.route('**/api/v1/payments/branch', async (route) => {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        calls.branch.push(body);
        await fulfillJson(route, 200, {
          orderId: body.orderId,
          ...CARD,
          successUrl: body.successUrl,
          failUrl: body.failUrl,
          asyncStatus: 'sync',
          useInternationalCardOnly: false,
          paymentDeadlineAt: new Date(now + 10 * 60_000).toISOString(),
        });
      });

      await page.goto(`/booking/${PERFORMANCE_ID}`);
      await expect(page.getByRole('heading', { name: '결제 대기 중인 예매가 있습니다' })).toBeVisible();
      await page.getByRole('link', { name: '결제 이어하기' }).click();

      await expect(page).toHaveURL(new RegExp(`/booking/${PERFORMANCE_ID}/confirm\\?resumeOrderId=${ORDER_ID}`));
      await expect(page.getByText('E2E Recovery Show').first()).toBeVisible();
      await page.getByLabel('전체 동의').click();
      await expect.poll(() => page.evaluate(() => (
        window as unknown as { __tossAgreementHandlers?: unknown[] }
      ).__tossAgreementHandlers?.length ?? 0)).toBeGreaterThan(0);
      await page.evaluate(() => (window as unknown as { __tossAgree: () => void }).__tossAgree());

      const pay = page.getByRole('button', { name: '결제하기' }).first();
      await expect(pay).toBeEnabled();
      await expect(page.getByText('대기열 입장 시간이 끝났습니다')).toHaveCount(0);
      await expect(checkoutNotices(page)).toHaveCount(0);
      await pay.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`resume-after-queue-window-${viewport.name}.png`) });
      await pay.click();

      await expect.poll(() => page.evaluate(() => (
        window as unknown as { __tossRequested?: { orderId?: string } }
      ).__tossRequested?.orderId ?? null)).toBe(ORDER_ID);
      expect(calls.prepare).toBe(0);
      expect(calls.branch).toHaveLength(1);
      expect(calls.branch[0]).toMatchObject({ orderId: ORDER_ID, paymentMethod: CARD });
      expect(calls.enter).toBe(1);
    });

    test('continue payment in another browser session is refused at the handoff before the provider checkout', async ({
      page,
    }) => {
      const now = Date.now();
      const calls = { prepare: 0, cancel: 0, branch: 0 };

      await mockAuthenticatedSession(page);
      await page.route('**/api/runtime-flags', (route) => fulfillJson(route, 200, { bookingEnabled: true }));
      await page.route('https://js.tosspayments.com/**', (route) =>
        route.fulfill({ status: 200, contentType: 'application/javascript', body: FAKE_TOSS_SDK }),
      );
      await page.route('**/api/v1/reservations?orderId=**', (route) =>
        fulfillJson(route, 200, {
          id: 'reservation-e2e-recovery',
          tossOrderId: ORDER_ID,
          performanceId: PERFORMANCE_ID,
          showtimeId: SHOWTIME_ID,
          status: 'PENDING_PAYMENT',
          performanceTitle: 'E2E Recovery Show',
          posterUrl: null,
          showDateTime: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
          venue: 'E2E Hall',
          seats: [{
            seatId: 'A-1', seatKey: '1F:A-1', floorKey: '1F', floorLabel: '1층',
            tierName: 'VIP', row: 'A', number: '1', price: 50000,
          }],
          totalAmount: 52000,
          paymentDeadlineAt: new Date(now + 5 * 60_000).toISOString(),
          paymentInfo: null,
          checkoutPaymentMethod: CARD,
          checkoutStartedAt: null,
        }),
      );
      await page.route('**/api/v1/reservations/prepare', async (route) => {
        calls.prepare += 1;
        await fulfillJson(route, 403, { statusCode: 403, message: '대기열 입장 시간이 만료되었습니다' });
      });
      await page.route('**/api/v1/reservations/*/cancel-pending', async (route) => {
        calls.cancel += 1;
        await fulfillJson(route, 200, {});
      });
      // The order is bound to the browser session that prepared it (AdmissionGuard).
      // The answer is held until the in-flight screen has been checked.
      let answerBranch!: () => void;
      const branchAnswered = new Promise<void>((resolve) => { answerBranch = resolve; });
      await page.route('**/api/v1/payments/branch', async (route) => {
        calls.branch += 1;
        await branchAnswered;
        await fulfillJson(route, 403, { statusCode: 403, message: '대기열 입장 인증이 필요합니다' });
      });

      // The reservation list's "continue payment" link on another device.
      await page.goto(`/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      await expect(page.getByText('E2E Recovery Show').first()).toBeVisible();
      await page.getByLabel('전체 동의').click();
      await expect.poll(() => page.evaluate(() => (
        window as unknown as { __tossAgreementHandlers?: unknown[] }
      ).__tossAgreementHandlers?.length ?? 0)).toBeGreaterThan(0);
      await page.evaluate(() => (window as unknown as { __tossAgree: () => void }).__tossAgree());

      const pay = page.getByRole('button', { name: '결제하기' }).first();
      await expect(pay).toBeEnabled();
      await pay.click();

      // While the handoff is in flight nothing can cancel the order: the pay button is
      // busy and no rejoin (which cancels the order and releases its seats) is offered.
      await expect.poll(() => calls.branch).toBe(1);
      await expect(page.getByRole('button', { name: '결제 처리 중...' }).first()).toBeDisabled();
      await expect(page.getByRole('button', { name: '대기열 다시 입장하기' })).toHaveCount(0);
      answerBranch();

      const notice = page.getByRole('alert').filter({ hasText: '이 화면에서는 결제를 이어갈 수 없습니다' });
      await expect(notice).toBeVisible();
      await expect(notice.getByRole('button', { name: '대기열 다시 입장하기' })).toBeEnabled();
      await expect(page.getByRole('button', { name: '이 화면에서는 결제를 이어갈 수 없습니다' }).first()).toBeDisabled();
      await notice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`resume-refused-${viewport.name}.png`) });
      expect(await page.evaluate(() => (
        window as unknown as { __tossRequested?: unknown }
      ).__tossRequested ?? null)).toBeNull();
      expect(calls).toEqual({ prepare: 0, cancel: 0, branch: 1 });
    });

    test('closes a resumed order at the showtime start and offers seat reselection instead', async ({ page }) => {
      const now = Date.now();
      const calls = { prepare: 0, branch: 0 };
      await page.clock.install({ time: now });
      await mockResumedOrder(page, preparedOrder(now, { showDateTime: new Date(now + 60_000).toISOString() }), calls);

      await page.goto(`/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      await expect(page.getByText('E2E Recovery Show').first()).toBeVisible();
      await agreeToAllTerms(page);
      await expect(page.getByRole('button', { name: '결제하기' }).first()).toBeEnabled();

      await page.clock.fastForward(61_000);

      const notice = page.getByRole('alert').filter({ hasText: SHOWTIME_CLOSED });
      await expect(notice).toBeVisible();
      await expect(notice.getByRole('button', { name: '좌석 다시 선택하기' })).toBeEnabled();
      const closed = page.getByRole('button', { name: SHOWTIME_CLOSED }).first();
      await expect(closed).toBeDisabled();
      // One notice only: the resume suppresses the queue window notice, and the
      // payment deadline is still ahead.
      await expect(checkoutNotices(page)).toHaveCount(1);
      await expect(page.getByText('대기열 입장 시간이 끝났습니다')).toHaveCount(0);
      await notice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`resume-showtime-started-${viewport.name}.png`) });
      expect(calls).toEqual({ prepare: 0, branch: 0 });
    });

    test('offers virtual accounts on a direct return when the performance allows deposits', async ({ page }) => {
      const calls = { prepare: 0, branch: 0 };
      const order = preparedOrder(Date.now(), { bookingPolicy: {
        maxTicketsPerOrder: 4, sameGradeChangeEnabled: false, cancellationChangePolicy: 'CANCEL_ONLY',
        allowedPaymentMethods: ['CARD', 'VIRTUAL_ACCOUNT'],
      } });
      await mockResumedOrder(page, order, calls);
      await page.goto(`/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      await expect(page.getByText('E2E Recovery Show').first()).toBeVisible();
      await agreeToAllTerms(page);
      await page.evaluate(() => (window as unknown as { __tossSelect: (value: string) => void }).__tossSelect('VIRTUAL_ACCOUNT'));
      await expect(page.getByText(/환불 은행·계좌번호·예금주를 받아/)).toBeVisible();
      await expect(page.getByRole('button', { name: '결제하기' }).first()).toBeEnabled();
      expect(calls).toEqual({ prepare: 0, branch: 0 });
    });

    test('enforces the card-only performance policy on a direct return without a performance cache', async ({ page }) => {
      const now = Date.now();
      const calls = { prepare: 0, branch: 0 };
      await mockResumedOrder(page, preparedOrder(now, { bookingPolicy: {
        maxTicketsPerOrder: 4, sameGradeChangeEnabled: false, cancellationChangePolicy: 'CANCEL_ONLY',
        allowedPaymentMethods: ['CARD'],
      } }), calls);

      await page.goto(`/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
      await expect(page.getByText('E2E Recovery Show').first()).toBeVisible();
      await agreeToAllTerms(page);
      // The saved method of the order stays on screen.
      await expect(page.getByRole('status').filter({ hasText: '이 예매의 결제수단' })).toContainText('국내 카드');

      for (const code of ['VIRTUAL_ACCOUNT', 'MOBILE_PHONE', 'PAYCO']) {
        await page.evaluate((selected) => (
          window as unknown as { __tossSelect: (value: string) => void }
        ).__tossSelect(selected), code);
        const notice = page.getByRole('alert').filter({ hasText: METHOD_NOT_ALLOWED });
        await expect(notice).toBeVisible();
        await expect(checkoutNotices(page)).toHaveCount(1);
        const blocked = page.getByRole('button', { name: '다른 결제수단을 선택해 주세요' }).first();
        await expect(blocked).toBeDisabled();
        // A ready order has no Provider Handoff, so its method is not locked yet: the
        // methodLocked line belongs to a handed-off order, which checkout never shows.
        await expect(page.getByText('이 예매의 결제수단이 고정되었습니다', { exact: false })).toHaveCount(0);
        await notice.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: test.info().outputPath(`resume-${code.toLowerCase()}-${viewport.name}.png`),
        });
      }

      await page.evaluate(() => (
        window as unknown as { __tossSelect: (value: string) => void }
      ).__tossSelect('CARD'));
      await expect(checkoutNotices(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: '결제하기' }).first()).toBeEnabled();
      expect(calls).toEqual({ prepare: 0, branch: 0 });
    });
  });
}

for (const purchase of ['seat', 'addon'] as const) {
  test(`buyer closes a missing wallet ${purchase} order and retries from its own purchase scope`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const now = Date.now();
    const order = preparedOrder(now, {
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' },
      checkoutStartedAt: new Date(now - 40 * 60_000).toISOString(), paymentDeadlineAt: new Date(now - 30 * 60_000).toISOString(),
      walletState: 'checking', walletReview: { checkedAt: new Date().toISOString(), nextCheckAt: null,
        chargeReported: false, supportOpened: false, canCloseAndRebook: true },
      ...(purchase === 'addon' ? { addonTicketItemId: 'parent-ticket', addonParentReservationId: 'parent-reservation' } : {}),
    });
    const calls = { prepare: 0, branch: 0 };
    await mockResumedOrder(page, order, calls);
    const deadline = new Date(now + 7 * 60_000).toISOString();
    if (purchase === 'addon') {
      const seat = order.seats[0]!;
      await page.route('**/api/v1/reservations/parent-reservation**', route => fulfillJson(route, 200, {
        ...order, id: 'parent-reservation', tossOrderId: 'parent-order', status: 'CONFIRMED',
        walletState: null, walletReview: null, addonTicketItemId: null, addonParentReservationId: null,
        reservationNumber: 'E2E-PARENT', createdAt: new Date(now).toISOString(), paidAt: new Date(now).toISOString(),
        cancelDeadline: order.showDateTime,
        ticketEmailDelivery: { email: 'ticket@example.test', isEmailVerified: true, isPlaceholderEmail: false, canSend: true, status: 'ready' },
        checkoutPaymentMethod: CARD, ticketItems: [{ ...seat, id: 'parent-ticket', discountAmount: 0, serviceFee: 0,
          status: 'ACTIVE', admissionState: 'NOT_ENTERED', qrCredential: null }],
        ticketAddonAccess: [{ ticketItemId: 'parent-ticket', hasOrders: false }],
      }));
      await page.route('**/api/v1/ticket-items/parent-ticket/addons', route => fulfillJson(route, 200, {
        seatKey: seat.seatKey, orders: [], offers: [{ id: 'photo', price: 150000,
          displayCopy: { 'zh-CN': { name: 'PHOTO 2:1' } }, remainingUnits: [1], available: 1,
          retryHeldUnits: 1, retryUntil: deadline }],
      }));
    }
    let closeCalls = 0, unlocks = 0;
    await page.route('**/api/v1/payments/wallet/close-missing', async route => {
      closeCalls++;
      expect(route.request().postDataJSON()).toEqual({ orderId: ORDER_ID });
      await fulfillJson(route, closeCalls === 1 ? 409 : 200, closeCalls === 1 ? {} : { ended: true, canKeepSelection: false });
    });
    await page.route('**/api/v1/**/unlock**', route => { unlocks++; return fulfillJson(route, 409, {}); });
    await page.goto(`/zh-CN/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
    const close = page.getByRole('button', { name: purchase === 'addon' ? '关闭此订单并重新支付加购项目' : '取消此订单并重新预订' });
    await expect(close).toBeVisible();
    await expect(page.getByText(/钱包可能会暂时显示两笔扣款/)).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`wallet-self-service-${purchase}.png`) });
    await close.click();
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
    await expect(close).toBeEnabled();
    await close.click();
    const expected = purchase === 'addon' ? '/zh-CN/mypage/reservations/parent-reservation?addonTicket=parent-ticket'
      : `/zh-CN/booking/${PERFORMANCE_ID}?showtimeId=${SHOWTIME_ID}`;
    await expect(page).toHaveURL(url => url.pathname + url.search === expected);
    expect(closeCalls).toBe(2); expect(unlocks).toBe(0); expect(calls).toEqual({ prepare: 0, branch: 0 });
    if (purchase === 'addon') {
      await expect(page.getByText(/已为此门票保留 1 份/)).toBeVisible();
      await expect(page.getByRole('combobox', { name: /PHOTO 2:1/ })).toHaveValue('1');
      await page.screenshot({ path: test.info().outputPath('wallet-addon-held-for-retry.png') });
      await page.getByRole('button', { name: /去支付/ }).click();
      await expect(page).toHaveURL(url => url.pathname.endsWith('/confirm') && url.searchParams.get('ticketId') === 'parent-ticket');
    }
  });
}

test('wallet deadlines update in an open tab without a reload', async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const order = preparedOrder(now, {
    checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' },
    checkoutStartedAt: new Date(now - 60_000).toISOString(),
    paymentDeadlineAt: new Date(now + 60_000).toISOString(),
    showDateTime: new Date(now + 180_000).toISOString(),
  });
  await mockResumedOrder(page, order, { prepare: 0, branch: 0 });
  let expired = false;
  await page.route('**/api/v1/reservations?orderId=**', route => fulfillJson(route, 200, {
    ...order, walletState: expired ? 'expired' : 'checking', status: expired ? 'FAILED' : 'PENDING_PAYMENT',
  }));
  await page.route('**/api/v1/payments/status-check', route => {
    expired = true;
    return fulfillJson(route, 200, { outcome: 'checked' });
  });

  await page.goto(`/zh-CN/booking/${PERFORMANCE_ID}/confirm?resumeOrderId=${ORDER_ID}`);
  await expect(page.getByRole('heading', { name: '正在核实支付结果' })).toBeVisible();
  const deadlineNotice = page.getByText('座位保留时间已过，请先确认付款结果。');
  await expect(deadlineNotice).toHaveCount(0);
  await page.clock.fastForward(61_000);
  await expect(deadlineNotice).toBeVisible();
  await page.getByRole('button', { name: '重新查询付款状态' }).click();
  const rebook = page.getByRole('button', { name: '重新预订同一场次' });
  await expect(rebook).toBeVisible();
  await page.clock.fastForward(120_000);
  await expect(rebook).toHaveCount(0);
});

const SHOWTIME_CLOSED = '이미 시작된 회차는 예매할 수 없습니다.';
const METHOD_NOT_ALLOWED = '이 공연에서 사용할 수 없는 결제수단입니다. 다른 결제수단을 선택해 주세요.';

function preparedOrder(now: number, overrides: Record<string, unknown> = {}) {
  return {
    id: 'reservation-e2e-recovery',
    tossOrderId: ORDER_ID,
    performanceId: PERFORMANCE_ID,
    showtimeId: SHOWTIME_ID,
    status: 'PENDING_PAYMENT',
    performanceTitle: 'E2E Recovery Show',
    posterUrl: null,
    showDateTime: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
    venue: 'E2E Hall',
    seats: [{
      seatId: 'A-1', seatKey: '1F:A-1', floorKey: '1F', floorLabel: '1층',
      tierName: 'VIP', row: 'A', number: '1', price: 50000,
    }],
    totalAmount: 52000,
    paymentDeadlineAt: new Date(now + 5 * 60_000).toISOString(),
    paymentInfo: null,
    checkoutPaymentMethod: CARD,
    checkoutStartedAt: null,
    ...overrides,
  };
}

/** A resumed Prepared Checkout whose prepare and handoff only count calls. */
async function mockResumedOrder(
  page: Page,
  order: ReturnType<typeof preparedOrder>,
  calls: { prepare: number; branch: number },
) {
  // Anything not answered below fails here instead of reaching a local API.
  await page.route('**/api/v1/**', (route) => fulfillJson(route, 404, { statusCode: 404, message: 'not mocked' }));
  await mockAuthenticatedSession(page);
  await page.route('**/api/runtime-flags', (route) => fulfillJson(route, 200, { bookingEnabled: true }));
  await page.route('https://js.tosspayments.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: FAKE_TOSS_SDK }),
  );
  await page.route('**/api/v1/reservations?orderId=**', (route) => fulfillJson(route, 200, order));
  await page.route('**/api/v1/reservations/prepare', async (route) => {
    calls.prepare += 1;
    await fulfillJson(route, 403, { statusCode: 403, message: '대기열 입장 시간이 만료되었습니다' });
  });
  await page.route('**/api/v1/payments/branch', async (route) => {
    calls.branch += 1;
    await fulfillJson(route, 403, { statusCode: 403, message: '대기열 입장 인증이 필요합니다' });
  });
}

/** Checkout notices only: Next.js' route announcer is an `alert` outside the page content. */
function checkoutNotices(page: Page) {
  return page.getByRole('main').getByRole('alert');
}

async function agreeToAllTerms(page: Page) {
  await page.getByLabel('전체 동의').click();
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __tossAgreementHandlers?: unknown[] }
  ).__tossAgreementHandlers?.length ?? 0)).toBeGreaterThan(0);
  await page.evaluate(() => (window as unknown as { __tossAgree: () => void }).__tossAgree());
}

async function mockAuthenticatedSession(page: Page) {
  await page.route('**/api/v1/auth/refresh', (route) =>
    fulfillJson(route, 200, { accessToken: 'booking-recovery-access-token' }),
  );
  await page.route('**/api/v1/users/me', (route) =>
    fulfillJson(route, 200, {
      id: 'booking-recovery-user',
      email: 'booking-recovery-user@example.test',
      name: 'Booking Recovery User',
      phone: '+821012345678',
      gender: 'unspecified',
      country: 'KR',
      birthDate: '1990-01-01',
      preferredLocale: 'ko',
      isEmailVerified: true,
      isPhoneVerified: true,
      marketingConsent: false,
      role: 'user',
      createdAt: '2026-05-20T00:00:00.000Z',
    }),
  );
}

async function fulfillJson(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}
