// The whole ecosystem loop over real HTTP, Postgres and MQTT:
// device -> backend -> owner app -> household report -> follow-up -> authority -> report export.
// Fixtures use MSQ-9910xx and their own areas, and are removed afterwards.
import 'dotenv/config';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Aedes } from 'aedes';
import bcrypt from 'bcryptjs';
import mqtt, { type MqttClient } from 'mqtt';
import { createServer, type Server } from 'node:net';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { addDays, isoDay, kigaliDay } from '../src/common/kigali.js';
import { parseEnv } from '../src/config/env.js';
import { PrismaService } from '../src/prisma/prisma.module.js';
import { TelemetryService } from '../src/telemetry/telemetry.service.js';

const DEVICE = 'MSQ-991001';
const AREA = 'Eco E2E Area';
const SMALL_AREA = 'Eco E2E Small Area';
const PASSWORD = 'eco-e2e-password-1';
const DISEASE = 'e2e-test-fever';
const FACILITY = 'Eco E2E Health Centre';
const RDT = 'Rapid diagnostic test (RDT)';
const PEOPLE = {
  owner: 'OWNER',
  stranger: 'OWNER',
  h1: 'OWNER',
  h2: 'OWNER',
  h3: 'OWNER',
  h4: 'OWNER',
  h5: 'OWNER',
  viewer: 'AUTHORITY_VIEWER',
  officer: 'AUTHORITY_ADMIN',
  admin: 'ADMIN',
} as const;
type Person = keyof typeof PEOPLE;
const email = (p: Person) => `eco-${p}@example.test`;

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('ecosystem (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let broker: Aedes;
  let server: Server;
  let device: MqttClient;
  let http: ReturnType<typeof request>;
  const token = {} as Record<Person, string>;
  const generated: string[] = [];
  let reportId = '';

  const as = (p: Person) => {
    const auth = { authorization: `Bearer ${token[p]}` };
    return {
      get: (path: string) => http.get(`/v1${path}`).set(auth),
      post: (path: string, body?: object) => http.post(`/v1${path}`).set(auth).send(body),
      patch: (path: string, body?: object) => http.patch(`/v1${path}`).set(auth).send(body),
      del: (path: string) => http.delete(`/v1${path}`).set(auth),
    };
  };
  const chat = (p: Person, message: string, state: unknown = null) =>
    as(p).post('/me/companion', { message, state, language: 'en' }).expect(200);
  const areaRow = async (p: Person = 'viewer', query = '') => {
    const res = await as(p).get(`/intelligence/surveillance?days=30${query}`).expect(200);
    return res.body.areas.find((a: { name: string }) => a.name === AREA);
  };

  async function cleanup() {
    const users = await prisma.user.findMany({
      where: { email: { in: (Object.keys(PEOPLE) as Person[]).map(email) } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.device.deleteMany({ where: { id: DEVICE } });
    await prisma.alert.deleteMany({ where: { location: { contains: DEVICE } } });
    // Households and their health records cascade from the user.
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.area.deleteMany({ where: { name: { in: [AREA, SMALL_AREA] } } });
    await prisma.disease.deleteMany({ where: { code: DISEASE } });
    await prisma.facility.deleteMany({ where: { name: FACILITY } });
    await prisma.report.deleteMany({ where: { id: { in: generated } } });
  }

  beforeAll(async () => {
    broker = await Aedes.createBroker();
    server = createServer(broker.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `mqtt://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      MQTT_URL: url,
      SUPABASE_URL: '',
      SUPABASE_SECRET_KEY: '',
      JWT_ACCESS_SECRET: 'e2e-secret-0123456789abcdef',
      DEVICE_HEARTBEAT_TIMEOUT_S: '3600',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] }).compile();
    app = configureApp(moduleRef.createNestApplication(), env);
    await app.init();
    http = request(app.getHttpServer());
    prisma = app.get(PrismaService);
    await cleanup();

    const area = await prisma.area.create({
      data: { name: AREA, site: 'EcoE2E', district: 'Test', lat: -1.95, lng: 30.06 },
    });
    await prisma.area.create({ data: { name: SMALL_AREA, site: 'EcoE2E', district: 'Test', lat: -1.9, lng: 30.1 } });
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    for (const [p, role] of Object.entries(PEOPLE) as [Person, (typeof PEOPLE)[Person]][]) {
      const user = await prisma.user.create({ data: { email: email(p), name: `Secret Name ${p}`, role, passwordHash } });
      const res = await http.post('/v1/auth/login').send({ email: email(p), password: PASSWORD }).expect(200);
      token[p] = res.body.accessToken;
      if (p === 'owner')
        await prisma.device.create({
          data: {
            id: DEVICE, type: 'CAMERA_TRAP', areaId: area.id, sector: 'E2E', lat: -1.9512, lng: 30.0634,
            ownerId: user.id, nickname: 'Porch', status: 'OFFLINE', powerOn: false, mode: 'MANUAL',
            installedAt: addDays(new Date(), -40),
          },
        });
    }
    device = await mqtt.connectAsync(url);
    await device.subscribeAsync(`mosqai/v1/devices/${DEVICE}/commands`, { qos: 1 });
    await new Promise((r) => setTimeout(r, 300));
  });

  afterAll(async () => {
    await cleanup();
    await device?.endAsync();
    await app?.close();
    await new Promise<void>((r) => broker.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  const publish = (topic: string, body: object) =>
    device.publishAsync(`mosqai/v1/devices/${DEVICE}/${topic}`, JSON.stringify(body), { qos: 1 });

  describe('1-3. device to backend to owner', () => {
    it('shows a capture the device published', async () => {
      await publish('heartbeat', { ts: new Date().toISOString(), rssi: -61 });
      await waitFor(async () => (await prisma.device.findUnique({ where: { id: DEVICE } }))?.status === 'ONLINE');
      await publish('captures', {
        ts: new Date().toISOString(),
        detections: [
          { species: 'ANOPHELES', confidence: 0.9 },
          { species: 'CULEX', confidence: 0.8 },
        ],
      });
      const body = await waitFor(async () => {
        const res = await as('owner').get('/me/insights');
        return res.body.today === 2 && res.body;
      });
      expect(body.latest.deviceId).toBe(DEVICE);
    });

    it('counts captures that have no identified species in the owner report', async () => {
      await app.get(TelemetryService).recordCapture(DEVICE, {
        capturedAt: addDays(new Date(), -2), storageKey: 'e2e/count-only', model: 'count-only', mosquitoCount: 7,
      });
      const res = await as('owner').get('/me/report?days=7').expect(200);
      // Today's two identified captures plus the seven unidentified ones
      expect(res.body).toMatchObject({ total: 9, unidentified: 7 });
    });

    it('schedules and switches the trap, recording only what it confirmed', async () => {
      const onCommand = (_: string, raw: Buffer) => {
        const c = JSON.parse(raw.toString());
        void publish('commands/ack', {
          command_id: c.command_id,
          result: 'OK',
          actual_state: c.type === 'SET_POWER' ? { power: c.params.on } : undefined,
        });
      };
      device.on('message', onCommand);
      await as('owner').post(`/devices/${DEVICE}/schedules`, { action: 'ON', time: '18:00' }).expect(201);
      await as('owner').post(`/devices/${DEVICE}/commands`, { type: 'SET_POWER', params: { on: true } });
      const history = await waitFor(async () => {
        const res = await as('officer').get(`/devices/${DEVICE}/activity`);
        const kinds = res.body.events?.map((e: { kind: string; value: string }) => `${e.kind}:${e.value}`) ?? [];
        return ['CONNECTIVITY:ONLINE', 'SCHEDULE:SYNCED', 'POWER:ON'].every((k) => kinds.includes(k)) && res.body;
      });
      device.off('message', onCommand);
      expect(history.schedules).toMatchObject([{ action: 'ON', time: '18:00' }]);
      expect(history.householdLinked).toBe(true);
      expect(history.performance.signalDbm).toBe(-61);
    });

    it('notifies the owner, until read', async () => {
      const before = await as('owner').get('/me/notifications').expect(200);
      expect(before.body.items.map((i: { kind: string }) => i.kind)).toEqual(expect.arrayContaining(['POWER', 'CONNECTIVITY', 'CAPTURES']));
      expect(before.body.unread).toBeGreaterThan(0);
      await as('owner').post('/me/notifications/read').expect(204);
      expect((await as('owner').get('/me/notifications')).body.unread).toBe(0);
    });
  });

  describe('4-5. household reporting', () => {
    const report = { diseaseCode: 'malaria', people: 1, basis: 'SYMPTOMS', symptoms: ['Fever'] };

    it('stores nothing without consent', async () => {
      await as('owner').post('/me/health/reports', report).expect(400);
      await as('owner').post('/me/health', { areaName: AREA, size: 4, shareConsent: true }).expect(400);
      await as('owner').post('/me/health', { areaName: AREA, size: 4, storeConsent: false, shareConsent: true }).expect(400);
      expect((await as('owner').get('/me/health').expect(200)).body.household).toBeNull();
    });

    it('records consent and the report, and classifies it itself', async () => {
      await as('owner').post('/me/health', { areaName: AREA, size: 4, storeConsent: true, shareConsent: false }).expect(201);
      const res = await as('owner').post('/me/health/reports', report).expect(201);
      expect(res.body).toMatchObject({ classification: 'SUSPECTED', source: 'SELF_REPORTED' });
      expect(res.body.followUpDueAt).not.toBeNull();
      reportId = res.body.id;
    });

    it('rejects forged classifications, free text and impossible values', async () => {
      const post = (extra: object) => as('owner').post('/me/health/reports', { ...report, ...extra }).expect(400);
      await post({ classification: 'TEST_CONFIRMED' });
      await post({ notes: 'Jean has fever' });
      await post({ people: 9 });
      await post({ onsetDate: isoDay(addDays(kigaliDay(), 3)) });
      await post({ diseaseCode: 'not-a-disease' });
    });

    it('is private to the household', async () => {
      await as('stranger').get(`/me/health/reports/${reportId}`).expect(404);
      await as('stranger').patch(`/me/health/reports/${reportId}`, { progress: 'CLOSED' }).expect(404);
      await as('stranger').del(`/me/health/reports/${reportId}`).expect(404);
      await as('admin').get(`/me/health/reports/${reportId}`).expect(403);
      await as('owner').get('/intelligence/overview').expect(403);
      await as('owner').get('/intelligence/households').expect(403);
      await http.get('/v1/intelligence/overview').expect(401);
    });

    it('records check-ins', async () => {
      const res = await as('owner').post('/me/health/check-ins', { anyoneIll: true, concerns: ['malaria'] }).expect(201);
      expect(res.body.household.lastCheckInAt).not.toBeNull();
    });
  });

  describe('6-7. consent, aggregation and follow-up reach the authority', () => {
    it('leaves a household that does not share out of every authority view', async () => {
      const { code } = (await as('owner').get('/me/health')).body.household;
      const res = await as('officer').get('/intelligence/households').expect(200);
      expect(res.body.records.map((r: { code: string }) => r.code)).not.toContain(code);
      await as('officer').get(`/intelligence/households/${code}`).expect(404);
    });

    it('withholds a small area', async () => {
      await as('owner').patch('/me/health', { shareConsent: true }).expect(200);
      expect(await areaRow()).toMatchObject({ suppressed: true, households: null, cases: { SUSPECTED: null } });
      const filtered = await as('viewer').get(`/intelligence/surveillance?area=${encodeURIComponent(AREA)}`).expect(200);
      expect(filtered.body).toMatchObject({ trend: null, followUp: null, totals: { households: null } });
    });

    it('shows the aggregate once five households share', async () => {
      for (const p of ['h1', 'h2', 'h3', 'h4', 'h5'] as const) {
        await as(p).post('/me/health', { areaName: AREA, size: 3, storeConsent: true, shareConsent: true }).expect(201);
        await as(p).post('/me/health/reports', { diseaseCode: 'malaria', people: 1, basis: 'SYMPTOMS' }).expect(201);
      }
      expect(await areaRow('viewer', '&disease=malaria')).toMatchObject({ households: 6, cases: { SUSPECTED: 6 } });
    });

    it('carries a companion follow-up through to the authority totals', async () => {
      const totals = async () => (await as('viewer').get('/intelligence/overview?days=7').expect(200)).body.health.cases;
      const before = await totals();
      let res = await chat('owner', 'follow up');
      for (const answer of ['yes', 'Positive', RDT, 'TODAY', 'IMPROVING']) res = await chat('owner', answer, res.body.state);
      expect(res.body.saved).toBe(true);

      const saved = (await as('owner').get(`/me/health/reports/${reportId}`).expect(200)).body;
      expect(saved).toMatchObject({
        visitedCare: true, testStatus: 'POSITIVE', testType: RDT, classification: 'TEST_CONFIRMED', progress: 'IMPROVING',
      });
      expect(saved.updates.every((u: { via: string }) => u.via === 'COMPANION')).toBe(true);

      const after = await totals();
      expect(after.TEST_CONFIRMED).toBe(before.TEST_CONFIRMED + 1);
      expect(after.SUSPECTED).toBe(before.SUSPECTED - 1);
      // One confirmed household in an area is never shown as "1".
      expect((await areaRow()).cases.TEST_CONFIRMED).toBeNull();
    });

    it('never saves what is typed to the companion', async () => {
      await chat('owner', 'my secret phrase zebra-quartz has a headache');
      const audit = await prisma.auditLog.findMany();
      const updates = await prisma.healthReportUpdate.findMany();
      expect(JSON.stringify([audit.map((a) => a.data), updates.map((u) => u.changes)])).not.toContain('zebra-quartz');
    });

    it('cannot change another household through a forged conversation state', async () => {
      const res = await chat('stranger', 'yes', { flow: 'FOLLOW', reportId, step: 'care' });
      expect(res.body.saved).toBe(false);
    });

    it('gives staff records without identities, and viewers none', async () => {
      const { code } = (await as('owner').get('/me/health')).body.household;
      const viewer = await as('viewer').get('/intelligence/households').expect(200);
      expect(viewer.body.records).toBeNull();
      await as('viewer').get(`/intelligence/households/${code}`).expect(403);
      const detail = await as('officer').get(`/intelligence/households/${code}`).expect(200);
      const seen = JSON.stringify([detail.body, (await as('officer').get('/intelligence/households')).body]);
      for (const secret of ['Secret Name', 'example.test', DEVICE, 'Porch', '30.0634']) expect(seen).not.toContain(secret);
      expect(await prisma.auditLog.count({ where: { action: 'health.household.view', target: code } })).toBe(1);
    });

    it('puts mosquitoes and reports on the map as separate fields', async () => {
      const res = await as('viewer').get('/intelligence/map?days=7&disease=malaria').expect(200);
      const row = res.body.areas.find((a: { name: string }) => a.name === AREA);
      expect(row.captures).toBe(7); // today's two are not a complete day yet
      expect(row.health.households).toBe(6);
    });

    it('only accepts fixed periods', async () => {
      await as('viewer').get('/intelligence/surveillance?days=8').expect(400);
    });
  });

  describe('8. reports from the combined data', () => {
    for (const cadence of ['WEEKLY', 'MONTHLY', 'YEARLY'])
      it(`generates and exports a ${cadence} report`, async () => {
        const made = await as('officer').post('/reports', { type: 'PUBLIC_HEALTH', cadence, current: true }).expect(201);
        generated.push(made.body.id);
        const csv = await as('viewer').get(`/reports/${made.body.id}/csv`).expect(200);
        expect(csv.headers['content-type']).toContain('text/csv');
        expect(csv.text).toContain('Mosquito captures (device observations)');
        expect(csv.text).toContain('association only, not cause');
        expect(csv.text).toContain('not official national or community disease statistics');
        expect(csv.text).not.toContain('Secret Name');
      });

    it('does not let viewers generate', async () => {
      await as('viewer').post('/reports', { type: 'PUBLIC_HEALTH', cadence: 'WEEKLY' }).expect(403);
    });
  });

  describe('catalogue and Care Connect', () => {
    it('adds a disease as data and publishes it only once validated', async () => {
      await as('admin').post('/diseases', {
        code: DISEASE, name: 'E2E Test Fever', category: 'Test', support: 'AWARENESS', sortOrder: 99, vectors: ['CULEX'],
        vectorNote: 'A test entry used only by automated tests.',
        content: { summary: 'A test disease used only by automated tests.', symptoms: ['Fever'], urgentSigns: ['Bleeding'], prevention: ['Avoid bites'], care: 'See a health worker.' },
        testTypes: ['Test kit'], reportBases: ['SYMPTOMS', 'TEST'], checkInQuestion: 'Has anyone had the test fever?',
        followUpDays: [2], followUpSteps: ['TEST', 'PROGRESS'], sourceTitle: 'Automated test source', sourceUrl: 'https://example.org/source',
      }).expect(201);
      const codes = async () => (await as('owner').get('/diseases')).body.map((d: { code: string }) => d.code);
      expect(await codes()).not.toContain(DISEASE);
      await as('officer').patch(`/diseases/${DISEASE}`, { status: 'ACTIVE' }).expect(403);
      await as('admin').patch(`/diseases/${DISEASE}`, { status: 'ACTIVE' }).expect(400);
      await as('admin').patch(`/diseases/${DISEASE}`, { status: 'ACTIVE', reviewedBy: 'E2E Reviewer' }).expect(200);
      expect(await codes()).toContain(DISEASE);
      await as('h1').post('/me/health/reports', { diseaseCode: DISEASE, people: 1, basis: 'SYMPTOMS' }).expect(201);
      const res = await as('viewer').get('/intelligence/surveillance').expect(200);
      expect(res.body.diseases.map((d: { code: string }) => d.code)).toContain(DISEASE);
    });

    it('shows a facility to households only after verification', async () => {
      const made = await as('officer').post('/facilities', {
        name: FACILITY, kind: 'HEALTH_CENTRE', district: 'Test', address: 'Test road', lat: -1.951, lng: 30.061,
      }).expect(201);
      const names = async () => (await as('owner').get('/me/care').expect(200)).body.facilities.map((f: { name: string }) => f.name);
      expect(await names()).not.toContain(FACILITY);
      await as('viewer').patch(`/facilities/${made.body.id}`, { verificationSource: 'Phone call' }).expect(403);
      await as('officer').patch(`/facilities/${made.body.id}`, { verificationSource: 'Automated test check' }).expect(200);
      expect(await names()).toContain(FACILITY);
    });
  });

  describe('withdrawal and access', () => {
    it('drops a household from aggregates as soon as sharing stops', async () => {
      const affected = async () =>
        (await as('viewer').get('/intelligence/surveillance?days=30&disease=malaria')).body.totals.households;
      const before = await affected();
      await as('h5').patch('/me/health', { shareConsent: false }).expect(200);
      expect(await affected()).toBe(before - 1);
      // Five is the threshold, but may itself be withheld to protect a smaller area.
      expect([5, null]).toContain((await areaRow('viewer', '&disease=malaria')).households);
    });

    it('erases every health record when storage consent is withdrawn', async () => {
      await as('owner').del('/me/health').expect(204);
      expect(await prisma.healthReport.findUnique({ where: { id: reportId } })).toBeNull();
      expect((await as('owner').get('/me/health')).body.household).toBeNull();
    });

    it('cuts off a deactivated account before its token expires', async () => {
      await prisma.user.update({ where: { email: email('officer') }, data: { active: false } });
      await as('officer').get('/intelligence/households').expect(401);
    });

    it('slows password guessing', async () => {
      const guess = () => http.post('/v1/auth/login').send({ email: 'eco-guess@example.test', password: 'wrong' });
      for (let i = 0; i < 20; i++) await guess().expect(401);
      await guess().expect(429);
    });
  });
});
