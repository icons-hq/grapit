import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';

interface AxReadRequestLike {
  headers?: Record<string, string | string[] | undefined>;
}

/** Opaque secret: letters, digits, `_` and `-`, 16 to 128 characters. */
const OPAQUE_SECRET = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The only door of the AX read route: `Authorization: Bearer <AX_SYNC_SECRET>`.
 * Without a well-formed AX_SYNC_SECRET the route stays closed (401), so a deploy
 * alone exports nothing.
 */
@Injectable()
export class AxReadGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.configService.get<string>('AX_SYNC_SECRET', '').trim();
    const request = context.switchToHttp().getRequest<AxReadRequestLike>();
    const header = request.headers?.['authorization'];
    const given = Array.isArray(header) ? header[0] : header;
    if (!OPAQUE_SECRET.test(secret) || !given?.startsWith('Bearer ')) {
      throw new UnauthorizedException({ message: 'unauthorized', error: 'unauthorized' });
    }
    const expected = Buffer.from(secret);
    const actual = Buffer.from(given.slice('Bearer '.length));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new UnauthorizedException({ message: 'unauthorized', error: 'unauthorized' });
    }
    return true;
  }
}
