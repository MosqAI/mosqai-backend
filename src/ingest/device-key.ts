// The secret each camera trap carries in its firmware. Only its hash is stored.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const hashDeviceKey = (key: string) => createHash('sha256').update(key).digest('hex');

export const newDeviceKey = () => `mqk_${randomBytes(32).toString('base64url')}`;

export function deviceKeyMatches(key: string, storedHash: string) {
  const given = Buffer.from(hashDeviceKey(key));
  const stored = Buffer.from(storedHash);
  return given.length === stored.length && timingSafeEqual(given, stored);
}
