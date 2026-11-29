// Client for the MosqAI AI container (mosqai-ai: GET /health, POST /predict).
// The AI service is stateless: it analyses one picture and keeps nothing, so
// identity, ownership and counting are all this backend's job.
import { Global, HttpException, Inject, Injectable, Logger, Module, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { z } from 'zod';
import { ENV, type Env } from '../config/env.js';
import type { Species } from '../generated/prisma/client.js';

const predictSchema = z.object({
  count: z.number().int().nonnegative(),
  detections: z.array(
    z.object({
      box_xyxy: z.array(z.number()).length(4),
      detection_score: z.number(),
      label: z.string(),
      classification_score: z.number(),
      needs_human_verification: z.boolean().nullish(),
      review_reasons: z.array(z.string()).nullish(),
    }),
  ),
});
export type PredictResponse = z.infer<typeof predictSchema>;

/** One mosquito the AI found in a picture. */
export interface Sighting {
  /** null = a mosquito whose genus the AI would not commit to (its UNKNOWN label). */
  species: Species | null;
  confidence: number;
  /** [x, y, width, height] in image pixels. */
  bbox: number[];
  needsReview: boolean;
}

const GENERA = new Set<string>(['ANOPHELES', 'AEDES', 'CULEX']);

/**
 * Turns the AI response into sightings.
 * - Boxes the classifier calls background (flies, dirt) are not mosquitoes: dropped.
 * - UNKNOWN stays "unidentified". It is deliberately not stored as OTHER, which the
 *   apps present as harmless: an unrecognised mosquito may still be a vector.
 */
export function toSightings(response: PredictResponse): Sighting[] {
  return response.detections
    .filter((d) => !d.review_reasons?.includes('likely_background_or_non_mosquito'))
    .map((d) => {
      const [x1, y1, x2, y2] = d.box_xyxy;
      return {
        species: GENERA.has(d.label) ? (d.label as Species) : null,
        confidence: Math.min(1, Math.max(0, d.classification_score)),
        bbox: [x1, y1, x2 - x1, y2 - y1],
        needsReview: d.needs_human_verification ?? false,
      };
    });
}

@Injectable()
export class AiService {
  private readonly log = new Logger('Ai');

  constructor(@Inject(ENV) private readonly env: Env) {}

  private get base() {
    return this.env.AI_SERVICE_URL.replace(/\/$/, '');
  }

  /** For the backend health check; never throws. */
  async status(): Promise<'up' | 'down' | 'not_configured'> {
    if (!this.base) return 'not_configured';
    try {
      const res = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(2000) });
      const body = (await res.json()) as { models_loaded?: boolean };
      return res.ok && body.models_loaded ? 'up' : 'down';
    } catch {
      return 'down';
    }
  }

  /** Analyses one picture. 503 = try again later; 422 = this picture will never work. */
  async predict(image: Buffer, mimeType: string, extension: string): Promise<Sighting[]> {
    if (!this.base) throw new ServiceUnavailableException('The AI service is not configured');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(image)], { type: mimeType }), `frame.${extension}`);
    try {
      const res = await fetch(`${this.base}/predict`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(this.env.AI_TIMEOUT_S * 1000),
      });
      if (res.status === 400 || res.status === 413 || res.status === 422)
        throw new UnprocessableEntityException('The AI service could not read this picture');
      if (!res.ok) throw new Error(`AI service responded ${res.status}`);
      return toSightings(predictSchema.parse(await res.json()));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.log.warn(`Prediction failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('The AI service is unavailable, try again later');
    }
  }
}

@Global()
@Module({ providers: [AiService], exports: [AiService] })
export class AiModule {}
