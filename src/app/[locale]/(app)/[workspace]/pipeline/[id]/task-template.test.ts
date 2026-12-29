import { describe, expect, it } from 'vitest';

import { normalizeTaskTitle } from '@/lib/k5-pipeline/task-title';
import { distinctReasons, planTemplateTasks, resolveTemplateTitle, titlesFromCatalogs, type TemplateTitles } from './task-template';

const catalog = (steps: Record<string, string>) => ({ Pipeline: { detail: { tasksTab: { template: { steps } } } } });

const currentTitles = {
  t6: 'Çalışma programını oku',
  t5: 'Ortakları belirle',
  t4: 'Konsept notu taslağı',
};

const knownTitles: TemplateTitles = {
  t6: ['Çalışma programını oku', 'Read the work programme'],
  t5: ['Ortakları belirle', 'Identify partners'],
  t4: ['Konsept notu taslağı', 'Concept note draft'],
};

const plan = (existingTitles: string[]) => planTemplateTasks({ currentTitles, knownTitles, existingTitles });

describe('planTemplateTasks (NG-626)', () => {
  it('creates all three steps, in template order, when the card has no task yet', () => {
    const p = plan([]);
    expect(p.toCreate).toEqual([
      { id: 't6', title: 'Çalışma programını oku' },
      { id: 't5', title: 'Ortakları belirle' },
      { id: 't4', title: 'Konsept notu taslağı' },
    ]);
    expect(p.present).toEqual([]);
  });

  it('skips a step whose title is already on the card and creates only the rest', () => {
    const p = plan(['Ortakları belirle', 'Kendi görevim']);
    expect(p.present).toEqual(['t5']);
    expect(p.toCreate.map((s) => s.id)).toEqual(['t6', 't4']);
  });

  it('a second run on the same card creates nothing', () => {
    const p = plan(['Çalışma programını oku', 'Ortakları belirle', 'Konsept notu taslağı']);
    expect(p.toCreate).toEqual([]);
    expect(p.present).toEqual(['t6', 't5', 't4']);
  });

  it('matches a step in the other catalog language, so switching UI language does not duplicate it', () => {
    const p = plan(['Identify partners']);
    expect(p.present).toEqual(['t5']);
    expect(p.toCreate.map((s) => s.id)).toEqual(['t6', 't4']);
  });

  it('ignores case, surrounding spaces and inner whitespace (Turkish dotless i included)', () => {
    expect(plan(['  ÇALIŞMA   programını  OKU ']).present).toEqual(['t6']);
    expect(plan(['KONSEPT NOTU TASLAĞI']).present).toEqual(['t4']);
  });

  it('does not treat a different title as a match', () => {
    const p = plan(['Ortakları belirle (eski)']);
    expect(p.present).toEqual([]);
    expect(p.toCreate).toHaveLength(3);
  });

  it('titlesFromCatalogs collects each step title from every catalog, without duplicates', () => {
    const titles = titlesFromCatalogs([
      catalog({ t6: 'Çalışma programını oku', t5: 'Ortakları belirle', t4: 'Konsept notu taslağı' }),
      catalog({ t6: 'Read the work programme', t5: 'Identify partners', t4: 'Concept note draft' }),
    ]);
    expect(titles.t6).toEqual(['Çalışma programını oku', 'Read the work programme']);
    expect(titles.t4).toEqual(['Konsept notu taslağı', 'Concept note draft']);
  });

  it('titlesFromCatalogs fails loudly when a step has no title in any catalog', () => {
    expect(() => titlesFromCatalogs([catalog({ t6: 'x', t5: 'y' })])).toThrow(/t4/);
    expect(() => titlesFromCatalogs([{}])).toThrow(/t6/);
  });

  it('normalizeTaskTitle folds İ, I, ı and i to one letter, whatever the UI locale (R-2)', () => {
    expect(normalizeTaskTitle('İLK')).toBe('ilk');
    expect(normalizeTaskTitle('ILK')).toBe('ilk');
    expect(normalizeTaskTitle('ılk')).toBe('ilk');
    expect(normalizeTaskTitle('ilk')).toBe('ilk');
  });

  it('resolveTemplateTitle returns the catalog text of the matching title, so the stored title is the catalog text (Ö-5)', () => {
    expect(resolveTemplateTitle(knownTitles.t6, '  ÇALIŞMA   programını  OKU ')).toBe('Çalışma programını oku');
    expect(resolveTemplateTitle(knownTitles.t5, 'IDENTIFY PARTNERS')).toBe('Identify partners');
    expect(resolveTemplateTitle(knownTitles.t5, 'identify partners')).toBe('Identify partners');
    expect(resolveTemplateTitle(knownTitles.t6, 'ÇALIŞMA PROGRAMINI OKU')).toBe('Çalışma programını oku');
    expect(resolveTemplateTitle(knownTitles.t6, 'çalışma programını oku')).toBe('Çalışma programını oku');
  });

  it('resolveTemplateTitle returns null for a title that is not one of the step titles (B-1)', () => {
    expect(resolveTemplateTitle(knownTitles.t6, 'Rastgele başlık')).toBeNull();
    expect(resolveTemplateTitle(knownTitles.t6, '   ')).toBeNull();
  });

  it('distinctReasons keeps each failure reason once, in the order it first happened (Ö-1)', () => {
    expect(distinctReasons(['TASK_SAVE_FAILED', 'OPPORTUNITY_NOT_FOUND', 'TASK_SAVE_FAILED'])).toEqual([
      'TASK_SAVE_FAILED',
      'OPPORTUNITY_NOT_FOUND',
    ]);
    expect(distinctReasons([])).toEqual([]);
  });
});
