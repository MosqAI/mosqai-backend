import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { addDays, isoDay } from '../common/kigali.js';
import type { Disease, HealthReport, Household, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { classify, nextFollowUp, plausibleDate } from './rules.js';

export const CONSENT_VERSION = '2026-11-22';
export const CHECK_IN_DAYS = 7;

const date = z.string().refine((s) => plausibleDate(s), 'Use a real date from the last 12 months, as YYYY-MM-DD');
const testFields = {
  visitedCare: z.boolean().nullable().optional(),
  testStatus: z.enum(['NOT_TESTED', 'AWAITING', 'POSITIVE', 'NEGATIVE', 'UNKNOWN']).optional(),
  testType: z.string().max(80).nullable().optional(),
  testDate: date.nullable().optional(),
};

export const householdSchema = z.strictObject({
  areaName: z.string().trim().min(1).max(120),
  size: z.number().int().min(1).max(30),
  // Storage consent is the precondition for a household record to exist at all.
  storeConsent: z.literal(true),
  shareConsent: z.boolean(),
});
export const householdUpdateSchema = householdSchema.omit({ storeConsent: true }).partial();

// Strict objects: names, notes or a client-chosen classification are rejected, not ignored.
export const reportSchema = z.strictObject({
  diseaseCode: z.string().max(40),
  people: z.number().int().min(1).max(30),
  basis: z.enum(['SYMPTOMS', 'PROVIDER', 'TEST']),
  symptoms: z.array(z.string().max(80)).max(20).default([]),
  onsetDate: date.nullable().optional(),
  ...testFields,
});

export const reportUpdateSchema = z.strictObject({
  people: z.number().int().min(1).max(30).optional(),
  progress: z.enum(['OPEN', 'IMPROVING', 'RECOVERED', 'CLOSED']).optional(),
  ...testFields,
});

export const checkInSchema = z.strictObject({
  anyoneIll: z.boolean(),
  concerns: z.array(z.string().max(40)).max(20).default([]),
});

const day = (s: string | null | undefined) => (s ? new Date(s) : null);
const dayOut = (d: Date | null) => (d ? isoDay(d) : null);

export const publicReport = (r: HealthReport & { disease: Pick<Disease, 'name' | 'testTypes' | 'followUpSteps'> }) => ({
  id: r.id,
  diseaseCode: r.diseaseCode,
  diseaseName: r.disease.name,
  testTypes: r.disease.testTypes,
  followUpSteps: r.disease.followUpSteps,
  people: r.people,
  basis: r.basis,
  symptoms: r.symptoms,
  onsetDate: dayOut(r.onsetDate),
  visitedCare: r.visitedCare,
  testStatus: r.testStatus,
  testType: r.testType,
  testDate: dayOut(r.testDate),
  classification: r.classification,
  progress: r.progress,
  followUpDueAt: r.followUpDueAt,
  source: r.source,
  reportedAt: r.reportedAt,
  updatedAt: r.updatedAt,
});

@Injectable()
export class HealthService {
  constructor(private readonly prisma: PrismaService) {}

  find(userId: string) {
    return this.prisma.household.findUnique({ where: { userId }, include: { area: true } });
  }

  private async required(userId: string) {
    const household = await this.find(userId);
    if (!household) throw new BadRequestException('Give consent in Health settings before saving health information');
    return household;
  }

  async areas() {
    const areas = await this.prisma.area.findMany({ orderBy: { name: 'asc' } });
    return areas.map((a) => ({ name: a.name, district: a.district }));
  }

  private async areaId(name: string) {
    const area = await this.prisma.area.findUnique({ where: { name } });
    if (!area) throw new BadRequestException('Choose one of the listed areas');
    return area.id;
  }

  private async lastActivity(household: Household) {
    const last = await this.prisma.healthCheckIn.findFirst({
      where: { householdId: household.id },
      orderBy: { createdAt: 'desc' },
    });
    return {
      lastCheckInAt: last?.createdAt ?? null,
      checkInDueAt: last ? addDays(last.createdAt, CHECK_IN_DAYS) : household.createdAt,
    };
  }

  async get(userId: string) {
    const h = await this.find(userId);
    if (!h) return { household: null, consentVersion: CONSENT_VERSION };
    return {
      consentVersion: CONSENT_VERSION,
      household: {
        code: h.code,
        areaName: h.area.name,
        district: h.area.district,
        size: h.size,
        shareConsent: h.shareConsentAt !== null,
        createdAt: h.createdAt,
        ...(await this.lastActivity(h)),
      },
    };
  }

  async register(userId: string, input: z.infer<typeof householdSchema>) {
    if (await this.find(userId)) throw new BadRequestException('Your household is already registered');
    const areaId = await this.areaId(input.areaName);
    const now = new Date();
    await this.prisma.household.create({
      data: {
        code: `HH-${randomBytes(4).toString('hex').toUpperCase()}`,
        userId,
        areaId,
        size: input.size,
        storeConsentAt: now,
        shareConsentAt: input.shareConsent ? now : null,
        consents: {
          create: [
            { purpose: 'STORE', granted: true, version: CONSENT_VERSION },
            { purpose: 'SHARE', granted: input.shareConsent, version: CONSENT_VERSION },
          ],
        },
      },
    });
    return this.get(userId);
  }

  async update(userId: string, input: z.infer<typeof householdUpdateSchema>) {
    const h = await this.required(userId);
    const changed = input.shareConsent !== undefined && input.shareConsent !== (h.shareConsentAt !== null);
    await this.prisma.household.update({
      where: { id: h.id },
      data: {
        ...(input.areaName && { areaId: await this.areaId(input.areaName) }),
        ...(input.size && { size: input.size }),
        ...(changed && {
          shareConsentAt: input.shareConsent ? new Date() : null,
          consents: { create: { purpose: 'SHARE', granted: input.shareConsent!, version: CONSENT_VERSION } },
        }),
      },
    });
    return this.get(userId);
  }

  /** Withdrawing storage consent erases the household and all of its health records. */
  async erase(userId: string) {
    const h = await this.required(userId);
    await this.prisma.$transaction([
      this.prisma.household.delete({ where: { id: h.id } }),
      // Records that erasure happened, and nothing about what was erased.
      this.prisma.auditLog.create({ data: { actorId: userId, action: 'health.erase', target: 'household' } }),
    ]);
  }

  async reports(userId: string) {
    const h = await this.find(userId);
    if (!h) return [];
    const rows = await this.prisma.healthReport.findMany({
      where: { householdId: h.id },
      include: { disease: true },
      orderBy: { reportedAt: 'desc' },
    });
    return rows.map(publicReport);
  }

  private async owned(userId: string, id: string) {
    const report = await this.prisma.healthReport.findFirst({
      where: { id, household: { userId } },
      include: { disease: true, household: true },
    });
    if (!report) throw new NotFoundException('Report not found');
    return report;
  }

  async report(userId: string, id: string) {
    const r = await this.owned(userId, id);
    const updates = await this.prisma.healthReportUpdate.findMany({ where: { reportId: id }, orderBy: { at: 'asc' } });
    return { ...publicReport(r), updates: updates.map((u) => ({ at: u.at, via: u.via, changes: u.changes })) };
  }

  async createReport(userId: string, input: z.infer<typeof reportSchema>) {
    const h = await this.required(userId);
    const disease = await this.prisma.disease.findUnique({ where: { code: input.diseaseCode } });
    if (!disease || disease.status !== 'ACTIVE') throw new BadRequestException('That disease cannot be reported');
    if (!disease.reportBases.includes(input.basis))
      throw new BadRequestException('That reporting category is not used for this disease');
    if (input.people > h.size) throw new BadRequestException('More people than live in your household');
    const allowed = (disease.content as { symptoms: string[] }).symptoms;
    if (input.symptoms.some((s) => !allowed.includes(s)))
      throw new BadRequestException('Choose from the listed symptoms');
    if (input.testType && !disease.testTypes.includes(input.testType))
      throw new BadRequestException('Choose one of the listed tests');

    const testStatus = input.testStatus ?? 'NOT_TESTED';
    const tested = testStatus !== 'NOT_TESTED';
    const facts = {
      basis: input.basis,
      testStatus,
      testType: tested ? (input.testType ?? null) : null,
      testDate: tested ? day(input.testDate) : null,
    };
    const now = new Date();
    const created = await this.prisma.healthReport.create({
      data: {
        householdId: h.id,
        diseaseCode: disease.code,
        people: input.people,
        symptoms: input.symptoms,
        onsetDate: day(input.onsetDate),
        visitedCare: input.visitedCare ?? null,
        ...facts,
        classification: classify(facts, disease.testTypes),
        reportedAt: now,
        followUpDueAt: nextFollowUp(now, disease.followUpDays, 'OPEN', now),
      },
      include: { disease: true },
    });
    return publicReport(created);
  }

  async updateReport(
    userId: string,
    id: string,
    input: z.infer<typeof reportUpdateSchema>,
    via: 'APP' | 'COMPANION' = 'APP',
  ) {
    const r = await this.owned(userId, id);
    if (input.people && input.people > r.household.size)
      throw new BadRequestException('More people than live in your household');
    if (input.testType && !r.disease.testTypes.includes(input.testType))
      throw new BadRequestException('Choose one of the listed tests');
    const testStatus = input.testStatus ?? r.testStatus;
    const tested = testStatus !== 'NOT_TESTED';
    const facts = {
      basis: r.basis,
      testStatus,
      testType: !tested ? null : input.testType === undefined ? r.testType : input.testType,
      testDate: !tested ? null : input.testDate === undefined ? r.testDate : day(input.testDate),
    };
    const progress = input.progress ?? r.progress;
    const classification = classify(facts, r.disease.testTypes);
    const updated = await this.prisma.healthReport.update({
      where: { id },
      data: {
        ...(input.people && { people: input.people }),
        ...(input.visitedCare !== undefined && { visitedCare: input.visitedCare }),
        ...facts,
        progress,
        classification,
        followUpDueAt: nextFollowUp(r.reportedAt, r.disease.followUpDays, progress),
        updates: { create: { via, changes: { ...input, classification } as Prisma.InputJsonValue } },
      },
      include: { disease: true },
    });
    return publicReport(updated);
  }

  async deleteReport(userId: string, id: string) {
    await this.owned(userId, id);
    await this.prisma.healthReport.delete({ where: { id } });
  }

  async checkIn(userId: string, input: z.infer<typeof checkInSchema>) {
    const h = await this.required(userId);
    const concerns = [...new Set(input.concerns)];
    const known = await this.prisma.disease.count({ where: { code: { in: concerns }, status: 'ACTIVE' } });
    if (known !== concerns.length) throw new BadRequestException('Unknown disease in check-in');
    if (!input.anyoneIll && concerns.length) throw new BadRequestException('A check-in with no illness has no concerns');
    await this.prisma.healthCheckIn.create({ data: { householdId: h.id, anyoneIll: input.anyoneIll, concerns } });
    return this.get(userId);
  }
}
