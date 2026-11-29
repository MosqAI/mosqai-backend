// Issues a new camera key for a device (the old one stops working) and prints it
// once, to paste into the firmware's secrets.h.
// Usage: pnpm device:key MSQ-001
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { hashDeviceKey, newDeviceKey } from '../src/ingest/device-key.js';

const id = process.argv[2]?.toUpperCase();
if (!id) {
  console.error('Usage: pnpm device:key <device id, e.g. MSQ-001>');
  process.exit(1);
}
const url = new URL(process.env.DATABASE_URL!);
const schema = url.searchParams.get('schema') ?? 'public';
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }, { schema }) });
try {
  const key = newDeviceKey();
  const { count } = await prisma.device.updateMany({ where: { id }, data: { credentialHash: hashDeviceKey(key) } });
  if (!count) {
    console.error(`No device ${id}`);
    process.exitCode = 1;
  } else {
    await prisma.auditLog.create({ data: { action: 'device.issue-key', target: id, data: { via: 'script' } } });
    console.log(`DEVICE_ID   ${id}\nDEVICE_KEY  ${key}\n(Shown once; only its hash is stored.)`);
  }
} finally {
  await prisma.$disconnect();
}
