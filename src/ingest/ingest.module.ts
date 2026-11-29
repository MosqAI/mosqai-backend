// Camera traps talk to the backend here (HTTP, multipart). Contract:
// mosqai-docs/contracts/camera-http.md
import {
  BadRequestException,
  CanActivate,
  Controller,
  createParamDecorator,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Module,
  Param,
  Post,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AiService } from '../ai/ai.service.js';
import { CurrentUser, Public, type AuthUser } from '../auth/auth.decorators.js';
import { PrismaService } from '../prisma/prisma.module.js';
import type { ImageExtension } from '../storage/storage.service.js';
import { TelemetryModule } from '../telemetry/telemetry.service.js';
import { deviceKeyMatches } from './device-key.js';
import { IngestService } from './ingest.service.js';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** The file type from its first bytes; what the sender claims is not trusted. */
export function imageType(data: Buffer): ImageExtension | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Guards run before the upload is read, so strangers cannot make the server buffer files. */
@Injectable()
class DeviceKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const id = String(req.headers['x-device-id'] ?? '').toUpperCase();
    const key = String(req.headers['x-device-key'] ?? '');
    const device = id && key ? await this.prisma.device.findUnique({ where: { id }, select: { id: true, credentialHash: true } }) : null;
    // One answer for every failure, so device ids cannot be probed.
    if (!device?.credentialHash || !deviceKeyMatches(key, device.credentialHash))
      throw new UnauthorizedException('Unknown device or wrong device key');
    req.deviceId = device.id;
    return true;
  }
}

const DeviceId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest().deviceId);

@Controller('ingest')
@Public()
@UseGuards(DeviceKeyGuard)
class IngestController {
  constructor(
    private readonly ingest: IngestService,
    private readonly ai: AiService,
  ) {}

  /** Start-up check for a device: are my credentials accepted, and can pictures be analysed? */
  @Get('ping')
  async ping(@DeviceId() deviceId: string) {
    return { deviceId, ai: await this.ai.status() };
  }

  @Post('frames')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 5 } }))
  frame(@DeviceId() deviceId: string, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer.length) throw new BadRequestException('Send the picture in a multipart field called "file"');
    const extension = imageType(file.buffer);
    if (!extension) throw new BadRequestException('The file is not a JPEG, PNG or WebP picture');
    return this.ingest.frame(deviceId, file.buffer, extension);
  }
}

@Controller('devices')
class ChamberController {
  constructor(private readonly ingest: IngestService) {}

  @Post(':id/reset-chamber')
  @HttpCode(200)
  reset(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.ingest.resetChamber(user, id);
  }
}

@Module({
  imports: [TelemetryModule],
  controllers: [IngestController, ChamberController],
  providers: [IngestService, DeviceKeyGuard],
  exports: [IngestService],
})
export class IngestModule {}
