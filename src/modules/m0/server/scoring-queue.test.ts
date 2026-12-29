import { describe, expect, it } from 'vitest';
import { type CallFitCall, scoreOpenCalls, scoreOpenCallsQueued } from '@/modules/m0/server/call-fit';
import { enqueue, yieldTurn } from '@/modules/m0/server/scoring-queue';

const NOW = '2026-12-27T17:56:00.000Z';

const profileOf = (keywords: string[]) => ({
  country: 'TR',
  orgType: 'SME',
  trlRange: [4, 7] as const,
  keywords,
});

const call = (over: Partial<CallFitCall> & Pick<CallFitCall, 'identifier' | 'title'>): CallFitCall => ({
  keywords: [],
  description: null,
  callTitle: null,
  eligibleCountries: ['TR'],
  eligibleApplicantTypes: [],
  trl: 5,
  deadlineAts: ['2027-09-01T17:00:00.000Z'],
  ...over,
});

const calls: CallFitCall[] = Array.from({ length: 40 }, (_, i) =>
  call({
    identifier: `C-${String(i).padStart(3, '0')}`,
    title: i % 3 === 0 ? `Turizm agenda ${i}` : `Enerji ${i}`,
    keywords: i % 2 === 0 ? ['turizm'] : ['enerji'],
    description: i % 5 === 0 ? 'kırsal turizm ve kültür' : null,
  }),
);

describe('scoring queue (NG-664)', () => {
  it('a failing job rejects only its own caller; the next job still runs', async () => {
    const failed = enqueue(() => {
      throw new Error('boom');
    });
    const next = enqueue(async () => 'after');

    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('after');
  });

  it('a rejected async job does not block the queue either', async () => {
    const failed = enqueue(async () => Promise.reject(new Error('async boom')));
    const next = enqueue(async () => 42);

    await expect(failed).rejects.toThrow('async boom');
    await expect(next).resolves.toBe(42);
  });

  it('jobs never overlap: each starts only after the previous one settled', async () => {
    let running = 0;
    let maxRunning = 0;
    const job = (id: number) =>
      enqueue(async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await yieldTurn();
        await yieldTurn();
        running -= 1;
        return id;
      });

    const results = await Promise.all([job(1), job(2), job(3)]);

    expect(results).toEqual([1, 2, 3]);
    expect(maxRunning).toBe(1);
  });

  it('scoring gives the event loop a turn between calls, not only at the end', async () => {
    let ticks = 0;
    let stop = false;
    const tick = (): void => {
      if (stop) return;
      ticks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    const result = await scoreOpenCallsQueued(profileOf(['turizm']), calls, NOW);
    stop = true;

    expect(ticks).toBeGreaterThanOrEqual(calls.length / 2);
    expect(result.items).toHaveLength(calls.length);
  });

  it('the queued result is the same as the synchronous one, item for item', async () => {
    const profile = profileOf(['turizm', 'enerji']);

    const queued = await scoreOpenCallsQueued(profile, calls, NOW);

    expect(queued).toEqual(scoreOpenCalls(profile, calls, NOW));
  });

  it('two profiles scored at the same time each get their own result', async () => {
    const pTourism = profileOf(['turizm']);
    const pEnergy = profileOf(['enerji']);

    const [a, b] = await Promise.all([
      scoreOpenCallsQueued(pTourism, calls, NOW),
      scoreOpenCallsQueued(pEnergy, calls, NOW),
    ]);

    expect(a).toEqual(scoreOpenCalls(pTourism, calls, NOW));
    expect(b).toEqual(scoreOpenCalls(pEnergy, calls, NOW));
    expect(a).not.toEqual(b);
  });

  it('a changed profile gives the new result on the next request', async () => {
    const first = await scoreOpenCallsQueued(profileOf(['turizm']), calls, NOW);
    const second = await scoreOpenCallsQueued(profileOf(['enerji']), calls, NOW);

    expect(second).toEqual(scoreOpenCalls(profileOf(['enerji']), calls, NOW));
    expect(second).not.toEqual(first);
  });

  it('a changed call text is scored from the new text, not from the earlier text of the same identifier', async () => {
    const profile = profileOf(['kültür']);
    const before = [call({ identifier: 'X-1', title: 'Genel çağrı', description: 'eski metin' })];
    const after = [call({ identifier: 'X-1', title: 'Genel çağrı', description: 'kırsal kültür projeleri' })];

    const first = await scoreOpenCallsQueued(profile, before, NOW);
    const second = await scoreOpenCallsQueued(profile, after, NOW);

    expect(first).toEqual(scoreOpenCalls(profile, before, NOW));
    expect(second).toEqual(scoreOpenCalls(profile, after, NOW));
    expect(second.items[0]?.bodyHits.length ?? 0).toBeGreaterThan(first.items[0]?.bodyHits.length ?? 0);
  });

  it('a call that throws while scoring fails its own request; the next request is scored normally', async () => {
    const broken = call({ identifier: 'BAD', title: 'Bozuk' });
    Object.defineProperty(broken, 'eligibleCountries', {
      get() {
        throw new Error('broken row');
      },
    });

    await expect(scoreOpenCallsQueued(profileOf(['turizm']), [broken], NOW)).rejects.toThrow('broken row');
    const ok = await scoreOpenCallsQueued(profileOf(['turizm']), calls, NOW);

    expect(ok).toEqual(scoreOpenCalls(profileOf(['turizm']), calls, NOW));
  });
});
