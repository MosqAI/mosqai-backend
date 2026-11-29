// Stands in for the ESP32-CAM: sends a picture to the backend exactly as the
// firmware does. Needs a running backend and AI service.
// Usage: pnpm simulate:camera <deviceId> <deviceKey> <picture.jpg> [times] [secondsBetween]
// A new mosquito is counted once the majority of the last 3 pictures show it, so
// send at least 2.
import { readFile } from 'node:fs/promises';

const [deviceId, key, file, times = '2', gap = '6'] = process.argv.slice(2);
if (!deviceId || !key || !file) {
  console.error('Usage: pnpm simulate:camera <deviceId> <deviceKey> <picture.jpg> [times] [secondsBetween]');
  process.exit(1);
}
const api = (process.env.BACKEND_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/$/, '');
const headers = { 'x-device-id': deviceId, 'x-device-key': key };

const ping = await fetch(`${api}/v1/ingest/ping`, { headers });
console.log(`ping  ${ping.status} ${await ping.text()}`);
if (!ping.ok) process.exit(1);

const picture = new Uint8Array(await readFile(file));
for (let i = 1; i <= Number(times); i++) {
  const form = new FormData();
  form.append('file', new Blob([picture], { type: 'image/jpeg' }), 'capture.jpg');
  const res = await fetch(`${api}/v1/ingest/frames`, { method: 'POST', headers, body: form });
  console.log(`frame ${i} ${res.status} ${await res.text()}`);
  if (i < Number(times)) await new Promise((r) => setTimeout(r, Number(gap) * 1000));
}
