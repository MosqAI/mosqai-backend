// What devices observed and did: owner insights, notifications and operating history.
import {
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { addDays, DAY, dayStart, isoDay, kigaliDay } from '../common/kigali.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { LiveAccountGuard } from '../health/live-account.guard.js';
import { CHECK_IN_DAYS } from '../health/health.service.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { publicSchedule } from '../schedules/schedules.module.js';

const total = (r: { anopheles: number; culex: number; aedes: number; other: number; unidentified: number }) =>
  r.anopheles + r.culex + r.aedes + r.other + r.unidentified;

/** Below these a "change" would mostly be noise. */
const MIN_REPORTED_DAYS = 3;
const MIN_CAPTURES = 20;

@Injectable()
export class ActivityService {
  constructor(private readonly prisma: PrismaService) {}

  async insights(userId: string, days = 7) {
    const devices = await this.prisma.device.findMany({
      where: { ownerId: userId, type: { not: 'WEATHER_SENSOR' } },
    });
    const ids = devices.map((d) => d.id);
    const today = kigaliDay();
    const start = addDays(today, -days);
    const before = addDays(start, -days);
    const [rows, latest] = await Promise.all([
      this.prisma.captureDay.findMany({ where: { deviceId: { in: ids }, reported: true, date: { gte: before } } }),
      this.prisma.image.findFirst({
        where: { deviceId: { in: ids } },
        orderBy: { capturedAt: 'desc' },
        include: { aiResults: { orderBy: { createdAt: 'desc' }, take: 1, include: { detections: true } } },
      }),
    ]);
    const now = rows.filter((r) => r.date >= start && r.date < today);
    const prev = rows.filter((r) => r.date < start);
    const todayRows = rows.filter((r) => r.date.getTime() === today.getTime());
    const sum = (list: typeof rows) => list.reduce((a, r) => a + total(r), 0);
    const reportedDays = (list: typeof rows) => new Set(list.map((r) => r.date.getTime())).size;

    const enough =
      reportedDays(now) >= MIN_REPORTED_DAYS &&
      reportedDays(prev) >= MIN_REPORTED_DAYS &&
      sum(prev) > 0 &&
      sum(now) + sum(prev) >= MIN_CAPTURES;
    const species = { ANOPHELES: 0, AEDES: 0, CULEX: 0, OTHER: 0, UNIDENTIFIED: 0 };
    for (const r of now) {
      species.ANOPHELES += r.anopheles;
      species.AEDES += r.aedes;
      species.CULEX += r.culex;
      species.OTHER += r.other;
      species.UNIDENTIFIED += r.unidentified;
    }
    const result = latest?.aiResults[0];
    return {
      days,
      devices: devices.length,
      reportingDevices: devices.filter((d) => d.status !== 'OFFLINE').length,
      isDemo: devices.some((d) => d.isDemo),
      total: sum(now),
      previousTotal: prev.length ? sum(prev) : null,
      today: todayRows.length ? sum(todayRows) : null,
      change: enough ? sum(now) / now.length / (sum(prev) / prev.length) - 1 : null,
      coverage: devices.length ? now.length / (devices.length * days) : 0,
      species,
      daily: Array.from({ length: days }, (_, i) => {
        const date = addDays(start, i);
        const list = now.filter((r) => r.date.getTime() === date.getTime());
        return { date: isoDay(date), captures: list.length ? sum(list) : null };
      }),
      latest: latest
        ? {
            id: latest.id,
            deviceId: latest.deviceId,
            capturedAt: latest.capturedAt,
            species: result?.detections[0]?.species ?? null,
            mosquitoes: result ? result.detections.length || (result.mosquitoCount ?? 0) : null,
          }
        : null,
    };
  }

  async notifications(userId: string) {
    const now = new Date();
    const today = kigaliDay(now);
    const [user, devices, household] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId } }),
      this.prisma.device.findMany({ where: { ownerId: userId }, select: { id: true, nickname: true } }),
      this.prisma.household.findUnique({
        where: { userId },
        include: {
          reports: {
            where: { followUpDueAt: { lte: now }, progress: { in: ['OPEN', 'IMPROVING'] } },
            include: { disease: true },
          },
          checkIns: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
    ]);
    const ids = devices.map((d) => d.id);
    const name = (id: string) => devices.find((d) => d.id === id)?.nickname ?? id;
    const [events, rollups, images] = await Promise.all([
      this.prisma.deviceEvent.findMany({
        where: { deviceId: { in: ids }, at: { gte: addDays(now, -30) } },
        orderBy: { at: 'desc' },
        take: 60,
      }),
      this.prisma.captureDay.findMany({ where: { deviceId: { in: ids }, reported: true, date: { gte: addDays(today, -2) } } }),
      this.prisma.image.findMany({
        where: { deviceId: { in: ids }, capturedAt: { gte: dayStart(today) } },
        orderBy: { capturedAt: 'desc' },
        select: { deviceId: true, capturedAt: true },
      }),
    ]);

    const items: {
      id: string;
      kind: 'POWER' | 'MODE' | 'CONNECTIVITY' | 'SCHEDULE' | 'CAPTURES' | 'FOLLOW_UP' | 'CHECK_IN';
      value: string;
      subject: string;
      target: string | null;
      at: Date;
    }[] = events.map((e) => ({
      id: `event-${e.id}`,
      kind: e.kind,
      value: e.value,
      subject: name(e.deviceId),
      target: e.deviceId,
      at: e.at,
    }));

    for (const r of rollups) {
      if (!total(r)) continue;
      // Today's summary moves with the newest frame; a finished day is stamped when it ended.
      const at =
        r.date.getTime() === today.getTime()
          ? images.find((i) => i.deviceId === r.deviceId)?.capturedAt
          : new Date(dayStart(r.date).getTime() + DAY);
      if (!at || at > now) continue;
      items.push({
        id: `captures-${r.deviceId}-${isoDay(r.date)}`,
        kind: 'CAPTURES',
        value: String(total(r)),
        subject: name(r.deviceId),
        target: r.deviceId,
        at,
      });
    }
    if (household) {
      for (const r of household.reports)
        items.push({
          id: `follow-${r.id}`,
          kind: 'FOLLOW_UP',
          value: 'DUE',
          subject: r.disease.name,
          target: r.id,
          at: r.followUpDueAt!,
        });
      const last = household.checkIns[0];
      const due = last ? addDays(last.createdAt, CHECK_IN_DAYS) : household.createdAt;
      if (due <= now) items.push({ id: 'check-in', kind: 'CHECK_IN', value: 'DUE', subject: '', target: null, at: due });
    }
    items.sort((a, b) => b.at.getTime() - a.at.getTime());
    const readAt = user.notificationsReadAt;
    return {
      unread: items.filter((i) => !readAt || i.at > readAt).length,
      items: items.map((i) => ({ ...i, read: readAt !== null && i.at <= readAt })),
    };
  }

  async markRead(userId: string) {
    await this.prisma.user.update({ where: { id: userId }, data: { notificationsReadAt: new Date() } });
  }

  async deviceHistory(user: AuthUser, id: string) {
    const device = await this.prisma.device.findUnique({ where: { id } });
    if (!device) throw new NotFoundException('Device not found');
    if (user.role === 'OWNER' && device.ownerId !== user.id) throw new ForbiddenException();

    const today = kigaliDay();
    const installed = kigaliDay(device.installedAt);
    const from = installed > addDays(today, -30) ? installed : addDays(today, -30);
    const possible = Math.max(0, Math.round((today.getTime() - from.getTime()) / DAY));
    const [days, events, schedules, heartbeat, disconnections] = await Promise.all([
      this.prisma.captureDay.findMany({ where: { deviceId: id, reported: true, date: { gte: from, lt: today } } }),
      this.prisma.deviceEvent.findMany({ where: { deviceId: id }, orderBy: { at: 'desc' }, take: 40 }),
      this.prisma.deviceSchedule.findMany({ where: { deviceId: id }, orderBy: { time: 'asc' } }),
      this.prisma.heartbeat.findFirst({ where: { deviceId: id }, orderBy: { ts: 'desc' } }),
      this.prisma.deviceEvent.count({
        where: { deviceId: id, kind: 'CONNECTIVITY', value: 'OFFLINE', at: { gte: dayStart(from) } },
      }),
    ]);
    return {
      performance: {
        days: possible,
        reportedDays: days.length,
        captures: days.reduce((a, r) => a + total(r), 0),
        disconnections,
        signalDbm: heartbeat?.rssi ?? null,
      },
      events: events.map((e) => ({ id: String(e.id), kind: e.kind, value: e.value, at: e.at })),
      schedules: schedules.map(publicSchedule),
      // Deliberately a boolean: which household would join health records to a map position.
      householdLinked: device.ownerId !== null,
      isDemo: device.isDemo,
    };
  }
}

const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });

@Controller()
@UseGuards(LiveAccountGuard)
class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Get('me/insights')
  @Roles('OWNER')
  insights(@CurrentUser() u: AuthUser, @Query(new ZodPipe(daysQuery)) q: z.infer<typeof daysQuery>) {
    return this.activity.insights(u.id, q.days);
  }

  @Get('me/notifications')
  @Roles('OWNER')
  notifications(@CurrentUser() u: AuthUser) {
    return this.activity.notifications(u.id);
  }

  @Post('me/notifications/read')
  @Roles('OWNER')
  @HttpCode(204)
  async read(@CurrentUser() u: AuthUser) {
    await this.activity.markRead(u.id);
  }

  @Get('devices/:id/activity')
  history(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.activity.deviceHistory(u, id);
  }
}

@Module({
  controllers: [ActivityController],
  providers: [ActivityService, LiveAccountGuard],
  exports: [ActivityService],
})
export class ActivityModule {}
