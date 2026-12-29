import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

export function constantTimeTokenEquals(
  provided: string,
  expected: string,
): boolean {
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(@Optional() private readonly configService?: ConfigService) {}

  private getAdminSecret(): string {
    return (
      this.configService?.get<string>('ADMIN_SECRET') ??
      process.env.ADMIN_SECRET ??
      ''
    ).trim();
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();

    if (request.method === 'OPTIONS') {
      return true;
    }

    const expectedSecret = this.getAdminSecret();
    if (!expectedSecret) {
      throw new UnauthorizedException('Admin API secret is not configured.');
    }

    const authHeader = request.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Missing or invalid Authorization header.',
      );
    }

    const providedToken = authHeader.slice('Bearer '.length).trim();
    if (
      !providedToken ||
      !constantTimeTokenEquals(providedToken, expectedSecret)
    ) {
      throw new UnauthorizedException('Invalid admin secret.');
    }

    return true;
  }
}
