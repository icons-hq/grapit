import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { createHash, randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nestjs';
import { PasswordResetEmail, getPasswordResetCopy } from './templates/password-reset.js';
import { isSupportedLocale, type SupportedLocale } from '@grabit/shared';
import { qrEmailCopy } from './templates/qr-ticket-copy.js';
import { EmailVerificationEmail } from './templates/email-verification.js';
import { emailVerificationCopy, type EmailVerificationLocale } from './templates/email-verification.copy.js';

export interface SendEmailResult {
  success: boolean;
  id?: string;
  error?: string;
}

export interface SendQrTicketReminderEmailInput {
  reservationNumber: string;
  performanceTitle: string;
  showDateTime: string;
  venue: string;
  /** Every active seat of the reservation, in seat order. */
  seatLabels: string[];
  charge?: { currency: string; amount: number };
  ticketUrl: string;
  locale?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// [Phase 15 WR-01] Bounded in-process retry for transient Resend failures.
// auth.service intentionally swallows the result for enumeration defense, so a
// single transient failure (rate limit, 5xx, network blip) leaves the user
// without a reset link. Resend documents these classes as retryable; cap at 3
// attempts with exponential backoff. For reset emails, a short provider Retry-After
// takes precedence and each individual send has a bounded timeout.
const MAX_SEND_ATTEMPTS = 3;
const RETRY_BASE_MS = 250;
const RETRYABLE_ERROR = (msg: string): boolean =>
  /rate.?limit|timeout|temporar|5\d\d|ECONN|ETIMEDOUT/i.test(msg);

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly resend: Resend | null;
  private readonly from: string;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('RESEND_API_KEY');
    const fromEmail = this.configService.get<string>('RESEND_FROM_EMAIL');
    const nodeEnv = this.configService.get<string>('NODE_ENV');
    // Tighten production check: anything except development/test requires the key.
    // Prevents staging/preview environments (NODE_ENV=staging) from silently
    // falling back to dev-mock and writing reset tokens to shared logs.
    const isNonDev = nodeEnv !== 'development' && nodeEnv !== 'test';

    // Phase 7 REDIS_URL hard-fail 원칙 복제 (RESEARCH §Example 3).
    // Silent console.log fallback in production would swallow missed password
    // reset emails and make misconfiguration look like a transient issue.
    if (isNonDev && !apiKey) {
      throw new Error(
        '[email] RESEND_API_KEY is required outside development/test environments. ' +
          'Silent console.log fallback is disabled to prevent missed password reset emails. ' +
          'Check Cloud Run secret binding.',
      );
    }

    // REVIEWS.md MED: RESEND_FROM_EMAIL must also be hard-required outside dev/test.
    // onboarding@resend.dev fallback is dev-only (phishing + deliverability risk).
    if (isNonDev) {
      if (!fromEmail || !EMAIL_PATTERN.test(fromEmail)) {
        throw new Error(
          '[email] RESEND_FROM_EMAIL must be a valid email outside development/test. ' +
            `Received: ${fromEmail ?? '<unset>'}. ` +
            'Phishing/deliverability risk — configure a verified sender in Resend dashboard.',
        );
      }
      this.from = fromEmail;
    } else {
      this.from = fromEmail ?? 'onboarding@resend.dev';
    }

    if (apiKey === undefined) {
      this.resend = null;
      this.logger.warn('Email Service running in DEV MOCK mode (no RESEND_API_KEY)');
    } else {
      this.resend = new Resend(apiKey);
    }
  }

  async sendRefundAccountNotice(to: string, url: string, locale: SupportedLocale, requestId: string): Promise<SendEmailResult> {
    const messages = {
      ko: ['환불받을 계좌를 확인해 주세요', '요청하신 환불을 진행하는 중에 은행에서 계좌 정보를 확인할 수 없었습니다. 아래 예매 상세에 로그인해 본인 명의의 계좌를 다시 입력해 주세요. 처음 접수한 금액으로 환불을 이어갑니다. 계좌 정보는 그랩잇 사이트에서만 입력해 주세요.'],
      en: ['Please check your refund account', 'Your bank could not verify the account for your refund. Sign in to your Grabit booking below and enter a bank account in your name. Your original refund amount still applies. Enter your bank details only on the Grabit website.'],
      th: ['กรุณาตรวจสอบบัญชีรับเงินคืน', 'ธนาคารไม่สามารถยืนยันบัญชีรับเงินคืนของคุณได้ กรุณาเข้าสู่ระบบผ่านหน้ารายละเอียดการจองด้านล่างและกรอกบัญชีที่เป็นชื่อของคุณ ยอดเงินคืนเดิมยังคงเดิม โปรดกรอกข้อมูลบัญชีบนเว็บไซต์ Grabit เท่านั้น'],
      'zh-CN': ['请核对退款账户', '银行未能核实您的退款账户。请登录下方的 Grabit 预订详情，重新填写您本人名下的银行账户。我们将按原申请金额继续退款。请仅在 Grabit 网站填写银行信息。'],
    };
    if (!this.resend) return { success: true };
    const [title, message] = messages[locale];
    const sendOptions = { idempotencyKey: 'refund-account/' + requestId, signal: AbortSignal.timeout(8000) };
    const { data, error } = await this.resend.emails.send({ from: this.from, to, subject: '[Grabit] ' + title,
      text: message + '\n\n' + url }, sendOptions);
    return error || !data?.id ? { success: false } : { success: true, id: data.id };
  }

  async sendPasswordResetEmail(to: string, resetLink: string, locale: SupportedLocale = 'ko'): Promise<SendEmailResult> {
    if (this.resend === null) {
      this.logger.log(`DEV EMAIL: password reset link for ${to}: ${resetLink}`);
      return { success: true };
    }

    const toDomain = to.split('@')[1] ?? 'unknown';

    const idempotencyKey = 'password-reset/' + randomUUID();
    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
      // SDK transport failures are error results; preparing a React email can reject before a request.
      const sendOptions = { idempotencyKey, signal: AbortSignal.timeout(3_000) };
      const { data, error, headers } = await this.resend.emails.send({
        from: this.from,
        to,
        subject: getPasswordResetCopy(locale).subject,
        react: PasswordResetEmail({ resetLink, locale }),
      }, sendOptions).catch(() => ({
        data: null, headers: null, error: { name: 'email_render_error', statusCode: null, message: 'Unable to prepare password reset email' },
      }));

      if (!error && data?.id) {
        if (attempt > 1) {
          this.logger.log(`Resend recovered on attempt ${attempt} (toDomain=${toDomain})`);
        }
        return { success: true, id: data.id };
      }

      const message = error?.message ?? 'Missing email delivery receipt';
      const status = error?.statusCode;
      const transient = status == null
        ? error?.name === 'application_error' || RETRYABLE_ERROR(message)
        : status >= 500 || error?.name === 'rate_limit_exceeded' || error?.name === 'concurrent_idempotent_requests';
      // Respect the server's delay; a longer wait belongs to the user's next request.
      const retryAfterSeconds = Number(headers?.['retry-after']);
      const delayMs = Math.max(RETRY_BASE_MS * 2 ** (attempt - 1),
        Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1_000 : 0);
      if (attempt === MAX_SEND_ATTEMPTS || !transient || delayMs > 2_000) {
        this.logger.error(
          `Resend send failed for ${toDomain} after ${attempt} attempt(s): ${message}`,
        );
        // [Phase 15 D-11] auth.service intentionally swallows result for enumeration defense; capture here for ops visibility.
        Sentry.withScope((scope) => {
          scope.setTag('component', 'email-service');
          scope.setTag('provider', 'resend');
          scope.setLevel('error');
          scope.setContext('email', {
            from: this.from,
            toDomain,
            attempts: attempt,
          });
          Sentry.captureException(new Error(`Resend send failed: ${message}`));
        });
        return { success: false, error: message };
      }

      this.logger.warn(
        `Resend transient error on attempt ${attempt}/${MAX_SEND_ATTEMPTS} (toDomain=${toDomain}): ${message} — retrying in ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    // Unreachable: loop body returns on every attempt outcome (success, non-retryable, or final-attempt exhaustion).
    throw new Error('email retry loop exited unexpectedly');
  }

  async sendEmailVerificationEmail(
    to: string,
    verificationCode: string,
    locale: string = 'ko',
  ): Promise<SendEmailResult> {
    const resolvedLocale = resolveEmailVerificationLocale(locale);
    const copy = emailVerificationCopy[resolvedLocale];

    if (this.resend === null) {
      const toDomain = to.split('@')[1] ?? 'unknown';
      this.logger.log(`DEV EMAIL: email verification requested for ${toDomain} (${resolvedLocale})`);
      return { success: true };
    }

    const toDomain = to.split('@')[1] ?? 'unknown';

    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
      const { data, error } = await this.resend.emails.send({
        from: this.from,
        to,
        subject: copy.subject,
        react: EmailVerificationEmail({ verificationCode, locale: resolvedLocale }),
      });

      if (!error) {
        if (attempt > 1) {
          this.logger.log(`Resend recovered on attempt ${attempt} (toDomain=${toDomain})`);
        }
        return { success: true, id: data?.id };
      }

      const isFinalAttempt = attempt === MAX_SEND_ATTEMPTS;
      const isTransient = RETRYABLE_ERROR(error.message);

      if (isFinalAttempt || !isTransient) {
        this.logger.error(
          `Resend verification send failed for ${toDomain} after ${attempt} attempt(s): ${error.message}`,
        );
        Sentry.withScope((scope) => {
          scope.setTag('component', 'email-service');
          scope.setTag('provider', 'resend');
          scope.setTag('emailType', 'verification');
          scope.setLevel('error');
          scope.setContext('email', {
            from: this.from,
            toDomain,
            attempts: attempt,
          });
          Sentry.captureException(new Error(`Resend verification send failed: ${error.message}`));
        });
        return { success: false, error: error.message };
      }

      const delayMs = RETRY_BASE_MS * 2 ** (attempt - 1);
      this.logger.warn(
        `Resend transient verification error on attempt ${attempt}/${MAX_SEND_ATTEMPTS} (toDomain=${toDomain}): ${error.message} — retrying in ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    throw new Error('email verification retry loop exited unexpectedly');
  }

  async sendWalletUpdate(to: string, subject: string, text: string, idempotencyKey: string): Promise<SendEmailResult> {
    if (!this.resend) return { success: true };
    const options = { idempotencyKey, signal: AbortSignal.timeout(5_000) };
    const { data, error } = await this.resend.emails.send({ from: this.from, to, subject, text }, options);
    return error ? { success: false, error: error.name } : { success: true, id: data?.id };
  }

  qrTicketReminderPayloadHash(to: string, input: SendQrTicketReminderEmailInput): string {
    return hashQrTicketReminderRequest(buildQrTicketReminderRequest(this.from, to, input));
  }

  async sendQrTicketReminderEmail(
    to: string,
    input: SendQrTicketReminderEmailInput,
    options?: { idempotencyKey: string; payloadHash: string },
  ): Promise<SendEmailResult> {
    const request = buildQrTicketReminderRequest(this.from, to, input);
    if (options && hashQrTicketReminderRequest(request) !== options.payloadHash) {
      return { success: false, error: 'QR_REMINDER_PAYLOAD_CHANGED' };
    }

    if (this.resend === null) {
      const toDomain = to.split('@')[1] ?? 'unknown';
      this.logger.log(
        `DEV EMAIL: QR ticket reminder requested for ${toDomain} (${input.locale ?? 'ko'})`,
      );
      return { success: true };
    }

    const toDomain = to.split('@')[1] ?? 'unknown';

    const idempotencyKey = options?.idempotencyKey;
    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
      // The pinned SDK forwards request options to fetch. Bound each attempt
      // below the database lease and the bounded worker's run window.
      const sendOptions = { idempotencyKey, signal: AbortSignal.timeout(10_000) };
      const { data, error } = await this.resend.emails.send(request, sendOptions);

      if (!error) {
        if (attempt > 1) {
          this.logger.log(`Resend recovered on attempt ${attempt} (toDomain=${toDomain})`);
        }
        return { success: true, id: data?.id };
      }

      const isFinalAttempt = attempt === MAX_SEND_ATTEMPTS;
      const isTransient = RETRYABLE_ERROR(error.message);

      if (isFinalAttempt || !isTransient) {
        this.logger.error(
          `Resend QR reminder send failed for ${toDomain} after ${attempt} attempt(s): ${error.message}`,
        );
        Sentry.withScope((scope) => {
          scope.setTag('component', 'email-service');
          scope.setTag('provider', 'resend');
          scope.setTag('emailType', 'qr-reminder');
          scope.setLevel('error');
          scope.setContext('email', {
            from: this.from,
            toDomain,
            attempts: attempt,
          });
          Sentry.captureException(new Error(`Resend QR reminder send failed: ${error.message}`));
        });
        return { success: false, error: error.message };
      }

      const delayMs = RETRY_BASE_MS * 2 ** (attempt - 1);
      this.logger.warn(
        `Resend transient QR reminder error on attempt ${attempt}/${MAX_SEND_ATTEMPTS} (toDomain=${toDomain}): ${error.message} — retrying in ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    throw new Error('qr reminder retry loop exited unexpectedly');
  }
}

function buildQrTicketReminderRequest(from: string, to: string, input: SendQrTicketReminderEmailInput) {
  const locale = input.locale && isSupportedLocale(input.locale) ? input.locale : 'ko';
  const copy = qrEmailCopy[locale];
  const formattedTime = new Intl.DateTimeFormat(locale === 'ko' ? 'ko-KR' : locale, {
    calendar: 'gregory',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Seoul',
  }).format(new Date(input.showDateTime));

  const showDateTime = locale === 'ko' ? formattedTime : `${formattedTime} (KST)`;
  const html = [
    `<div${locale === 'ko' ? '' : ` lang="${locale}"`} style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;line-height:1.6;color:#111827">`,
    `<h1 style="font-size:20px;margin:0 0 16px">${copy.title}</h1>`,
    `<p style="margin:0 0 12px">${copy.introduction(escapeHtml(input.performanceTitle))}</p>`,
    `<p style="margin:0 0 4px">${copy.reservation}: <strong>${escapeHtml(input.reservationNumber)}</strong></p>`,
    `<p style="margin:0 0 4px">${copy.date}: ${escapeHtml(showDateTime)}</p>`,
    `<p style="margin:0 0 16px">${copy.venue}: ${escapeHtml(input.venue)}</p>`,
    input.charge ? `<p>${copy.paid}: ${new Intl.NumberFormat(locale, { style: 'currency', currency: input.charge.currency }).format(input.charge.amount)}</p>` : '',
    `<p>${copy.seats}: ${input.seatLabels.map(escapeHtml).join(', ')}</p>`,
    `<p><a href="${escapeHtml(input.ticketUrl)}">${copy.link}</a></p>`,
    '</div>',
  ].join('');

  return { from, to, subject: `[Grabit] ${copy.title} - ${input.performanceTitle}`, html };
}

function hashQrTicketReminderRequest(request: ReturnType<typeof buildQrTicketReminderRequest>): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

function resolveEmailVerificationLocale(locale: string): EmailVerificationLocale {
  return locale in emailVerificationCopy ? (locale as EmailVerificationLocale) : 'ko';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
