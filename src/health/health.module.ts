// Household health reporting, the disease catalogue and Care Connect facilities.
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  OnApplicationBootstrap,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { AUTHORITY_ROLES, CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import type { Disease, Facility } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { ensureDiseases } from './catalog.js';
import {
  checkInSchema,
  HealthService,
  householdSchema,
  householdUpdateSchema,
  reportSchema,
  reportUpdateSchema,
} from './health.service.js';
import { LiveAccountGuard } from './live-account.guard.js';

@Controller('me/health')
@Roles('OWNER')
@UseGuards(LiveAccountGuard)
class HouseholdHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  get(@CurrentUser() u: AuthUser) {
    return this.health.get(u.id);
  }

  @Get('areas')
  areas() {
    return this.health.areas();
  }

  @Post()
  register(@CurrentUser() u: AuthUser, @Body(new ZodPipe(householdSchema)) b: z.infer<typeof householdSchema>) {
    return this.health.register(u.id, b);
  }

  @Patch()
  update(
    @CurrentUser() u: AuthUser,
    @Body(new ZodPipe(householdUpdateSchema)) b: z.infer<typeof householdUpdateSchema>,
  ) {
    return this.health.update(u.id, b);
  }

  @Delete()
  @HttpCode(204)
  async erase(@CurrentUser() u: AuthUser) {
    await this.health.erase(u.id);
  }

  @Post('check-ins')
  checkIn(@CurrentUser() u: AuthUser, @Body(new ZodPipe(checkInSchema)) b: z.infer<typeof checkInSchema>) {
    return this.health.checkIn(u.id, b);
  }

  @Get('reports')
  reports(@CurrentUser() u: AuthUser) {
    return this.health.reports(u.id);
  }

  @Post('reports')
  create(@CurrentUser() u: AuthUser, @Body(new ZodPipe(reportSchema)) b: z.infer<typeof reportSchema>) {
    return this.health.createReport(u.id, b);
  }

  @Get('reports/:id')
  report(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.health.report(u.id, id);
  }

  @Patch('reports/:id')
  updateReport(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reportUpdateSchema)) b: z.infer<typeof reportUpdateSchema>,
  ) {
    return this.health.updateReport(u.id, id, b);
  }

  @Delete('reports/:id')
  @HttpCode(204)
  async remove(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.health.deleteReport(u.id, id);
  }
}

// ---- Disease catalogue ------------------------------------------------------

const httpsUrl = z.url({ protocol: /^https$/ });
const lines = z.array(z.string().trim().min(1).max(240)).min(1).max(20);
const diseaseFields = z.strictObject({
  name: z.string().trim().min(2).max(60),
  category: z.string().trim().min(2).max(40),
  support: z.enum(['FULL', 'AWARENESS']),
  sortOrder: z.number().int().min(0).max(999),
  vectors: z.array(z.enum(['ANOPHELES', 'CULEX', 'AEDES', 'OTHER'])),
  vectorNote: z.string().trim().min(10).max(400),
  content: z.strictObject({
    summary: z.string().trim().min(20).max(800),
    symptoms: lines,
    urgentSigns: lines,
    prevention: lines,
    care: z.string().trim().min(10).max(500),
  }),
  testTypes: z.array(z.string().trim().min(2).max(80)).max(10),
  reportBases: z.array(z.enum(['SYMPTOMS', 'PROVIDER', 'TEST'])).min(1),
  checkInQuestion: z.string().trim().min(10).max(240),
  followUpDays: z.array(z.number().int().min(1).max(90)).max(10),
  followUpSteps: z.array(z.enum(['CARE', 'TEST', 'PROGRESS'])).min(1),
  sourceTitle: z.string().trim().min(5).max(160),
  sourceUrl: httpsUrl,
});
const diseaseCreate = diseaseFields.extend({ code: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/) });
const diseaseUpdate = diseaseFields.partial().extend({
  status: z.enum(['DRAFT', 'ACTIVE', 'RETIRED']).optional(),
  reviewedBy: z.string().trim().min(3).max(120).optional(),
});

const publicDisease = (d: Disease) => ({ ...d, validated: d.reviewedAt !== null });

@Injectable()
export class CatalogService implements OnApplicationBootstrap {
  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap() {
    await ensureDiseases(this.prisma);
  }
}

@Controller('diseases')
@UseGuards(LiveAccountGuard)
class DiseasesController {
  constructor(private readonly prisma: PrismaService) {}

  /** Owners see published diseases; staff also see drafts and retired ones. */
  @Get()
  async list(@CurrentUser() u: AuthUser) {
    const rows = await this.prisma.disease.findMany({
      where: u.role === 'OWNER' ? { status: 'ACTIVE' } : {},
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return rows.map(publicDisease);
  }

  /** New diseases always start as drafts. */
  @Post()
  @Roles('ADMIN')
  async create(@CurrentUser() u: AuthUser, @Body(new ZodPipe(diseaseCreate)) b: z.infer<typeof diseaseCreate>) {
    if (await this.prisma.disease.findUnique({ where: { code: b.code } }))
      throw new BadRequestException('That code is already used');
    const row = await this.prisma.disease.create({ data: b });
    await this.prisma.auditLog.create({ data: { actorId: u.id, action: 'disease.create', target: b.code } });
    return publicDisease(row);
  }

  @Patch(':code')
  @Roles('ADMIN')
  async update(
    @CurrentUser() u: AuthUser,
    @Param('code') code: string,
    @Body(new ZodPipe(diseaseUpdate)) b: z.infer<typeof diseaseUpdate>,
  ) {
    const found = await this.prisma.disease.findUnique({ where: { code } });
    if (!found) throw new NotFoundException('Disease not found');
    const reworded = b.content !== undefined || b.sourceUrl !== undefined || b.vectorNote !== undefined;
    const reviewer = b.reviewedBy ?? (reworded ? null : found.reviewedBy);
    if (b.status === 'ACTIVE' && found.status !== 'ACTIVE' && !reviewer)
      throw new BadRequestException('A named health professional must validate the content before it is published');
    const row = await this.prisma.disease.update({
      where: { code },
      data: {
        ...b,
        // Changed wording needs validating again.
        ...(reworded && !b.reviewedBy && { reviewedBy: null, reviewedAt: null }),
        ...(b.reviewedBy && { reviewedAt: new Date() }),
      },
    });
    await this.prisma.auditLog.create({
      data: { actorId: u.id, action: 'disease.update', target: code, data: { fields: Object.keys(b) } },
    });
    return publicDisease(row);
  }
}

// ---- Care Connect -----------------------------------------------------------

const facilityFields = z.strictObject({
  name: z.string().trim().min(3).max(120),
  kind: z.enum(['HOSPITAL', 'HEALTH_CENTRE', 'HEALTH_POST', 'CLINIC']),
  district: z.string().trim().min(2).max(60),
  address: z.string().trim().min(3).max(160),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  phone: z.string().trim().regex(/^\+?[0-9 ]{3,20}$/, 'Digits, spaces and an optional +').nullable().optional(),
  services: z.array(z.string().trim().min(2).max(80)).max(20).default([]),
});
const facilityUpdate = z.strictObject({
  verificationSource: z.string().trim().min(5).max(300).optional(),
  active: z.boolean().optional(),
});

const publicFacility = (f: Facility) => ({
  id: f.id,
  name: f.name,
  kind: f.kind,
  district: f.district,
  address: f.address,
  lat: f.lat,
  lng: f.lng,
  phone: f.phone,
  services: f.services,
  active: f.active,
  verificationSource: f.verificationSource,
  verifiedAt: f.verifiedAt,
});

function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

@Controller()
@UseGuards(LiveAccountGuard)
class FacilitiesController {
  constructor(private readonly prisma: PrismaService) {}

  /** Verified facilities, nearest to the centre of the household's area (never its exact position). */
  @Get('me/care')
  @Roles('OWNER')
  async care(@CurrentUser() u: AuthUser) {
    const household = await this.prisma.household.findUnique({ where: { userId: u.id }, include: { area: true } });
    const area =
      household?.area ?? (await this.prisma.device.findFirst({ where: { ownerId: u.id }, include: { area: true } }))?.area;
    const rows = await this.prisma.facility.findMany({
      where: { active: true, verifiedAt: { not: null } },
      orderBy: { name: 'asc' },
    });
    const facilities = rows
      .map((f) => ({ ...publicFacility(f), distanceKm: area ? Math.round(distanceKm(area, f) * 10) / 10 : null }))
      .sort((a, b) => (a.distanceKm ?? 0) - (b.distanceKm ?? 0));
    return {
      origin: area ? { name: area.name, lat: area.lat, lng: area.lng } : null,
      emergency: { number: '912', label: 'Ambulance', source: 'https://www.gov.rw/emergency' },
      facilities,
    };
  }

  @Get('facilities')
  @Roles(...AUTHORITY_ROLES)
  async list() {
    return (await this.prisma.facility.findMany({ orderBy: { name: 'asc' } })).map(publicFacility);
  }

  @Post('facilities')
  @Roles('AUTHORITY_ADMIN', 'ADMIN')
  async create(@CurrentUser() u: AuthUser, @Body(new ZodPipe(facilityFields)) b: z.infer<typeof facilityFields>) {
    const f = await this.prisma.facility.create({ data: b });
    await this.prisma.auditLog.create({ data: { actorId: u.id, action: 'facility.create', target: f.id } });
    return publicFacility(f);
  }

  @Patch('facilities/:id')
  @Roles('AUTHORITY_ADMIN', 'ADMIN')
  async update(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(facilityUpdate)) b: z.infer<typeof facilityUpdate>,
  ) {
    if (!(await this.prisma.facility.findUnique({ where: { id } }))) throw new NotFoundException('Facility not found');
    const f = await this.prisma.facility.update({
      where: { id },
      data: { ...b, ...(b.verificationSource && { verifiedAt: new Date(), verifiedById: u.id }) },
    });
    await this.prisma.auditLog.create({ data: { actorId: u.id, action: 'facility.update', target: id, data: b } });
    return publicFacility(f);
  }
}

@Module({
  controllers: [HouseholdHealthController, DiseasesController, FacilitiesController],
  providers: [HealthService, CatalogService, LiveAccountGuard],
  exports: [HealthService, LiveAccountGuard],
})
export class HouseholdHealthModule {}
