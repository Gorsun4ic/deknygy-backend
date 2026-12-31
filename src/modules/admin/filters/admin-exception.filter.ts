import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import type { Request, Response } from 'express';

@Catch()
export class AdminExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(AdminExceptionFilter.name);

  constructor(adapterHost?: HttpAdapterHost) {
    super(adapterHost?.httpAdapter);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request | undefined>();
    const response = ctx.getResponse<Response | undefined>();

    const path = request?.path ?? request?.url ?? '';
    const isAdminRoute =
      path === '/api/admin' || path.startsWith('/api/admin/');

    if (!isAdminRoute && this.applicationRef) {
      super.catch(exception, host);
      return;
    }

    if (!response) {
      return;
    }

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let code: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else if (body && typeof body === 'object') {
        const obj = body as {
          code?: unknown;
          error?: unknown;
          message?: unknown;
        };
        if (typeof obj.code === 'string' && obj.code.length > 0) {
          code = obj.code;
        }
        if (
          typeof obj.error === 'string' &&
          obj.error.length > 0 &&
          typeof obj.message !== 'string' &&
          !Array.isArray(obj.message)
        ) {
          message = obj.error;
        } else if (typeof obj.message === 'string') {
          message = obj.message;
        } else if (Array.isArray(obj.message) && obj.message.length > 0) {
          message = obj.message.map(String).join('; ');
        } else {
          message = exception.message;
        }
      } else {
        message = exception.message;
      }
    } else if (exception instanceof Error) {
      this.logger.error(
        `Unhandled admin API error on ${request?.method ?? 'UNKNOWN'} ${path}: ${exception.message}`,
        exception.stack,
      );
      message = 'Internal server error';
    } else {
      this.logger.error(
        `Unhandled non-Error exception on ${request?.method ?? 'UNKNOWN'} ${path}`,
      );
    }

    response
      .status(status)
      .json(code ? { code, error: message } : { error: message });
  }
}
