import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  StreamableFile,
  Req,
  Res,
} from '@nestjs/common';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { AdminCapabilitiesGuard } from '../../common/guards/admin-capabilities.guard.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { AdminCapabilities } from '../../common/decorators/admin-capabilities.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import {
  adminBookingListQuerySchema,
  adminRefundSchema,
  adminReservationExportFilterSchema,
  adminSeatOperationRequestSchema,
  type AdminBookingListQueryInput,
  type AdminRefundInput,
  type AdminRefundResult,
  type AdminReservationExportFilter,
  type AdminSeatOperationRequest,
} from '@grabit/shared';
import { resolveTrustedRequestIp } from '../../common/request-ip.js';
import { AdminBookingService } from './admin-booking.service.js';

const manualOpenSchema = adminSeatOperationRequestSchema.pick({
  reason: true,
  confirmed: true,
});

type ManualOpenInput = Pick<AdminSeatOperationRequest, 'reason' | 'confirmed'>;

const adminRefundPreviewQuerySchema = z.object({
  confirmedPartialRefundAttemptAt: z.string().datetime().optional(),
  fullRefundOverride: z.preprocess(
    (value) => value === true || value === 'true',
    z.boolean().default(false),
  ),
  enteredTicketOverride: z.preprocess(
    (value) => value === true || value === 'true',
    z.boolean().default(false),
  ),
});

type AdminRefundPreviewQuery = z.infer<typeof adminRefundPreviewQuerySchema>;

@Controller('admin')
@UseGuards(RolesGuard)
@Roles('admin')
export class AdminBookingController {
  constructor(
    private readonly adminBookingService: AdminBookingService,
  ) {}

  @Get('bookings')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('reservations.read')
  async listBookings(
    @Query(new ZodValidationPipe(adminBookingListQuerySchema))
    query: AdminBookingListQueryInput,
  ) {
    return this.adminBookingService.getBookings({
      ...query,
      reservationStatus: query.reservationStatus ?? query.status,
    });
  }

  @Get('bookings/:id')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('reservations.read')
  async getBookingDetail(@Param('id') id: string) {
    return this.adminBookingService.getBookingDetail(id);
  }

  @Get('bookings/:id/support-evidence')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('reservations.read')
  getBookingSupportEvidence(@Param('id', new ZodValidationPipe(z.string().uuid())) id: string) {
    return this.adminBookingService.getBookingSupportEvidence(id);
  }

  @Get('bookings/:id/refund-preview')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('refund.admin_refund')
  async getRefundPreview(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(adminRefundPreviewQuerySchema))
    query: AdminRefundPreviewQuery,
  ) {
    return this.adminBookingService.getRefundPreview(id, {
      fullRefundOverride: query.fullRefundOverride,
      enteredTicketOverride: query.enteredTicketOverride,
      ...(query.confirmedPartialRefundAttemptAt && { confirmedPartialRefundAttemptAt: query.confirmedPartialRefundAttemptAt }),
    });
  }

  @Post('bookings/export')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('reservations.export_raw')
  async exportBookings(
    @CurrentUser('id') operatorUserId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new ZodValidationPipe(adminReservationExportFilterSchema))
    body: AdminReservationExportFilter,
  ) {
    const result = await this.adminBookingService.exportReservations({
      actorUserId: operatorUserId,
      filters: {
        ...body,
        exportType:
          body.exportType === 'failed_cancelled_contacts'
            || body.exportType === 'active_ticket_manifest'
            ? body.exportType
            : 'raw_pii',
      },
      ipAddress: resolveTrustedRequestIp(request),
      userAgent: request.get('user-agent') ?? null,
    });

    response.set({
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="${result.filename}"`,
      'Cache-Control': 'no-store',
    });

    return new StreamableFile(Readable.from([result.csv]));
  }

  @Post('bookings/:id/refund')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('refund.admin_refund')
  async refundBooking(
    @Param('id') id: string,
    @CurrentUser('id') operatorUserId: string,
    @Body(new ZodValidationPipe(adminRefundSchema)) body: AdminRefundInput,
  ): Promise<AdminRefundResult> {
    // The response carries the actual refund outcome; PG rejection or pending
    // PG work must not be shown to the operator as a completed refund.
    return this.adminBookingService.refundBooking(id, operatorUserId, body.reason, {
      fullRefundOverride: body.fullRefundOverride,
      enteredTicketOverride: body.enteredTicketOverride,
      ...(body.confirmedPartialRefundAttemptAt && { confirmedPartialRefundAttemptAt: body.confirmedPartialRefundAttemptAt }),
      // Amounts confirmed in the preview; RefundService answers 409 when the
      // current quote differs (e.g. a fee tier boundary passed meanwhile).
      ...(body.expectedRefundableAmount !== undefined
        ? { expectedRefundableAmount: body.expectedRefundableAmount }
        : {}),
      ...(body.expectedProviderRefundAmountMinor !== undefined
        ? { expectedProviderRefundAmountMinor: body.expectedProviderRefundAmountMinor }
        : {}),
    });
  }

  @Post('bookings/:id/manual-open')
  @UseGuards(AdminCapabilitiesGuard)
  @AdminCapabilities('seat.manual_open')
  async manualOpenBooking(
    @Param('id') id: string,
    @CurrentUser('id') operatorUserId: string,
    @Body(new ZodValidationPipe(manualOpenSchema)) body: ManualOpenInput,
  ) {
    await this.adminBookingService.manualOpen(id, operatorUserId, body.reason);
    return { message: '좌석이 즉시 오픈되었습니다' };
  }
}
