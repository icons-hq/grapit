import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Logger,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Public } from '../../common/decorators/public.decorator.js';
import { ROUTE_THROTTLES } from '../traffic/route-throttles.js';
import { AxReadGuard } from './ax-read.guard.js';
import {
  AX_COLUMN_PATTERN,
  AX_TABLE_PATTERN,
  AxReadInvalid,
  AxReadService,
} from './ax-read.service.js';

const axReadSchema = z
  .object({
    table: z.string().regex(AX_TABLE_PATTERN).nullish(),
    columns: z.array(z.string().regex(AX_COLUMN_PATTERN)).max(200).nullish(),
    after: z.object({ at: z.unknown(), key: z.unknown() }).nullish(),
    where: z.record(z.array(z.unknown()).max(1000)).nullish(),
    limit: z.number().int().min(1).max(1000).default(500),
    settled: z.boolean().nullish(),
  })
  .strict();

/**
 * Read route for AX, the company's internal work platform (ax-read.service.ts). Read-only.
 * `@Public()` skips the JWT guard; AxReadGuard checks the bearer secret instead. The edge Worker
 * additionally answers 404 on this path unless the caller is an allowed AX address.
 * GET takes table, columns and limit only: `after` and `where` carry values and go in a POST body,
 * because URLs end up in access logs.
 */
@Controller('internal/ax')
@Public()
@UseGuards(AxReadGuard)
@Throttle({ default: ROUTE_THROTTLES.axRead })
export class AxReadController {
  private readonly logger = new Logger(AxReadController.name);

  constructor(private readonly axRead: AxReadService) {}

  @Get('data')
  @Header('cache-control', 'no-store')
  get(@Query() query: Record<string, unknown>) {
    if ('where' in query || 'after' in query) return this.run(null);
    const columns = typeof query['columns'] === 'string' ? query['columns'].split(',').filter(Boolean) : null;
    return this.run({
      table: query['table'] ?? null,
      columns,
      limit: query['limit'] === undefined ? 500 : Number(query['limit']),
    });
  }

  @Post('data')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  post(@Body() body: unknown) {
    return this.run(body);
  }

  private async run(input: unknown) {
    const parsed = axReadSchema.safeParse(input);
    if (!parsed.success) return this.reject(input);
    const { table, columns, after, where, limit, settled } = parsed.data;
    try {
      if (!table) return await this.axRead.catalog();
      return await this.axRead.read({
        table,
        columns: columns ?? null,
        after: after ?? null,
        where: where ?? null,
        limit,
        settled: settled ?? null,
      });
    } catch (error) {
      if (error instanceof AxReadInvalid) return this.reject(input);
      this.logger.error(`AX read failed: ${error instanceof Error ? error.message : String(error)}`);
      await this.axRead.note('failed', input);
      throw new BadGatewayException({ message: 'read_failed', error: 'read_failed' });
    }
  }

  private async reject(input: unknown): Promise<never> {
    await this.axRead.note('rejected', input);
    throw new BadRequestException({ message: 'invalid_request', error: 'invalid_request' });
  }
}
