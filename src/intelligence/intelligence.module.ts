import {
  Body,
  Controller,
  Get,
  Header,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { AUTHORITY_ROLES, CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { LiveAccountGuard } from '../health/live-account.guard.js';
import { IntelligenceService } from './intelligence.service.js';
import { generateSchema, ReportsService } from './reports.service.js';

// Fixed periods only: arbitrary date windows would let small numbers be found by subtraction.
const days = z.coerce
  .number()
  .refine((n) => [7, 30, 90, 365].includes(n), 'Use 7, 30, 90 or 365 days')
  .default(30);
const periodQuery = z.object({ days });
const mapQuery = z.object({ days, disease: z.string().max(40).optional() });
const surveillanceQuery = z.object({
  days,
  disease: z.string().max(40).optional(),
  area: z.string().max(120).optional(),
  classification: z.enum(['SUSPECTED', 'TEST_CONFIRMED', 'UNVERIFIED', 'TESTED_NEGATIVE']).optional(),
  status: z.enum(['OPEN', 'DUE', 'FINISHED']).optional(),
});

@Controller('intelligence')
@Roles(...AUTHORITY_ROLES)
@UseGuards(LiveAccountGuard)
class IntelligenceController {
  constructor(private readonly intelligence: IntelligenceService) {}

  @Get('overview')
  overview(@Query(new ZodPipe(periodQuery)) q: z.infer<typeof periodQuery>) {
    return this.intelligence.overview(q.days);
  }

  @Get('surveillance')
  surveillance(@Query(new ZodPipe(surveillanceQuery)) q: z.infer<typeof surveillanceQuery>) {
    return this.intelligence.surveillance(q);
  }

  @Get('map')
  map(@Query(new ZodPipe(mapQuery)) q: z.infer<typeof mapQuery>) {
    return this.intelligence.map(q.days, q.disease);
  }

  @Get('devices')
  devices(@Query(new ZodPipe(periodQuery)) q: z.infer<typeof periodQuery>) {
    return this.intelligence.deviceActivity(q.days);
  }

  @Get('households')
  households(@CurrentUser() u: AuthUser) {
    return this.intelligence.households(u.role !== 'AUTHORITY_VIEWER');
  }

  @Get('households/:code')
  @Roles('AUTHORITY_ADMIN', 'ADMIN')
  household(@CurrentUser() u: AuthUser, @Param('code') code: string) {
    return this.intelligence.household(u.id, code);
  }
}

@Controller('reports')
@Roles(...AUTHORITY_ROLES)
@UseGuards(LiveAccountGuard)
class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get()
  list() {
    return this.reports.list();
  }

  @Post()
  @Roles('AUTHORITY_ADMIN', 'ADMIN')
  generate(@CurrentUser() u: AuthUser, @Body(new ZodPipe(generateSchema)) b: z.infer<typeof generateSchema>) {
    return this.reports.generate(u.id, b);
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.reports.get(id);
  }

  @Get(':id/csv')
  @Header('content-type', 'text/csv; charset=utf-8')
  csv(@Param('id', ParseUUIDPipe) id: string) {
    return this.reports.csv(id);
  }
}

@Module({
  controllers: [IntelligenceController, ReportsController],
  providers: [IntelligenceService, ReportsService, LiveAccountGuard],
})
export class IntelligenceModule {}
