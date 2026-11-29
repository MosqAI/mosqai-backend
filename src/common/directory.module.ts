// Service health check. (Reports live in intelligence/.)
import { Controller, Get, Module } from '@nestjs/common';
import { AiService } from '../ai/ai.service.js';
import { Public } from '../auth/auth.decorators.js';
import { MqttService } from '../mqtt/mqtt.service.js';
import { PrismaService } from '../prisma/prisma.module.js';

@Controller('health')
class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly ai: AiService,
  ) {}

  @Public()
  @Get()
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    return {
      status: 'ok',
      database: 'up',
      mqtt: this.mqtt.connected ? 'up' : 'down',
      ai: await this.ai.status(),
    };
  }
}

@Module({ controllers: [HealthController] })
export class DirectoryModule {}
