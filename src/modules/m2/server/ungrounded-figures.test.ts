import { describe, it, expect } from 'vitest';
import { containsFigure, groundingLevel, needsFigureReview } from './ungrounded-figures';

// NG-456 B1: the figure scan that runs on sections drafted without background text.
describe('containsFigure', () => {
  it.each([
    ['a digit', 'The consortium has 3 partners.'],
    ['a year', 'Starting in 2027 the pilot runs.'],
    ['a percentage', 'A grant of 35%'],
    ['a euro sign', 'Budget €250k'],
    ['a Turkish lira sign', 'Bütçe ₺1.200'],
    ['a dollar sign', 'Costs $4'],
    ['an upper-case currency code', 'Funding of 500 000 EUR'],
    ['TL as a currency code', 'Bütçe 900 TL'],
    ['a lower-case Turkish money word', 'beş milyon euro bütçe'],
    ['a lower-case Turkish percent word', 'yüzde otuz hibe'],
    ['a lower-case euro word', 'bütçe euro cinsinden'],
    ['a lower-case avro word', 'bütçe avro cinsinden'],
    ['a lower-case English money word', 'a budget of five million euro'],
    ['a lower-case English percent word', 'a grant of thirty percent'],
    ['a lower-case million word', 'the pilot costs two million'],
    ['an upper-case Turkish percent word', 'YÜZDE OTUZ hibe'],
  ])('finds %s', (_name, text) => {
    expect(containsFigure(text)).toBe(true);
  });

  it.each([
    ['plain prose', 'The section describes the project aims in general terms.'],
    ['the placeholder the prompt asks for', '[YER TUTUCU]'],
    ['the word "try" in lower case', 'We will try a new approach.'],
    ['an empty string', ''],
    ['"Europe" as a place name', 'Horizon Europe programı kapsamında'],
    ['"Eurozone" as a word', 'Eurozone üyeleri'],
    ['a percent-like word inside another word', 'yüzdelik artış beklenmiyor'],
    ['"milyonlarca" (a word that merely starts with milyon)', 'Milyonlarca kişi'],
  ])('does not flag %s', (_name, text) => {
    expect(containsFigure(text)).toBe(false);
  });
});

describe('needsFigureReview', () => {
  it('flags a section with no background text that contains a figure', () => {
    expect(needsFigureReview('Three partners will deliver 40% of the work.', false)).toBe(true);
  });

  it('does not flag a section with no figure', () => {
    expect(needsFigureReview('[YER TUTUCU] describes the approach in general terms.', false)).toBe(false);
  });

  it('does not flag a grounded section, even when it contains figures (they come from the documents)', () => {
    expect(needsFigureReview('Pilot on 40 farms.', true)).toBe(false);
  });
});

describe('groundingLevel', () => {
  it('is full when every section had background text', () => {
    expect(groundingLevel({ summary: true, impact: true })).toBe('full');
  });

  it('is partial when some sections had background text and some did not', () => {
    expect(groundingLevel({ summary: true, impact: false })).toBe('partial');
  });

  it('is none when no section had background text', () => {
    expect(groundingLevel({ summary: false, impact: false })).toBe('none');
  });

  it('is none for a draft with no sections', () => {
    expect(groundingLevel({})).toBe('none');
  });
});
