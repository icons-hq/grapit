import { Module } from '@nestjs/common';
import { AxReadController } from './ax-read.controller.js';
import { AxReadGuard } from './ax-read.guard.js';
import { AxReadService } from './ax-read.service.js';

@Module({
  controllers: [AxReadController],
  providers: [AxReadService, AxReadGuard],
})
export class AxReadModule {}
