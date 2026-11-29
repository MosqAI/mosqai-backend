import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { addDays, dayStart, isoDay, kigaliDay } from '../common/kigali.js';
import type { CaseClassification } from '../generated/prisma/client.js';
import { isFinished } from '../health/rules.js';
import { PrismaService } from '../prisma/prisma.module.js';
import {
  areaCounts,
  before,
  buckets,
  captured,
  change,
  CLASSES,
  inRange,
  mosquitoes,
  nationalCounts,
  rangeOut,
  rolling,
  yearBefore,
  type CaseRow,
  type Range,
} from './aggregate.js';
import { householdBand, MIN_AREA_HOUSEHOLDS, MIN_CELL_HOUSEHOLDS, suppress } from './privacy.js';

export interface SurveillanceFilters {
  days: number;
  disease?: string;
  area?: string;
  classification?: CaseClassification;
  status?: 'OPEN' | 'DUE' | 'FINISHED';
}

export const NOTICE = {
  selfReported: 'Voluntary household self-reports. These are not official national or community disease statistics.',
  association:
    'Mosquito activity and reports shown together are observed associations only. They do not show that mosquitoes caused the reported cases.',
  privacy: `Area values are withheld when they come from fewer than ${MIN_CELL_HOUSEHOLDS} households or an area has fewer than ${MIN_AREA_HOUSEHOLDS} sharing households.`,
};

@Injectable()
export class IntelligenceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Everything authorities can see starts here, and only sharing households are loaded. */
  async load(from: Date) {
    const [areas, devices, captureDays, households, reports, diseases] = await Promise.all([
      this.prisma.area.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.device.findMany({ orderBy: { id: 'asc' } }),
      this.prisma.captureDay.findMany({ where: { date: { gte: from } } }),
      this.prisma.household.findMany({
        where: { shareConsentAt: { not: null } },
        select: { id: true, areaId: true, source: true },
      }),
      this.prisma.healthReport.findMany({
        where: { reportedAt: { gte: dayStart(from) }, household: { shareConsentAt: { not: null } } },
        include: { household: { select: { areaId: true } } },
      }),
      this.prisma.disease.findMany({ orderBy: { sortOrder: 'asc' } }),
    ]);
    const population = new Map<string, number>();
    for (const h of households) population.set(h.areaId, (population.get(h.areaId) ?? 0) + 1);
    return {
      areas,
      devices,
      traps: devices.filter((d) => d.type !== 'WEATHER_SENSOR'),
      captureDays,
      households,
      population,
      diseases,
      reports: reports.map(({ household, ...r }) => ({ ...r, areaId: household.areaId })),
      hasDemo: devices.some((d) => d.isDemo) || households.some((h) => h.source === 'DEMO'),
    };
  }

  private diseaseRows(data: Awaited<ReturnType<IntelligenceService['load']>>, rows: CaseRow[]) {
    return data.diseases
      .filter((d) => d.status === 'ACTIVE' || rows.some((r) => r.diseaseCode === d.code))
      .map((d) => ({
        code: d.code,
        name: d.name,
        category: d.category,
        support: d.support,
        ...nationalCounts(rows.filter((r) => r.diseaseCode === d.code)),
      }));
  }

  /** The combined picture of a range, used by the overview and by generated reports. */
  async picture(range: Range) {
    const prevRange = before(range);
    const lastYear = yearBefore(range);
    const data = await this.load(prevRange.from < lastYear.from ? prevRange.from : lastYear.from);
    const { traps, captureDays, reports } = data;
    const now = mosquitoes(captureDays, range, traps.length);
    const prev = mosquitoes(captureDays, prevRange, traps.length);
    const year = mosquitoes(captureDays, lastYear, traps.length);
    const current = inRange(reports, range);
    const counts = areaCounts(current, data.areas.map((a) => a.id), data.population);
    const checkedIn = await this.prisma.healthCheckIn.findMany({
      where: {
        createdAt: { gte: dayStart(range.from), lt: dayStart(addDays(range.to, 1)) },
        household: { shareConsentAt: { not: null } },
      },
      select: { householdId: true },
    });
    const responded = new Set([...checkedIn, ...current].map((r) => r.householdId)).size;
    const share = (n: number, of: number) => (of ? n / of : null);
    const identified = now.captures ? (now.captures - now.species.UNIDENTIFIED) / now.captures : null;
    const positives = current.filter((r) => r.testStatus === 'POSITIVE');

    return {
      data,
      current,
      period: rangeOut(range),
      mosquitoes: {
        ...now,
        previous: { ...rangeOut(prevRange), captures: prev.captures, rate: prev.rate, change: change(now.rate, prev.rate) },
        yearEarlier: { ...rangeOut(lastYear), captures: year.captures, rate: year.rate, change: change(now.rate, year.rate) },
      },
      health: {
        ...nationalCounts(current),
        previous: nationalCounts(inRange(reports, prevRange)),
        yearEarlier: nationalCounts(inRange(reports, lastYear)),
        diseases: this.diseaseRows(data, current),
      },
      areas: data.areas.map((a) => {
        const ids = new Set(traps.filter((d) => d.areaId === a.id).map((d) => d.id));
        const own = captureDays.filter((r) => ids.has(r.deviceId));
        const m = mosquitoes(own, range, ids.size);
        return {
          name: a.name,
          district: a.district,
          captures: m.captures,
          rate: m.rate,
          change: change(m.rate, mosquitoes(own, prevRange, ids.size).rate),
          coverage: m.coverage,
          health: counts.get(a.id)!,
        };
      }),
      series: buckets(range).map((b) => {
        const m = mosquitoes(captureDays, b, traps.length);
        return { from: isoDay(b.from), to: isoDay(b.to), captures: m.captures, rate: m.rate, ...nationalCounts(inRange(current, b)) };
      }),
      completeness: {
        deviceDayCoverage: now.coverage,
        speciesIdentified: identified,
        sharingHouseholds: data.households.length,
        respondingHouseholds: responded,
        householdCoverage: share(responded, data.households.length),
        onsetDateRecorded: share(current.filter((r) => r.onsetDate).length, current.length),
        positivesWithTestDetails: share(positives.filter((r) => r.testDate && r.testType).length, positives.length),
      },
      provenance: {
        generatedAt: new Date().toISOString(),
        mosquitoSource: 'MosqAI Shield device observations (complete days only)',
        healthSource: 'Voluntary household self-reports, with consent to share',
        containsDemo: data.hasDemo,
        ...NOTICE,
      },
    };
  }

  async overview(days: number) {
    const range = rolling(days);
    const { data, current: _, areas, ...rest } = await this.picture(range);
    const [registered, owners, allTime, alerts] = await Promise.all([
      this.prisma.household.count(),
      this.prisma.device.findMany({ where: { ownerId: { not: null } }, distinct: ['ownerId'], select: { ownerId: true } }),
      this.prisma.captureDay.aggregate({
        where: { reported: true },
        _sum: { anopheles: true, culex: true, aedes: true, other: true, unidentified: true },
      }),
      this.prisma.alert.findMany({ where: { dismissedAt: null }, orderBy: { createdAt: 'desc' }, take: 5 }),
    ]);
    const s = allTime._sum;
    return {
      ...rest,
      devices: { total: data.devices.length, connected: data.devices.filter((d) => d.status !== 'OFFLINE').length },
      households: { registered, sharing: data.households.length, withDevices: owners.length },
      capturedAllTime: captured({
        anopheles: s.anopheles ?? 0,
        culex: s.culex ?? 0,
        aedes: s.aedes ?? 0,
        other: s.other ?? 0,
        unidentified: s.unidentified ?? 0,
      }),
      changes: areas
        .filter((a) => a.change !== null && Math.abs(a.change) >= 0.25)
        .sort((a, b) => Math.abs(b.change!) - Math.abs(a.change!))
        .slice(0, 5)
        .map((a) => ({ area: a.name, change: a.change })),
      recent: alerts.map((a) => ({ id: a.id, title: a.title, location: a.location, createdAt: a.createdAt })),
    };
  }

  async surveillance(q: SurveillanceFilters) {
    const range = rolling(q.days);
    const prevRange = before(range);
    const data = await this.load(prevRange.from);
    if (q.disease && !data.diseases.some((d) => d.code === q.disease)) throw new BadRequestException('Unknown disease');
    const area = q.area ? data.areas.find((a) => a.name === q.area) : undefined;
    if (q.area && !area) throw new BadRequestException('Unknown area');

    const now = new Date();
    const due = (r: { followUpDueAt: Date | null }) => r.followUpDueAt !== null && r.followUpDueAt <= now;
    const matching = data.reports.filter(
      (r) =>
        (!q.disease || r.diseaseCode === q.disease) &&
        (!q.classification || r.classification === q.classification) &&
        (!q.status ||
          (q.status === 'FINISHED'
            ? isFinished(r.progress)
            : !isFinished(r.progress) && (q.status === 'OPEN' || due(r)))),
    );
    const current = inRange(matching, range);
    const ids = data.areas.map((a) => a.id);
    const table = areaCounts(current, ids, data.population);

    // With an area chosen every number is that area's cell from a suppressed table.
    const scope = (rows: CaseRow[]) => (area ? areaCounts(rows, ids, data.population).get(area.id)! : nationalCounts(rows));
    let trend: { from: string; to: string; cases: Record<CaseClassification, number | null> }[] | null = null;
    if (!area) {
      trend = buckets(range).map((b) => ({ ...rangeOut(b), cases: nationalCounts(inRange(current, b)).cases }));
    } else if (!table.get(area.id)!.suppressed) {
      const bs = buckets(range);
      const columns = CLASSES.map((c) =>
        suppress(
          bs.map((b) => {
            const list = inRange(current, b).filter((r) => r.areaId === area.id && r.classification === c);
            return {
              value: list.reduce((a, r) => a + r.people, 0),
              households: new Set(list.map((r) => r.householdId)).size,
              population: data.population.get(area.id) ?? 0,
            };
          }),
        ),
      );
      trend = bs.map((b, i) => ({
        ...rangeOut(b),
        cases: Object.fromEntries(CLASSES.map((c, k) => [c, columns[k][i]])) as Record<CaseClassification, number | null>,
      }));
    }

    return {
      period: rangeOut(range),
      filters: q,
      totals: scope(current),
      previous: scope(inRange(matching, prevRange)),
      diseases: data.diseases
        .filter((d) => (!q.disease || d.code === q.disease) && (d.status === 'ACTIVE' || current.some((r) => r.diseaseCode === d.code)))
        .map((d) => ({
          code: d.code,
          name: d.name,
          category: d.category,
          support: d.support,
          ...scope(current.filter((r) => r.diseaseCode === d.code)),
        })),
      areas: data.areas
        .filter((a) => !area || a.id === area.id)
        .map((a) => ({ name: a.name, district: a.district, ...table.get(a.id)! })),
      trend,
      // Follow-up is national only; per area it would be another small-cell table.
      followUp: area
        ? null
        : {
            open: current.filter((r) => !isFinished(r.progress)).length,
            due: current.filter((r) => !isFinished(r.progress) && due(r)).length,
            finished: current.filter((r) => isFinished(r.progress)).length,
          },
      areaNames: data.areas.map((a) => a.name),
      hasDemo: data.hasDemo,
      diseaseOptions: data.diseases.filter((d) => d.status !== 'DRAFT').map((d) => ({ code: d.code, name: d.name })),
      notice: NOTICE,
    };
  }

  async map(days: number, disease?: string) {
    const range = rolling(days);
    const prevRange = before(range);
    const data = await this.load(prevRange.from);
    if (disease && !data.diseases.some((d) => d.code === disease)) throw new BadRequestException('Unknown disease');
    const current = inRange(data.reports, range);
    const ids = data.areas.map((a) => a.id);
    const selected = areaCounts(disease ? current.filter((r) => r.diseaseCode === disease) : current, ids, data.population);
    const active = data.diseases.filter((d) => d.status === 'ACTIVE');
    const perDisease = active.map((d) => areaCounts(current.filter((r) => r.diseaseCode === d.code), ids, data.population));
    return {
      period: rangeOut(range),
      diseases: active.map((d) => ({ code: d.code, name: d.name })),
      areas: data.areas.map((a) => {
        const traps = new Set(data.traps.filter((d) => d.areaId === a.id).map((d) => d.id));
        const own = data.captureDays.filter((r) => traps.has(r.deviceId));
        const now = mosquitoes(own, range, traps.size);
        const prev = mosquitoes(own, prevRange, traps.size);
        return {
          name: a.name,
          lat: a.lat,
          lng: a.lng,
          captures: now.captures,
          rate: now.rate,
          previousRate: prev.rate,
          change: change(now.rate, prev.rate),
          health: selected.get(a.id)!,
          distribution: active.map((d, i) => ({ name: d.name, households: perDisease[i].get(a.id)!.households })),
        };
      }),
      hasDemo: data.hasDemo,
      notice: NOTICE,
    };
  }

  async deviceActivity(days: number) {
    const range = rolling(days);
    const prev = before(range);
    const year = yearBefore(range);
    const [devices, rows] = await Promise.all([
      this.prisma.device.findMany({ where: { type: { not: 'WEATHER_SENSOR' } }, include: { area: true }, orderBy: { id: 'asc' } }),
      this.prisma.captureDay.findMany({ where: { date: { gte: prev.from < year.from ? prev.from : year.from } } }),
    ]);
    const all = (r: Range) => mosquitoes(rows, r, devices.length);
    const now = all(range);
    return {
      period: rangeOut(range),
      hasDemo: devices.some((d) => d.isDemo),
      current: now,
      previous: { ...all(prev), change: change(now.rate, all(prev).rate) },
      yearEarlier: { ...all(year), change: change(now.rate, all(year).rate) },
      devices: devices.map((d) => {
        const own = rows.filter((r) => r.deviceId === d.id);
        const m = mosquitoes(own, range, 1);
        return { id: d.id, area: d.area.name, status: d.status, ...m, change: change(m.rate, mosquitoes(own, prev, 1).rate) };
      }),
    };
  }

  /** Coverage for everyone; pseudonymous records only for roles allowed to see them. */
  async households(restricted: boolean) {
    const since = addDays(new Date(), -30);
    const [areas, households] = await Promise.all([
      this.prisma.area.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.household.findMany({
        include: {
          reports: { orderBy: { reportedAt: 'desc' } },
          checkIns: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: { code: 'asc' },
      }),
    ]);
    const sharing = households.filter((h) => h.shareConsentAt);
    const responded = (h: (typeof households)[number]) =>
      (h.checkIns[0]?.createdAt ?? 0) >= since || (h.reports[0]?.reportedAt ?? 0) >= since;
    const inArea = areas.map((a) => sharing.filter((h) => h.areaId === a.id));
    const population = inArea.map((l) => l.length);
    const sharingCells = suppress(inArea.map((l) => ({ value: l.length, households: l.length, population: l.length })));
    const respondedCells = suppress(
      inArea.map((l, i) => {
        const n = l.filter(responded).length;
        return { value: n, households: n, population: population[i] };
      }),
    );
    const now = new Date();
    return {
      totals: {
        registered: households.length,
        sharing: sharing.length,
        responded30d: sharing.filter(responded).length,
      },
      areas: areas.map((a, i) => ({ name: a.name, sharing: sharingCells[i], responded30d: respondedCells[i] })),
      restricted: !restricted,
      hasDemo: households.some((h) => h.source === 'DEMO'),
      records: !restricted
        ? null
        : sharing.map((h) => {
            const index = areas.findIndex((a) => a.id === h.areaId);
            return {
              code: h.code,
              area: population[index] >= MIN_AREA_HOUSEHOLDS ? areas[index].name : null,
              sizeBand: householdBand(h.size),
              source: h.source,
              reports: h.reports.length,
              confirmed: h.reports.filter((r) => r.classification === 'TEST_CONFIRMED').length,
              followUpDue: h.reports.filter((r) => !isFinished(r.progress) && r.followUpDueAt && r.followUpDueAt <= now).length,
              lastReportedOn: h.reports[0] ? isoDay(kigaliDay(h.reports[0].reportedAt)) : null,
              lastCheckInOn: h.checkIns[0] ? isoDay(kigaliDay(h.checkIns[0].createdAt)) : null,
            };
          }),
      notice: NOTICE,
    };
  }

  async household(actorId: string, code: string) {
    const h = await this.prisma.household.findFirst({
      where: { code, shareConsentAt: { not: null } },
      include: {
        area: true,
        reports: { include: { disease: true, updates: { orderBy: { at: 'asc' } } }, orderBy: { reportedAt: 'desc' } },
        checkIns: { orderBy: { createdAt: 'desc' }, take: 12 },
      },
    });
    if (!h) throw new NotFoundException('Household not found');
    const population = await this.prisma.household.count({ where: { areaId: h.areaId, shareConsentAt: { not: null } } });
    await this.prisma.auditLog.create({ data: { actorId, action: 'health.household.view', target: code } });
    return {
      code: h.code,
      area: population >= MIN_AREA_HOUSEHOLDS ? h.area.name : null,
      sizeBand: householdBand(h.size),
      source: h.source,
      checkIns: h.checkIns.map((c) => ({ on: isoDay(kigaliDay(c.createdAt)), anyoneIll: c.anyoneIll })),
      reports: h.reports.map((r) => ({
        disease: r.disease.name,
        reportedOn: isoDay(kigaliDay(r.reportedAt)),
        onsetDate: r.onsetDate && isoDay(r.onsetDate),
        people: r.people,
        classification: r.classification,
        visitedCare: r.visitedCare,
        testStatus: r.testStatus,
        testType: r.testType,
        testDate: r.testDate && isoDay(r.testDate),
        progress: r.progress,
        followUpDueAt: r.followUpDueAt,
        source: r.source,
        updates: r.updates.map((u) => ({ on: isoDay(kigaliDay(u.at)), via: u.via })),
      })),
    };
  }
}
