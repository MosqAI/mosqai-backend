import { Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { isoDay } from '../common/kigali.js';
import type { Prisma, Report, ReportType } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.module.js';
import { areaCounts, calendarRange, CLASSES, inRange } from './aggregate.js';
import { IntelligenceService } from './intelligence.service.js';

export const generateSchema = z.strictObject({
  type: z.enum(['PUBLIC_HEALTH', 'MOSQUITO_ACTIVITY', 'DISEASE_REPORTING', 'SYSTEM_PERFORMANCE']),
  cadence: z.enum(['WEEKLY', 'MONTHLY', 'YEARLY']),
  /** false: the last finished period. */
  current: z.boolean().default(false),
});

const SECTIONS: Partial<Record<ReportType, string[]>> = {
  PUBLIC_HEALTH: ['mosquitoes', 'health', 'comparison', 'areas', 'completeness'],
  MOSQUITO_ACTIVITY: ['mosquitoes', 'areas'],
  DISEASE_REPORTING: ['health', 'areas', 'completeness'],
  SYSTEM_PERFORMANCE: ['mosquitoes', 'completeness'],
};

export interface Table {
  title: string;
  columns: string[];
  rows: (string | number | null)[][];
}
interface Snapshot {
  tables: Table[];
  notes: string[];
  containsDemo: boolean;
}

/** A cell for CSV. Text that a spreadsheet would run as a formula is neutralised. */
export function csvCell(v: string | number | null) {
  const s = v === null ? '' : String(v);
  const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

const round = (n: number | null) => (n === null ? 'No data' : Math.round(n * 100) / 100);
const percent = (n: number | null) => (n === null ? 'No data' : `${Math.round(n * 1000) / 10}%`);
const shown = (n: number | null) => (n === null ? 'Withheld' : n);
const CLASS_LABELS = ['Suspected', 'Reported test-confirmed', 'Unverified', 'Tested negative'];

const summary = (r: Report) => ({
  id: r.id,
  date: r.createdAt,
  type: r.type,
  cadence: r.cadence,
  periodStart: isoDay(r.periodStart),
  periodEnd: isoDay(r.periodEnd),
  areas: r.areas,
  status: r.status,
  downloadable: r.data !== null,
});

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly intelligence: IntelligenceService,
  ) {}

  async list() {
    const rows = await this.prisma.report.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map(summary);
  }

  async generate(actorId: string, input: z.infer<typeof generateSchema>) {
    const range = calendarRange(input.cadence, input.current);
    const p = await this.intelligence.picture(range);
    const has = (s: string) => SECTIONS[input.type]!.includes(s);
    const tables: Table[] = [];
    const m = p.mosquitoes;

    if (has('mosquitoes')) {
      tables.push({
        title: 'Mosquito captures (device observations)',
        columns: ['Period', 'From', 'To', 'Captures', 'Per reporting trap-day', 'Change in rate'],
        rows: [
          ['This period', p.period.from, p.period.to, m.captures ?? 'No data', round(m.rate), null],
          ['Previous period', m.previous.from, m.previous.to, m.previous.captures ?? 'No data', round(m.previous.rate), percent(m.previous.change)],
          ['A year earlier', m.yearEarlier.from, m.yearEarlier.to, m.yearEarlier.captures ?? 'No data', round(m.yearEarlier.rate), percent(m.yearEarlier.change)],
        ],
      });
      tables.push({
        title: 'Mosquito classifications',
        columns: ['Classification', 'Captures'],
        rows: Object.entries(m.species).map(([k, v]) => [k === 'UNIDENTIFIED' ? 'Not identified' : k, v]),
      });
      tables.push({
        title: 'Mosquito capture trend',
        columns: ['From', 'To', 'Captures', 'Per reporting trap-day'],
        rows: p.series.map((s) => [s.from, s.to, s.captures ?? 'No data', round(s.rate)]),
      });
    }
    if (has('health')) {
      const h = p.health;
      tables.push({
        title: 'Household self-reported cases',
        columns: ['Period', ...CLASS_LABELS, 'Affected households'],
        rows: (
          [
            ['This period', h],
            ['Previous period', h.previous],
            ['A year earlier', h.yearEarlier],
          ] as const
        ).map(([label, v]) => [label, ...CLASSES.map((c) => v.cases[c]), v.households]),
      });
      tables.push({
        title: 'Disease distribution',
        columns: ['Disease', 'Category', ...CLASS_LABELS, 'Affected households'],
        rows: h.diseases.map((d) => [d.name, d.category, ...CLASSES.map((c) => d.cases[c]), d.households]),
      });
      tables.push({
        title: 'Disease reporting trend',
        columns: ['From', 'To', ...CLASS_LABELS],
        rows: p.series.map((s) => [s.from, s.to, ...CLASSES.map((c) => s.cases[c])]),
      });
    }
    if (has('comparison'))
      tables.push({
        title: 'Mosquito activity beside reported cases (association only, not cause)',
        columns: ['From', 'To', 'Captures per reporting trap-day', 'Suspected', 'Reported test-confirmed'],
        rows: p.series.map((s) => [s.from, s.to, round(s.rate), s.cases.SUSPECTED, s.cases.TEST_CONFIRMED]),
      });
    if (has('areas')) {
      if (input.type !== 'DISEASE_REPORTING')
        tables.push({
          title: 'Mosquito activity by area',
          columns: ['Area', 'Captures', 'Per reporting trap-day', 'Change in rate', 'Trap-day coverage'],
          rows: p.areas.map((a) => [a.name, a.captures ?? 'No data', round(a.rate), percent(a.change), percent(a.coverage)]),
        });
      if (input.type !== 'MOSQUITO_ACTIVITY') {
        tables.push({
          title: 'Household self-reports by area',
          columns: ['Area', ...CLASS_LABELS, 'Affected households'],
          rows: p.areas.map((a) => [a.name, ...CLASSES.map((c) => shown(a.health.cases[c])), shown(a.health.households)]),
        });
        const current = inRange(p.current, range);
        const ids = p.data.areas.map((a) => a.id);
        const diseases = p.data.diseases.filter((d) => d.status === 'ACTIVE');
        const byDisease = diseases.map((d) =>
          areaCounts(current.filter((r) => r.diseaseCode === d.code), ids, p.data.population),
        );
        tables.push({
          title: 'Disease distribution by area (affected households)',
          columns: ['Area', ...diseases.map((d) => d.name)],
          rows: p.data.areas.map((a) => [a.name, ...byDisease.map((t) => shown(t.get(a.id)!.households))]),
        });
      }
    }
    if (has('completeness')) {
      const c = p.completeness;
      tables.push({
        title: 'Coverage and data completeness',
        columns: ['Measure', 'Value'],
        rows: [
          ['Trap-days reported', percent(c.deviceDayCoverage)],
          ['Captures with species identified', percent(c.speciesIdentified)],
          ['Households sharing reports', c.sharingHouseholds],
          ['Households that reported or checked in', c.respondingHouseholds],
          ['Household reporting coverage', percent(c.householdCoverage)],
          ['Reports with an onset date', percent(c.onsetDateRecorded)],
          ['Positive results with test type and date', percent(c.positivesWithTestDetails)],
        ],
      });
    }

    const v = p.provenance;
    const snapshot: Snapshot = {
      tables,
      containsDemo: v.containsDemo,
      notes: [
        ...(v.containsDemo ? ['CONTAINS DEMONSTRATION DATA. Not real-world statistics.'] : []),
        v.selfReported,
        v.association,
        v.privacy,
        `Sources: ${v.mosquitoSource}; ${v.healthSource}. Generated ${v.generatedAt}.`,
      ],
    };
    const report = await this.prisma.report.create({
      data: {
        type: input.type,
        cadence: input.cadence,
        periodStart: range.from,
        periodEnd: range.to,
        areas: p.areas.length,
        status: 'COMPLETED',
        data: snapshot as unknown as Prisma.InputJsonValue,
      },
    });
    await this.prisma.auditLog.create({ data: { actorId, action: 'report.generate', target: report.id } });
    return summary(report);
  }

  async get(id: string) {
    const r = await this.prisma.report.findUnique({ where: { id } });
    if (!r?.data) throw new NotFoundException('Report not found');
    return { ...summary(r), ...(r.data as unknown as Snapshot) };
  }

  async csv(id: string) {
    const r = await this.get(id);
    const line = (cells: (string | number | null)[]) => cells.map(csvCell).join(',');
    return [
      line(['MosqAI Shield report', r.type, r.cadence, r.periodStart, r.periodEnd]),
      ...r.notes.map((n) => line([n])),
      ...r.tables.flatMap((t) => ['', line([t.title]), line(t.columns), ...t.rows.map(line)]),
    ].join('\r\n');
  }
}
