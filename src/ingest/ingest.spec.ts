import { toSightings } from '../ai/ai.service.js';
import { countFrame, type PreviousFrame } from './counting.js';
import { deviceKeyMatches, hashDeviceKey, newDeviceKey } from './device-key.js';
import { imageType } from './ingest.module.js';

const A = { species: 'ANOPHELES' as const, confidence: 0.9 };
const C = { species: 'CULEX' as const, confidence: 0.8 };
const U = { species: null, confidence: 0.3 };

/** Runs a series of pictures through the counter, like the service does. */
function run(pictures: any[], window = 3) {
  const history: PreviousFrame[] = [];
  return pictures.map((picture) => {
    if (picture === 'reset') {
      history.unshift({ reset: true, detected: 0, total: 0, counted: {} });
      return null;
    }
    const r = countFrame<typeof A | typeof C | typeof U>(picture, history.slice(0, window), window);
    history.unshift({ reset: false, detected: picture.length, total: r.total, counted: r.counted });
    return r;
  });
}
const news = (results: ReturnType<typeof run>) => results.map((r) => r?.newCount ?? null);
const sumOf = (counted: object) => Object.values(counted as Record<string, number>).reduce((a, b) => a + b, 0);

describe('counting new mosquitoes', () => {
  it('counts a mosquito once, after most recent pictures show it', () => {
    expect(news(run([[A], [A], [A], [A]]))).toEqual([0, 1, 0, 0]);
  });

  it('ignores a detection that appears in only one picture', () => {
    expect(news(run([[], [A], [], [], []]))).toEqual([0, 0, 0, 0, 0]);
  });

  it('counts immediately when smoothing is off', () => {
    expect(news(run([[A], [A], [A, C]], 1))).toEqual([1, 0, 1]);
  });

  it('attributes only the additional mosquito to its species', () => {
    const r = run([[A], [A], [A, C], [A, C]]);
    expect(news(r)).toEqual([0, 1, 0, 1]);
    expect(r[3]!.fresh).toEqual([C]);
    expect(r[3]!.counted).toEqual({ ANOPHELES: 1, CULEX: 1 });
    expect(r[3]!.total).toBe(2);
  });

  it('never lowers the total when a mosquito is hidden in a picture', () => {
    const r = run([[A, C], [A, C], [], [], [A, C], [A, C]]);
    expect(r.reduce((a, x) => a + x!.newCount, 0)).toBe(2);
    expect(r.at(-1)!.total).toBe(2);
  });

  it('keeps an unrecognised mosquito as unidentified', () => {
    const r = run([[U], [U]]);
    expect(r[1]!.fresh).toEqual([U]);
    expect(r[1]!.counted).toEqual({ UNIDENTIFIED: 1 });
  });

  it('reports a confirmed catch it cannot point to as unidentified', () => {
    // The picture that confirms the first mosquito shows nothing new to point at.
    const r = run([[], [A, C], [A]], 3);
    expect(r[2]!.newCount).toBe(1);
    expect(sumOf(r[2]!.counted)).toBe(r[2]!.total);
  });

  it('starts again from zero after the trap is emptied', () => {
    expect(news(run([[A, A], [A, A], 'reset', [C], [C]]))).toEqual([0, 2, null, 0, 1]);
  });

  it('keeps species totals equal to the total over a long noisy series', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (const window of [1, 3, 5]) {
      const pictures = Array.from({ length: 400 }, () =>
        random(25) === 0 ? 'reset' : Array.from({ length: random(5) }, () => [A, C, U][random(3)]),
      );
      let sum = 0;
      for (const r of run(pictures, window)) {
        if (!r) {
          sum = 0;
          continue;
        }
        sum += r.newCount;
        expect(r.total).toBe(sum);
        expect(sumOf(r.counted)).toBe(sum);
        expect(r.fresh.length).toBeLessThanOrEqual(r.newCount);
      }
    }
  });
});

describe('reading the AI response', () => {
  const box = { box_xyxy: [10, 20, 40, 80], detection_score: 0.9, classification_score: 0.99 };

  it('converts boxes to x, y, width, height and keeps the three genera', () => {
    expect(toSightings({ count: 1, detections: [{ ...box, label: 'AEDES', needs_human_verification: false }] })).toEqual([
      { species: 'AEDES', confidence: 0.99, bbox: [10, 20, 30, 60], needsReview: false },
    ]);
  });

  it('never turns UNKNOWN into the harmless "other" species', () => {
    const [s] = toSightings({
      count: 1,
      detections: [{ ...box, label: 'UNKNOWN', needs_human_verification: true, review_reasons: ['unsupported_mosquito_genus'] }],
    });
    expect(s).toMatchObject({ species: null, needsReview: true });
  });

  it('drops boxes the AI says are probably not mosquitoes', () => {
    const detections = [{ ...box, label: 'UNKNOWN', review_reasons: ['likely_background_or_non_mosquito'] }];
    expect(toSightings({ count: 1, detections })).toEqual([]);
  });
});

describe('device input', () => {
  it('accepts pictures by their content, not their name', () => {
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('jpg');
    expect(imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('png');
    expect(imageType(Buffer.from('RIFF0000WEBPVP8 ', 'latin1'))).toBe('webp');
    expect(imageType(Buffer.from('not an image'))).toBeNull();
    expect(imageType(Buffer.alloc(0))).toBeNull();
  });

  it('matches only the key that was issued', () => {
    const key = newDeviceKey();
    expect(deviceKeyMatches(key, hashDeviceKey(key))).toBe(true);
    expect(deviceKeyMatches(newDeviceKey(), hashDeviceKey(key))).toBe(false);
    expect(deviceKeyMatches(key, 'short')).toBe(false);
  });
});
