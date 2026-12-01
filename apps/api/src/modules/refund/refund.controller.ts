import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Request } from '@nestjs/common';
import { cancelReservationSchema, refundAccountCorrectionSchema, type CancelReservationInput, type RefundAccountCorrectionInput } from '@grabit/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import { RefundService } from './refund.service.js';
import { RefundAccountCorrectionService } from './refund-account-correction.service.js';

@Controller()
export class RefundController {
  constructor(private readonly refundService: RefundService, private readonly accountCorrections: RefundAccountCorrectionService) {}

  @Post('reservations/:id/refund/account')
  correctAccount(@Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(refundAccountCorrectionSchema)) input: RefundAccountCorrectionInput,
    @Request() req: { user: { id: string } }) {
    return this.accountCorrections.submit(id, req.user.id, input);
  }

  @Get('reservations/:id/refund-preview')
  async getRefundPreview(
    @Param('id') reservationId: string,
    @Request() req: { user: { id: string } },
  ) {
    return this.refundService.getRefundPreview(reservationId, req.user.id);
  }

  @Post('reservations/:id/refund')
  async requestRefund(
    @Param('id') reservationId: string,
    @Body(new ZodValidationPipe(cancelReservationSchema)) body: CancelReservationInput,
    @Request() req: { user: { id: string } },
  ) {
    return this.refundService.requestRefund(reservationId, req.user.id, body.reason, body);
  }
}
