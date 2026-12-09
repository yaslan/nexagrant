import { describe, expect, it } from 'vitest';
import { budgetDisplay, effectiveTopicStatus, notPastDeadlineWhere } from './call-display';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const PAST = new Date('2026-11-01T00:00:00.000Z');
const FUTURE = new Date('2026-12-31T00:00:00.000Z');

describe('effectiveTopicStatus', () => {
  it('turns a stored OPEN topic with a passed deadline into CLOSED', () => {
    expect(effectiveTopicStatus({ status: 'OPEN', nextDeadlineAt: PAST }, NOW)).toBe('CLOSED');
  });

  it('turns a stored FORTHCOMING topic with a passed deadline into CLOSED', () => {
    expect(effectiveTopicStatus({ status: 'FORTHCOMING', nextDeadlineAt: PAST }, NOW)).toBe('CLOSED');
  });

  it('keeps OPEN and FORTHCOMING when the deadline is still in the future', () => {
    expect(effectiveTopicStatus({ status: 'OPEN', nextDeadlineAt: FUTURE }, NOW)).toBe('OPEN');
    expect(effectiveTopicStatus({ status: 'FORTHCOMING', nextDeadlineAt: FUTURE }, NOW)).toBe('FORTHCOMING');
  });

  it('keeps OPEN when there is no deadline at all', () => {
    expect(effectiveTopicStatus({ status: 'OPEN', nextDeadlineAt: null }, NOW)).toBe('OPEN');
  });

  it('treats a deadline equal to now as not yet passed', () => {
    expect(effectiveTopicStatus({ status: 'OPEN', nextDeadlineAt: NOW }, NOW)).toBe('OPEN');
  });

  it('keeps CLOSED as CLOSED', () => {
    expect(effectiveTopicStatus({ status: 'CLOSED', nextDeadlineAt: FUTURE }, NOW)).toBe('CLOSED');
  });

  it('compares instants, so a deadline a minute ago is already closed', () => {
    const justPassed = new Date(NOW.getTime() - 60_000);
    expect(effectiveTopicStatus({ status: 'OPEN', nextDeadlineAt: justPassed }, NOW)).toBe('CLOSED');
  });
});

describe('notPastDeadlineWhere', () => {
  it('filters on null or a deadline at or after now', () => {
    expect(notPastDeadlineWhere(NOW)).toEqual({
      OR: [{ nextDeadlineAt: null }, { nextDeadlineAt: { gte: NOW } }],
    });
  });
});

describe('budgetDisplay', () => {
  it('reports a null budget as unknown, never as 0', () => {
    expect(budgetDisplay(null, 'EUR', 'en-GB')).toEqual({ known: false });
    expect(budgetDisplay(undefined, 'EUR', 'en-GB')).toEqual({ known: false });
  });

  it('reports a zero budget as unknown', () => {
    expect(budgetDisplay(0n, 'EUR', 'en-GB')).toEqual({ known: false });
  });

  it('formats a known euro budget in whole euros via money.ts', () => {
    const r = budgetDisplay(500000000n, 'EUR', 'en-GB');
    expect(r).toEqual({ known: true, text: '€5,000,000' });
  });

  it('defaults a blank currency to EUR', () => {
    const r = budgetDisplay(150000n, '  ', 'en-GB');
    expect(r).toEqual({ known: true, text: '€1,500' });
  });

  it('keeps the call currency for non-euro amounts', () => {
    const r = budgetDisplay(1000000n, 'TRY', 'tr-TR');
    expect(r.known).toBe(true);
    expect(r.known && r.text).toContain('₺');
  });
});
