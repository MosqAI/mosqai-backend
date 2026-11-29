// Trap photos on local disk, served through short-lived signed links so an app
// can put them in an <Image> without sending its access token.
import { Controller, Get, Global, Inject, Injectable, Module, NotFoundException, Param, Query, Res, StreamableFile } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Public } from '../auth/auth.decorators.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.module.js';

const PREFIX = 'local:';
const LINK_TTL_S = 3600;
export const IMAGE_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;
export type ImageExtension = keyof typeof IMAGE_TYPES;

@Injectable()
export class StorageService {
  constructor(@Inject(ENV) private readonly env: Env) {}

  /** Absolute path of a stored key, refusing anything that would leave the storage folder. */
  private path(key: string) {
    const root = resolve(this.env.STORAGE_LOCAL_PATH);
    const full = resolve(root, key.slice(PREFIX.length));
    if (!full.startsWith(root + sep)) throw new NotFoundException('Image not found');
    return full;
  }

  async save(deviceId: string, at: Date, extension: ImageExtension, data: Buffer) {
    const key = `${PREFIX}${deviceId}/${at.toISOString().slice(0, 10)}/${randomUUID()}.${extension}`;
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return key;
  }

  async remove(key: string) {
    await rm(this.path(key), { force: true });
  }

  async read(key: string): Promise<Buffer> {
    if (!key.startsWith(PREFIX)) throw new NotFoundException('Image not found');
    return readFile(this.path(key)).catch(() => {
      throw new NotFoundException('Image not found');
    });
  }

  sign(imageId: string, expires: number) {
    return createHmac('sha256', `media:${this.env.JWT_ACCESS_SECRET}`).update(`${imageId}.${expires}`).digest('base64url');
  }

  verify(imageId: string, expires: string, signature: string) {
    if (!(Number(expires) > Date.now() / 1000)) return false;
    const expected = Buffer.from(this.sign(imageId, Number(expires)));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  /** This API's public address: configured, or whatever address the caller used. */
  baseUrl(req: Request) {
    const configured = this.env.PUBLIC_API_URL || this.env.RENDER_EXTERNAL_URL;
    return (configured || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  }

  /** Temporary link to a stored photo, or null when there is no photo (demo rows). */
  url(base: string, image: { id: string; storageKey: string }) {
    if (!image.storageKey.startsWith(PREFIX)) return null;
    const expires = Math.floor(Date.now() / 1000) + LINK_TTL_S;
    return `${base}/v1/media/${image.id}?exp=${expires}&sig=${this.sign(image.id, expires)}`;
  }
}

@Controller('media')
class MediaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /** No bearer token: the signature, issued only to people allowed to see the capture, is the permission. */
  @Public()
  @Get(':id')
  async image(
    @Param('id') id: string,
    @Query('exp') exp = '',
    @Query('sig') sig = '',
    @Res({ passthrough: true }) res: Response,
  ) {
    const image = this.storage.verify(id, String(exp), String(sig))
      ? await this.prisma.image.findUnique({ where: { id }, select: { storageKey: true } })
      : null;
    if (!image) throw new NotFoundException('Image not found');
    const data = await this.storage.read(image.storageKey);
    const extension = image.storageKey.split('.').pop() as ImageExtension;
    res.set({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    return new StreamableFile(data, { type: IMAGE_TYPES[extension] ?? 'application/octet-stream' });
  }
}

@Global()
@Module({ controllers: [MediaController], providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
