// End-to-end: camera pictures -> backend -> AI service -> owner app and authority
// dashboard. Real NestJS app and Postgres; the AI service is a small stand-in HTTP
// server that "sees" whatever the test writes into the picture.
import 'dotenv/config';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { parseEnv, type Env } from '../src/config/env.js';
import { IngestService } from '../src/ingest/ingest.service.js';
import { PrismaService } from '../src/prisma/prisma.module.js';
import { TelemetryService } from '../src/telemetry/telemetry.service.js';

const AREA = 'E2E Camera Area';
const PASSWORD = 'e2e-password-123';
const EMAIL = {
  admin: 'e2e-cam-admin@example.test',
  viewer: 'e2e-cam-viewer@example.test',
  alice: 'e2e-cam-alice@example.test',
  bob: 'e2e-cam-bob@example.test',
};
type Who = keyof typeof EMAIL;
type TestDevice = { id: string; key: string; pairingCode: string };

type Label = 'ANOPHELES' | 'AEDES' | 'CULEX' | 'UNKNOWN' | 'BACKGROUND';
/** A fake JPEG whose bytes tell the stand-in AI what to report. */
const picture = (...labels: Label[]) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`SCENE[${labels.join(',')}]`)]);

describe('camera ingestion (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let env: Env;
  let ai: Server;
  let aiMode: 'ok' | 'down' | 'reject' | 'garbage' = 'ok';
  let storage: string;
  let http: ReturnType<typeof request>;
  const token: Record<Who, string> = { admin: '', viewer: '', alice: '', bob: '' };
  const device = {} as Record<'alice' | 'bob' | 'spare', TestDevice>;

  const as = (who: Who) => ({ Authorization: `Bearer ${token[who]}` });
  const get = (path: string, who: Who) => http.get(`/v1${path}`).set(as(who));
  const send = (d: { id: string; key: string }, data: Buffer) =>
    http.post('/v1/ingest/frames').set({ 'x-device-id': d.id, 'x-device-key': d.key }).attach('file', data, 'capture.jpg');
  const todayOf = async (id: string) => (await prisma.captureDay.findMany({ where: { deviceId: id } }))[0];

  async function cleanup() {
    const ids = (await prisma.device.findMany({ where: { area: { name: AREA } }, select: { id: true } })).map((d) => d.id);
    await prisma.auditLog.deleteMany({ where: { target: { in: ids } } });
    await prisma.alert.deleteMany({ where: { deviceId: { in: ids } } });
    await prisma.device.deleteMany({ where: { id: { in: ids } } });
    await prisma.area.deleteMany({ where: { name: AREA } });
    await prisma.user.deleteMany({ where: { email: { in: Object.values(EMAIL) } } });
  }

  beforeAll(async () => {
    ai = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (aiMode === 'down') return json(503, { detail: 'models are not loaded' });
        if (req.url === '/health') return json(200, { status: 'ok', models_loaded: true });
        if (aiMode === 'reject') return json(400, { detail: 'Unreadable image' });
        if (aiMode === 'garbage') return json(200, { unexpected: true });
        const scene = /SCENE\[([A-Z,]*)\]/.exec(Buffer.concat(chunks).toString('latin1'));
        const labels = scene![1].split(',').filter(Boolean);
        json(200, {
          count: labels.length,
          detections: labels.map((label) => ({
            box_xyxy: [1, 2, 11, 22],
            detection_score: 0.9,
            label: label === 'BACKGROUND' ? 'UNKNOWN' : label,
            classification_score: 0.95,
            needs_human_verification: label === 'UNKNOWN' || label === 'BACKGROUND',
            review_reasons: label === 'BACKGROUND' ? ['likely_background_or_non_mosquito'] : [],
          })),
        });
      });
    });
    await new Promise<void>((r) => ai.listen(0, '127.0.0.1', r));
    storage = await mkdtemp(join(tmpdir(), 'mosqai-e2e-'));

    env = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      MQTT_URL: '',
      JWT_ACCESS_SECRET: 'e2e-secret-0123456789abcdef',
      AI_SERVICE_URL: `http://127.0.0.1:${(ai.address() as { port: number }).port}`,
      STORAGE_LOCAL_PATH: storage,
      COUNT_SMOOTHING_WINDOW: '3',
      INGEST_MIN_INTERVAL_S: '0',
      PUBLIC_API_URL: '',
      RENDER_EXTERNAL_URL: '',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] }).compile();
    app = configureApp(moduleRef.createNestApplication(), env);
    // A real port, so signed photo links resolve.
    await app.listen(0, '127.0.0.1');
    http = request(app.getHttpServer());
    prisma = app.get(PrismaService);

    await cleanup();
    await prisma.area.create({ data: { name: AREA, site: 'E2E-Cam', district: 'E2E', lat: -1.9, lng: 30 } });
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    for (const [who, role] of [['admin', 'ADMIN'], ['viewer', 'AUTHORITY_VIEWER']] as const)
      await prisma.user.create({ data: { email: EMAIL[who], name: `E2E Cam ${who}`, role, passwordHash } });
    for (const who of ['admin', 'viewer'] as const)
      token[who] = (await http.post('/v1/auth/login').send({ email: EMAIL[who], password: PASSWORD }).expect(200)).body.accessToken;
    // Owners sign up themselves, as they would after buying a device.
    for (const who of ['alice', 'bob'] as const) {
      const res = await http.post('/v1/auth/register').send({ email: EMAIL[who], name: `Buyer ${who}`, password: PASSWORD }).expect(201);
      token[who] = res.body.accessToken;
    }
    for (const who of ['alice', 'bob', 'spare'] as const) {
      const res = await http
        .post('/v1/devices')
        .set(as('admin'))
        .send({ type: 'CAMERA_TRAP', areaName: AREA, sector: 'E2E' })
        .expect(201);
      device[who] = { id: res.body.device.id, key: res.body.deviceKey, pairingCode: res.body.pairingCode };
    }
    for (const who of ['alice', 'bob'] as const)
      await http
        .post('/v1/devices/claim')
        .set(as(who))
        .send({ deviceId: device[who].id, pairingCode: device[who].pairingCode })
        .expect(200);
  });

  afterAll(async () => {
    if (prisma) await cleanup();
    await app?.close();
    await new Promise((r) => ai?.close(r));
    if (storage) await rm(storage, { recursive: true, force: true });
  });

  describe('device sign-in and input checks', () => {
    it('gives each registered device its own key and stores only a hash', async () => {
      expect(device.alice.key).toMatch(/^mqk_/);
      expect(device.alice.key).not.toBe(device.bob.key);
      const row = await prisma.device.findUniqueOrThrow({ where: { id: device.alice.id } });
      expect(row.credentialHash).toBeTruthy();
      expect(row.credentialHash).not.toContain(device.alice.key);
    });

    it('refuses pictures without the right key', async () => {
      const wrong = [
        () => http.post('/v1/ingest/frames'),
        () => http.post('/v1/ingest/frames').set({ 'x-device-id': device.alice.id }),
        () => http.get('/v1/ingest/ping').set({ 'x-device-id': device.alice.id, 'x-device-key': 'mqk_wrong' }),
        // Bob's key cannot speak for Alice's device
        () => http.get('/v1/ingest/ping').set({ 'x-device-id': device.alice.id, 'x-device-key': device.bob.key }),
        () => http.get('/v1/ingest/ping').set({ 'x-device-id': 'MSQ-000000', 'x-device-key': device.alice.key }),
        // A signed-in person is not a device
        () => http.post('/v1/ingest/frames').set(as('admin')),
      ];
      for (const attempt of wrong) expect((await attempt()).status).toBe(401);
      expect(await prisma.trapFrame.count({ where: { deviceId: device.alice.id } })).toBe(0);
    });

    it('refuses missing, non-picture and oversized uploads', async () => {
      const headers = { 'x-device-id': device.alice.id, 'x-device-key': device.alice.key };
      await http.post('/v1/ingest/frames').set(headers).expect(400);
      await send(device.alice, Buffer.from('<script>alert(1)</script>')).expect(400);
      await send(device.alice, Buffer.concat([picture(), Buffer.alloc(5 * 1024 * 1024)])).expect(413);
    });

    it('answers a device ping and the health check with the AI status', async () => {
      const res = await http
        .get('/v1/ingest/ping')
        .set({ 'x-device-id': device.alice.id, 'x-device-key': device.alice.key })
        .expect(200);
      expect(res.body).toEqual({ deviceId: device.alice.id, ai: 'up' });
      expect((await http.get('/health').expect(200)).body.ai).toBe('up');
    });
  });

  describe('one owner, one device', () => {
    it('counts a mosquito after a second picture confirms it', async () => {
      const first = await send(device.alice, picture('ANOPHELES')).expect(201);
      expect(first.body).toMatchObject({ detected: 1, newMosquitoes: 0, total: 0, captureId: null });
      const row = await prisma.device.findUniqueOrThrow({ where: { id: device.alice.id } });
      expect(row.status).toBe('ONLINE');
      // Analysed but nothing confirmed yet: zero, not "no data"
      expect(await todayOf(device.alice.id)).toMatchObject({ reported: true, anopheles: 0 });

      const second = await send(device.alice, picture('ANOPHELES')).expect(201);
      expect(second.body).toMatchObject({ newMosquitoes: 1, total: 1 });
      expect(second.body.captureId).toBeTruthy();
    });

    it('shows it to the owner today: dashboard, report, captures, photo and notification', async () => {
      const overview = (await get('/me/overview?days=7', 'alice').expect(200)).body;
      expect(overview.totalCaptured.value).toBe(1);
      expect(overview.highRiskSpecies.value).toBe(1);
      expect(overview.analyzedImages.value).toBe(1);
      expect(overview.trend.at(-1).captures).toBe(1);

      const report = (await get('/me/report?days=7', 'alice').expect(200)).body;
      expect(report.species.find((s: { species: string }) => s.species === 'ANOPHELES').count).toBe(1);

      expect((await get('/me/insights', 'alice').expect(200)).body.today).toBe(1);

      const captures = (await get(`/devices/${device.alice.id}/captures`, 'alice').expect(200)).body;
      expect(captures).toHaveLength(1);
      expect(captures[0]).toMatchObject({ species: 'ANOPHELES', mosquitoes: 1, needsReview: false });

      const detail = (await get(`/captures/${captures[0].id}`, 'alice').expect(200)).body;
      expect(detail.analysis).toMatchObject({ mosquitoes: 1, species: 'ANOPHELES' });
      expect(detail.analysis.detections[0].bbox).toEqual([1, 2, 10, 20]);

      const photo = await fetch(detail.imageUrl);
      expect(photo.status).toBe(200);
      expect(photo.headers.get('content-type')).toBe('image/jpeg');
      expect(Buffer.from(await photo.arrayBuffer())).toEqual(picture('ANOPHELES'));

      const notes = (await get('/me/notifications', 'alice').expect(200)).body;
      expect(notes.items).toContainEqual(expect.objectContaining({ kind: 'CAPTURES', value: '1', target: device.alice.id }));
    });

    it('does not count the same mosquito again', async () => {
      for (let i = 0; i < 4; i++)
        expect((await send(device.alice, picture('ANOPHELES')).expect(201)).body.newMosquitoes).toBe(0);
      expect((await todayOf(device.alice.id)).anopheles).toBe(1);
      expect(await prisma.image.count({ where: { deviceId: device.alice.id } })).toBe(1);
      // One day folder and one photo: pictures that add nothing are not kept
      expect(await readdir(join(storage, device.alice.id), { recursive: true })).toHaveLength(2);
    });

    it('counts unrecognised mosquitoes as unidentified and ignores non-mosquitoes', async () => {
      await send(device.alice, picture('ANOPHELES', 'UNKNOWN', 'BACKGROUND')).expect(201);
      const res = await send(device.alice, picture('ANOPHELES', 'UNKNOWN', 'BACKGROUND')).expect(201);
      expect(res.body).toMatchObject({ detected: 2, newMosquitoes: 1, total: 2 });
      expect(await todayOf(device.alice.id)).toMatchObject({ anopheles: 1, unidentified: 1, other: 0 });
      const detail = (await get(`/captures/${res.body.captureId}`, 'alice').expect(200)).body;
      expect(detail.analysis).toMatchObject({ mosquitoes: 1, species: null, needsReview: true, detections: [] });
    });
  });

  describe('owners are isolated from each other', () => {
    beforeAll(async () => {
      await send(device.bob, picture('CULEX', 'CULEX', 'AEDES')).expect(201);
      await send(device.bob, picture('CULEX', 'CULEX', 'AEDES')).expect(201);
    });

    it('gives each owner only their own numbers', async () => {
      expect((await get('/me/report', 'alice').expect(200)).body.total).toBe(2);
      const bob = (await get('/me/report', 'bob').expect(200)).body;
      expect(bob.total).toBe(3);
      expect(bob.species.find((s: { species: string }) => s.species === 'ANOPHELES').count).toBe(0);
      for (const who of ['alice', 'bob'] as const) {
        const list = (await get('/devices', who).expect(200)).body;
        expect(list.map((d: { id: string }) => d.id)).toEqual([device[who].id]);
        const other = device[who === 'alice' ? 'bob' : 'alice'].id;
        for (const path of ['/me/notifications', '/me/insights', '/me/overview'])
          expect(JSON.stringify((await get(path, who).expect(200)).body)).not.toContain(other);
      }
    });

    it("forbids every route to another owner's device", async () => {
      const [bobCapture] = (await get(`/devices/${device.bob.id}/captures`, 'bob').expect(200)).body;
      for (const path of ['', '/captures', '/syncs', '/activity', '/commands', '/schedules'])
        await get(`/devices/${device.bob.id}${path}`, 'alice').expect(403);
      await get(`/captures/${bobCapture.id}`, 'alice').expect(403);
      await http.post(`/v1/devices/${device.bob.id}/reset-chamber`).set(as('alice')).expect(403);
      await http.patch(`/v1/devices/${device.bob.id}`).set(as('alice')).send({ nickname: 'mine' }).expect(403);
      await http
        .post('/v1/devices/claim')
        .set(as('alice'))
        .send({ deviceId: device.bob.id, pairingCode: device.bob.pairingCode })
        .expect(400);
    });

    it('keeps fleet-wide views and device keys away from owners', async () => {
      for (const path of ['/analytics/live', '/analytics/summary', '/alerts', '/areas', '/intelligence/overview', '/users'])
        await get(path, 'alice').expect(403);
      await http.post(`/v1/devices/${device.alice.id}/key`).set(as('alice')).expect(403);
      await http.post('/v1/devices').set(as('alice')).send({ type: 'CAMERA_TRAP', areaName: AREA, sector: 'x' }).expect(403);
    });
  });

  describe('the administrator sees every device', () => {
    it('lists all devices and the live activity of each', async () => {
      for (const who of ['admin', 'viewer'] as const) {
        const ids = (await get('/devices', who).expect(200)).body.map((d: { id: string }) => d.id);
        expect(ids).toEqual(expect.arrayContaining([device.alice.id, device.bob.id, device.spare.id]));
        const live = (await get('/analytics/live', who).expect(200)).body;
        const recent = live.recent.filter((r: { area: string }) => r.area === 'E2E-Cam');
        expect(new Set(recent.map((r: { deviceId: string }) => r.deviceId))).toEqual(new Set([device.alice.id, device.bob.id]));
        expect(recent.reduce((a: number, r: { mosquitoes: number }) => a + r.mosquitoes, 0)).toBe(5);
        expect(live.captures).toBeGreaterThanOrEqual(5);
        expect(live.devices.reportingToday).toBeGreaterThanOrEqual(2);
      }
    });

    it('can open any capture and its photo, without learning who owns it', async () => {
      const owners = await prisma.user.findMany({ where: { email: { in: [EMAIL.alice, EMAIL.bob] } } });
      const secrets = owners.flatMap((u) => [u.id, u.email, u.name]);
      for (const who of ['admin', 'viewer'] as const) {
        const bodies: unknown[] = [(await get('/devices', who)).body, (await get('/analytics/live', who)).body];
        for (const d of [device.alice, device.bob]) {
          const captures = (await get(`/devices/${d.id}/captures`, who).expect(200)).body;
          expect(captures.length).toBeGreaterThan(0);
          const detail = (await get(`/captures/${captures[0].id}`, who).expect(200)).body;
          expect((await fetch(detail.imageUrl)).status).toBe(200);
          bodies.push(captures, detail, (await get(`/devices/${d.id}`, who)).body);
        }
        const text = JSON.stringify(bodies);
        for (const secret of secrets) expect(text).not.toContain(secret);
      }
    });

    it('adds the devices up in the area analytics', async () => {
      const days = (await get('/analytics/area-days?days=1', 'admin').expect(200)).body;
      expect(days.some((d: { area: string }) => d.area === AREA)).toBe(true);
    });

    it('raises one high-risk alert per device per day', async () => {
      await send(device.bob, picture('CULEX', 'CULEX', 'AEDES', 'AEDES')).expect(201);
      await send(device.bob, picture('CULEX', 'CULEX', 'AEDES', 'AEDES')).expect(201);
      const ids = [device.alice.id, device.bob.id];
      const alerts = (await get('/alerts', 'admin').expect(200)).body.filter(
        (a: { kind: string; deviceId: string }) => a.kind === 'ACTIVITY' && ids.includes(a.deviceId),
      );
      expect(alerts.map((a: { deviceId: string }) => a.deviceId).sort()).toEqual([...ids].sort());
    });

    it('includes an unclaimed device, which no owner sees', async () => {
      await send(device.spare, picture('CULEX')).expect(201);
      await send(device.spare, picture('CULEX')).expect(201);
      const live = (await get('/analytics/live', 'admin').expect(200)).body;
      expect(live.recent[0].deviceId).toBe(device.spare.id);
      expect((await get('/me/report', 'alice')).body.total).toBe(2);
    });
  });

  describe('photo links', () => {
    it('rejects altered or expired links', async () => {
      const [capture] = (await get(`/devices/${device.alice.id}/captures`, 'alice').expect(200)).body;
      const attempt = async (change: (u: URL) => void) => {
        const u = new URL(capture.imageUrl);
        change(u);
        return (await fetch(u)).status;
      };
      expect(await attempt(() => {})).toBe(200);
      expect(await attempt((u) => u.searchParams.delete('sig'))).toBe(404);
      expect(await attempt((u) => u.searchParams.set('sig', 'x'.repeat(43)))).toBe(404);
      expect(await attempt((u) => u.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 999)))).toBe(404);
      expect(await attempt((u) => u.searchParams.set('exp', '1'))).toBe(404);
      const other = (await get(`/devices/${device.bob.id}/captures`, 'bob')).body[0].id;
      expect(await attempt((u) => (u.pathname = `/v1/media/${other}`))).toBe(404);
    });
  });

  describe('failures and recovery', () => {
    it('asks the camera to retry while the AI is down, counting nothing', async () => {
      const before = await prisma.trapFrame.count({ where: { deviceId: device.alice.id } });
      aiMode = 'down';
      await send(device.alice, picture('AEDES', 'AEDES', 'AEDES')).expect(503);
      expect((await http.get('/health').expect(200)).body.ai).toBe('down');
      aiMode = 'garbage';
      await send(device.alice, picture('AEDES')).expect(503);
      aiMode = 'reject';
      await send(device.alice, picture('AEDES')).expect(422);
      aiMode = 'ok';
      expect(await prisma.trapFrame.count({ where: { deviceId: device.alice.id } })).toBe(before);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: device.alice.id } })).status).toBe('ONLINE');
    });

    it('counts correctly when pictures arrive at the same moment', async () => {
      await http.post(`/v1/devices/${device.alice.id}/reset-chamber`).set(as('alice')).expect(200);
      const results = await Promise.all(
        Array.from({ length: 8 }, () => send(device.alice, picture('CULEX', 'CULEX', 'CULEX'))),
      );
      expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
      expect(results.reduce((a, r) => a + r.body.newMosquitoes, 0)).toBe(3);
    });

    it('restarts counting when the owner empties the trap', async () => {
      await http.post(`/v1/devices/${device.alice.id}/reset-chamber`).set(as('alice')).expect(200);
      const before = (await get('/me/report', 'alice')).body.total;
      expect((await send(device.alice, picture('CULEX'))).body.newMosquitoes).toBe(0);
      expect((await send(device.alice, picture('CULEX'))).body).toMatchObject({ newMosquitoes: 1, total: 1 });
      expect((await get('/me/report', 'alice')).body.total).toBe(before + 1);
    });

    it('limits how fast one camera can send', async () => {
      env.INGEST_MIN_INTERVAL_S = 60;
      try {
        await send(device.alice, picture()).expect(429);
      } finally {
        env.INGEST_MIN_INTERVAL_S = 0;
      }
    });

    it('marks a silent camera offline by its own timeout, and back online later', async () => {
      const ingest = app.get(IngestService);
      // Quiet for ten minutes is normal for a camera, though far beyond the heartbeat timeout
      const later = new Date(Date.now() + 10 * 60_000);
      expect(await app.get(TelemetryService).markStaleDevicesOffline(later)).not.toContain(device.alice.id);
      expect(await ingest.markSilentCamerasOffline(later)).not.toContain(device.alice.id);
      expect(await ingest.markSilentCamerasOffline(new Date(Date.now() + 3 * 3600_000))).toContain(device.alice.id);
      expect((await get(`/devices/${device.alice.id}`, 'alice')).body.status).toBe('OFFLINE');
      await send(device.alice, picture()).expect(201);
      expect((await get(`/devices/${device.alice.id}`, 'alice')).body.status).toBe('ONLINE');
      const kinds = (await get('/alerts', 'admin')).body
        .filter((a: { deviceId?: string }) => a.deviceId === device.alice.id)
        .map((a: { kind: string }) => a.kind);
      expect(kinds).toEqual(expect.arrayContaining(['DEVICE_OFFLINE', 'DEVICE_ONLINE']));
    });

    it('stops accepting a key the moment it is replaced', async () => {
      const res = await http.post(`/v1/devices/${device.bob.id}/key`).set(as('admin')).expect(201);
      await send(device.bob, picture()).expect(401);
      await send({ id: device.bob.id, key: res.body.deviceKey }, picture()).expect(201);
      await http.post(`/v1/devices/${device.bob.id}/key`).set(as('viewer')).expect(403);
      await http.post('/v1/devices/MSQ-000000/key').set(as('admin')).expect(404);
    });
  });
});
