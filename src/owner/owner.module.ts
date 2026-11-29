// Endpoints for device owners (the mobile app): overview, species report,
// captures with AI results, pairing and naming their devices.
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import type { Request } from 'express';
import { z } from 'zod';
import { AUTHORITY_ROLES, CurrentUser, type AuthUser } from '../auth/auth.decorators.js';
import { addDays, dayStart, isoDay, kigaliDay } from '../common/kigali.js';
import { ZodPipe } from '../common/zod.pipe.js';
import type { Species } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { publicDevice } from '../devices/devices.module.js';
import { StorageService } from '../storage/storage.service.js';

/** Public-health risk by genus: malaria (Anopheles) and dengue (Aedes) vectors are high. */
export const SPECIES_RISK: Record<Species, 'HIGH' | 'MEDIUM' | 'UNKNOWN'> = {
  ANOPHELES: 'HIGH',
  AEDES: 'HIGH',
  CULEX: 'MEDIUM',
  OTHER: 'UNKNOWN',
};

const daysQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});
const claimSchema = z.object({
  deviceId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^MSQ-\d{3,6}$/, 'Device IDs look like MSQ-001'),
  pairingCode: z.string().trim().min(6).max(32),
  nickname: z.string().trim().min(1).max(40).optional(),
  placement: z.string().trim().min(1).max(40).optional(),
});
const renameSchema = z.object({
  nickname: z.string().trim().min(1).max(40).optional(),
  placement: z.string().trim().min(1).max(40).optional(),
});

@Injectable()
export class OwnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  private ownedDevices(user: AuthUser) {
    return this.prisma.device.findMany({
      where: { ownerId: user.id },
      select: { id: true, status: true },
    });
  }

  private async assertOwns(user: AuthUser, deviceId: string) {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
    });
    if (!device) throw new NotFoundException('Device not found');
    if (device.ownerId !== user.id && user.role !== 'ADMIN')
      throw new ForbiddenException();
    return device;
  }

  /** Looking at captures: the device's owner, and authority staff (who never see who the owner is). */
  private async assertCanView(user: AuthUser, deviceId: string) {
    if (AUTHORITY_ROLES.includes(user.role)) {
      const found = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { id: true } });
      if (!found) throw new NotFoundException('Device not found');
      return;
    }
    await this.assertOwns(user, deviceId);
  }

  /** Mobile dashboard: totals over `days` vs. the `days` before, plus a daily trend. */
  async overview(user: AuthUser, days: number) {
    const devices = await this.ownedDevices(user);
    const ids = devices.map((d) => d.id);
    // Kigali calendar days, today included: an owner sees tonight's catch tonight.
    const end = addDays(kigaliDay(), 1);
    const start = addDays(end, -days);
    const prevStart = addDays(start, -days);

    const rollups = await this.prisma.captureDay.findMany({
      where: {
        deviceId: { in: ids },
        date: { gte: prevStart, lt: end },
        reported: true,
      },
    });
    const sumWhere = (
      from: Date,
      to: Date,
      pick: (r: (typeof rollups)[number]) => number,
    ) =>
      rollups
        .filter((r) => r.date >= from && r.date < to)
        .reduce((a, r) => a + pick(r), 0);
    const total = (r: (typeof rollups)[number]) =>
      r.anopheles + r.culex + r.aedes + r.other + r.unidentified;
    const highRisk = (r: (typeof rollups)[number]) => r.anopheles + r.aedes;
    const change = (now: number, before: number) =>
      before ? now / before - 1 : null;

    const [images, prevImages] = await Promise.all([
      this.prisma.image.count({
        where: {
          deviceId: { in: ids },
          capturedAt: { gte: dayStart(start) },
          aiResults: { some: {} },
        },
      }),
      this.prisma.image.count({
        where: {
          deviceId: { in: ids },
          capturedAt: { gte: dayStart(prevStart), lt: dayStart(start) },
          aiResults: { some: {} },
        },
      }),
    ]);

    const trend = Array.from({ length: days }, (_, i) => {
      const day = addDays(start, i);
      const rows = rollups.filter((r) => isoDay(r.date) === isoDay(day));
      // A day with no reporting device is unknown, not zero.
      return {
        date: isoDay(day),
        captures: rows.length ? rows.reduce((a, r) => a + total(r), 0) : null,
      };
    });

    const captured = sumWhere(start, end, total);
    const prevCaptured = sumWhere(prevStart, start, total);
    const high = sumWhere(start, end, highRisk);
    const prevHigh = sumWhere(prevStart, start, highRisk);
    return {
      days,
      totalCaptured: {
        value: captured,
        change: change(captured, prevCaptured),
      },
      analyzedImages: { value: images, change: change(images, prevImages) },
      highRiskSpecies: { value: high, change: change(high, prevHigh) },
      activeDevices: {
        value: devices.filter((d) => d.status !== 'OFFLINE').length,
        total: devices.length,
      },
      trend,
    };
  }

  /** Species breakdown for the owner's devices. */
  async report(user: AuthUser, days: number) {
    const ids = (await this.ownedDevices(user)).map((d) => d.id);
    const end = addDays(kigaliDay(), 1);
    const rows = await this.prisma.captureDay.findMany({
      where: {
        deviceId: { in: ids },
        reported: true,
        date: { gte: addDays(end, -days), lt: end },
      },
    });
    const bySpecies: Record<Species, number> = {
      ANOPHELES: 0,
      CULEX: 0,
      AEDES: 0,
      OTHER: 0,
    };
    let unidentified = 0;
    for (const r of rows) {
      unidentified += r.unidentified;
      bySpecies.ANOPHELES += r.anopheles;
      bySpecies.CULEX += r.culex;
      bySpecies.AEDES += r.aedes;
      bySpecies.OTHER += r.other;
    }
    // Count-only models identify no species, but their captures are still captures.
    const total = Object.values(bySpecies).reduce((a, b) => a + b, unidentified);
    return {
      days,
      total,
      unidentified,
      species: (Object.keys(bySpecies) as Species[])
        .map((species) => ({
          species,
          count: bySpecies[species],
          risk: SPECIES_RISK[species],
        }))
        .sort((a, b) => b.count - a.count),
    };
  }

  async captures(user: AuthUser, deviceId: string, base: string) {
    await this.assertCanView(user, deviceId);
    const images = await this.prisma.image.findMany({
      where: { deviceId },
      orderBy: { capturedAt: 'desc' },
      take: 50,
      include: {
        aiResults: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { detections: true },
        },
      },
    });
    return images.map((img) => {
      const top = img.aiResults[0]?.detections.sort(
        (a, b) => b.confidence - a.confidence,
      )[0];
      return {
        id: img.id,
        capturedAt: img.capturedAt,
        // null until the AI service has analysed the image
        species: top?.species ?? null,
        risk: top ? SPECIES_RISK[top.species] : null,
        confidence: top?.confidence ?? null,
        detections: img.aiResults[0]?.detections.length ?? null,
        // The count can exceed the detections: some mosquitoes have no identified species
        mosquitoes: img.aiResults[0] ? (img.aiResults[0].mosquitoCount ?? img.aiResults[0].detections.length) : null,
        needsReview: img.aiResults[0]?.needsReview ?? false,
        imageUrl: this.storage.url(base, img),
      };
    });
  }

  async capture(user: AuthUser, imageId: string, base: string) {
    const img = await this.prisma.image.findUnique({
      where: { id: imageId },
      include: {
        device: { include: { area: true } },
        aiResults: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { detections: true },
        },
      },
    });
    if (!img) throw new NotFoundException('Capture not found');
    await this.assertCanView(user, img.deviceId);
    const result = img.aiResults[0];
    const detections = (result?.detections ?? []).sort(
      (a, b) => b.confidence - a.confidence,
    );
    return {
      id: img.id,
      capturedAt: img.capturedAt,
      device: publicDevice(img.device, user),
      imageUrl: this.storage.url(base, img),
      analysis: result
        ? {
            modelVersion: result.modelVersion,
            analysedAt: result.createdAt,
            species: detections[0]?.species ?? null,
            risk: detections[0] ? SPECIES_RISK[detections[0].species] : null,
            confidence: detections[0]?.confidence ?? null,
            mosquitoes: result.mosquitoCount ?? detections.length,
            needsReview: result.needsReview,
            detections: detections.map((d) => ({
              species: d.species,
              confidence: d.confidence,
              bbox: d.bbox,
            })),
          }
        : null,
    };
  }

  /** Pairs an unowned device using the code printed on it. */
  async claim(user: AuthUser, input: z.infer<typeof claimSchema>) {
    const device = await this.prisma.device.findUnique({
      where: { id: input.deviceId },
      include: { area: true },
    });
    const ok =
      device?.pairingCodeHash &&
      (await bcrypt.compare(input.pairingCode, device.pairingCodeHash));
    // Same error for unknown device, wrong code or already claimed: don't help guessing.
    if (!device || !ok || device.ownerId)
      throw new BadRequestException('Device ID or pairing code is not valid');
    const updated = await this.prisma.device.update({
      where: { id: device.id },
      data: {
        ownerId: user.id,
        pairingCodeHash: null,
        nickname: input.nickname,
        placement: input.placement,
      },
      include: { area: true },
    });
    await this.prisma.auditLog.create({
      data: { actorId: user.id, action: 'device.claim', target: device.id },
    });
    return publicDevice(updated, user);
  }

  async rename(
    user: AuthUser,
    deviceId: string,
    input: z.infer<typeof renameSchema>,
  ) {
    await this.assertOwns(user, deviceId);
    const updated = await this.prisma.device.update({
      where: { id: deviceId },
      data: input,
      include: { area: true },
    });
    return publicDevice(updated, user);
  }
}

@Controller()
class OwnerController {
  constructor(
    private readonly owner: OwnerService,
    private readonly storage: StorageService,
  ) {}

  @Get('me/overview')
  overview(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(daysQuery)) q: z.infer<typeof daysQuery>,
  ) {
    return this.owner.overview(user, q.days);
  }

  @Get('me/report')
  report(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(daysQuery)) q: z.infer<typeof daysQuery>,
  ) {
    return this.owner.report(user, q.days);
  }

  @Get('devices/:id/captures')
  captures(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: Request) {
    return this.owner.captures(user, id, this.storage.baseUrl(req));
  }

  @Get('captures/:id')
  capture(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: Request) {
    return this.owner.capture(user, id, this.storage.baseUrl(req));
  }

  @Post('devices/claim')
  @HttpCode(200)
  claim(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(claimSchema)) body: z.infer<typeof claimSchema>,
  ) {
    return this.owner.claim(user, body);
  }

  @Patch('devices/:id')
  rename(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body(new ZodPipe(renameSchema)) body: z.infer<typeof renameSchema>,
  ) {
    return this.owner.rename(user, id, body);
  }
}

@Module({ controllers: [OwnerController], providers: [OwnerService] })
export class OwnerModule {}
