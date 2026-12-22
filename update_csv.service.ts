import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get()
  getRoot() {
    return {
      status: 'ok',
      service: 'DeKnyhy Backend API',
      endpoints: ['/book', '/user', '/analytics', '/tasks'],
    };
  }

  @Get('health')
  getHealth() {
    return { status: 'ok' };
  }
}
