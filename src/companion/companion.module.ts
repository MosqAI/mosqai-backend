import { Body, Controller, HttpCode, Injectable, Module, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ActivityModule, ActivityService } from '../activity/activity.module.js';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import type { DiseaseContent } from '../health/catalog.js';
import { HouseholdHealthModule } from '../health/health.module.js';
import { HealthService, reportUpdateSchema } from '../health/health.service.js';
import { LiveAccountGuard } from '../health/live-account.guard.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { respond, stateSchema } from './engine.js';

const chatSchema = z.strictObject({
  message: z.string().trim().min(1).max(600),
  state: stateSchema.nullable().default(null),
  language: z.enum(['en', 'fr', 'rw']).default('en'),
});

/** Messages are processed and discarded: never stored, logged or sent to another service. */
@Injectable()
class CompanionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly health: HealthService,
  ) {}

  async chat(userId: string, input: z.infer<typeof chatSchema>) {
    const [insights, diseases, reports, household] = await Promise.all([
      this.activity.insights(userId),
      this.prisma.disease.findMany({ where: { status: 'ACTIVE' }, orderBy: { sortOrder: 'asc' } }),
      this.health.reports(userId),
      this.health.find(userId),
    ]);
    const { update, ...out } = respond(input.message, input.state, {
      lang: input.language,
      insights,
      reports,
      registered: household !== null,
      diseases: diseases.map((d) => ({
        ...d,
        validated: d.reviewedAt !== null,
        content: d.content as unknown as DiseaseContent,
      })),
    });
    if (update)
      await this.health.updateReport(userId, update.reportId, reportUpdateSchema.parse(update.patch), 'COMPANION');
    return { ...out, saved: update !== undefined };
  }
}

@Controller('me/companion')
@Roles('OWNER')
@UseGuards(LiveAccountGuard)
class CompanionController {
  constructor(private readonly companion: CompanionService) {}

  @Post()
  @HttpCode(200)
  chat(@CurrentUser() u: AuthUser, @Body(new ZodPipe(chatSchema)) b: z.infer<typeof chatSchema>) {
    return this.companion.chat(u.id, b);
  }
}

@Module({
  imports: [ActivityModule, HouseholdHealthModule],
  controllers: [CompanionController],
  providers: [CompanionService],
})
export class CompanionModule {}
