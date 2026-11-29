import { ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AiService, type Sighting } from '../ai/ai.service.js';
import type { AuthUser } from '../auth/auth.decorators.js';
import { dayStart, kigaliDay } from '../common/kigali.js';
import { ENV, type Env } from '../config/env.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { StorageService, type ImageExtension, IMAGE_TYPES } from '../storage/storage.service.js';
import { TelemetryService } from '../telemetry/telemetry.service.js';
import { countFrame, type Counted } from './counting.js';

/** Genera that carry malaria or dengue: authorities are alerted when one is caught. */
const HIGH_RISK = new Set(['ANOPHELES', 'AEDES']);

@Injectable()
export class IngestService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Ingest');
  private sweeper?: NodeJS.Timeout;
  /** One queue per device: counting depends on the previous picture. One API instance. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly storage: StorageService,
    private readonly telemetry: TelemetryService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit() {
    this.sweeper = setInterval(
      () =>
        this.markSilentCamerasOffline().catch((e: unknown) =>
          this.log.warn(`Camera sweep failed, retrying next tick: ${String(e)}`),
        ),
      60_000,
    );
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  private queued<T>(deviceId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(deviceId) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    this.queues.set(deviceId, tail);
    void tail.then(() => {
      if (this.queues.get(deviceId) === tail) this.queues.delete(deviceId);
    });
    return run;
  }

  /** One picture from a camera trap: analyse it, count what is new, publish it. */
  frame(deviceId: string, image: Buffer, extension: ImageExtension) {
    return this.queued(deviceId, async () => {
      const now = new Date();
      const device = await this.prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { area: true } });
      const wait = this.env.INGEST_MIN_INTERVAL_S * 1000;
      if (device.lastFrameAt && now.getTime() - device.lastFrameAt.getTime() < wait)
        throw new HttpException('Pictures are arriving too fast', 429);

      // A picture arriving proves the device is online, whether or not the AI can read it now.
      await this.prisma.device.update({
        where: { id: deviceId },
        data: { lastSeenAt: now, lastFrameAt: now, ...(device.status === 'OFFLINE' && { status: 'ONLINE' }) },
      });
      if (device.status === 'OFFLINE') await this.telemetry.raiseBackOnline(deviceId, 'Camera pictures are arriving');

      const sightings = await this.ai.predict(image, IMAGE_TYPES[extension], extension);
      const window = this.env.COUNT_SMOOTHING_WINDOW;
      const recent = await this.prisma.trapFrame.findMany({ where: { deviceId }, orderBy: { id: 'desc' }, take: window });
      const count = countFrame(
        sightings,
        recent.map((f) => ({ reset: f.reset, detected: f.detected, total: f.total, counted: f.counted as Counted })),
        window,
      );

      // Only pictures that add a catch are kept.
      const storageKey = count.newCount ? await this.storage.save(deviceId, now, extension, image) : null;
      try {
        const captureId = await this.prisma.$transaction(async (tx) => {
          const date = kigaliDay(now);
          // An analysed picture makes today a known day: nothing caught is 0, not "no data".
          await tx.captureDay.upsert({
            where: { deviceId_date: { deviceId, date } },
            create: { deviceId, date, reported: true, hourly: Array(24).fill(0) },
            update: { reported: true },
          });
          const id = storageKey
            ? await this.telemetry.writeCapture(tx, deviceId, {
                capturedAt: now,
                storageKey,
                model: this.env.AI_MODEL_VERSION,
                mosquitoCount: count.newCount,
                needsReview: count.fresh.some((s) => s.needsReview) || count.fresh.length < count.newCount,
                detections: count.fresh.flatMap((s) => (s.species ? [{ species: s.species, confidence: s.confidence, bbox: s.bbox }] : [])),
              })
            : null;
          await tx.trapFrame.create({
            data: { deviceId, receivedAt: now, detected: sightings.length, newCount: count.newCount, total: count.total, counted: count.counted, imageId: id },
          });
          await this.alertHighRisk(tx, device, count.fresh, now);
          return id;
        });
        return { deviceId, detected: sightings.length, newMosquitoes: count.newCount, total: count.total, captureId };
      } catch (error) {
        if (storageKey) await this.storage.remove(storageKey);
        throw error;
      }
    });
  }

  /** At most one high-risk alert per device per day, so authorities are told without being flooded. */
  private async alertHighRisk(
    tx: Prisma.TransactionClient,
    device: { id: string; areaId: string; area: { site: string } },
    fresh: Sighting[],
    now: Date,
  ) {
    const genera = [...new Set(fresh.flatMap((s) => (s.species && HIGH_RISK.has(s.species) ? [s.species] : [])))];
    if (!genera.length) return;
    const already = await tx.alert.findFirst({
      where: { deviceId: device.id, kind: 'ACTIVITY', severity: 'HIGH', createdAt: { gte: dayStart(kigaliDay(now)) } },
      select: { id: true },
    });
    if (already) return;
    const names = genera.map((g) => g[0] + g.slice(1).toLowerCase()).join(' and ');
    await tx.alert.create({
      data: {
        kind: 'ACTIVITY',
        severity: 'HIGH',
        title: 'High-risk mosquito detected',
        location: `Device #${device.id} (${device.area.site})`,
        message: `The AI identified ${names} in a trap picture. Verify the picture before acting.`,
        deviceId: device.id,
        areaId: device.areaId,
      },
    });
  }

  /** The owner (or an admin) emptied the trap: counting starts again from zero. */
  async resetChamber(user: AuthUser, deviceId: string) {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { ownerId: true } });
    if (!device) throw new NotFoundException('Device not found');
    if (user.role !== 'ADMIN' && device.ownerId !== user.id) throw new ForbiddenException();
    await this.queued(deviceId, () =>
      this.prisma.$transaction([
        this.prisma.trapFrame.create({ data: { deviceId, reset: true, detected: 0, total: 0, counted: {} } }),
        this.prisma.auditLog.create({ data: { actorId: user.id, action: 'device.reset-chamber', target: deviceId } }),
      ]),
    );
    return { deviceId, total: 0 };
  }

  /** Camera traps send about hourly; one that has been quiet much longer is offline. */
  async markSilentCamerasOffline(now = new Date()): Promise<string[]> {
    const cutoff = new Date(now.getTime() - this.env.CAMERA_OFFLINE_AFTER_S * 1000);
    const silent = await this.prisma.device.findMany({
      where: { status: { not: 'OFFLINE' }, lastFrameAt: { lt: cutoff }, lastSeenAt: { lt: cutoff } },
      select: { id: true },
    });
    const ids = silent.map((d) => d.id);
    if (ids.length) await this.telemetry.markOffline(ids, 'No camera picture received within the expected interval');
    return ids;
  }
}
