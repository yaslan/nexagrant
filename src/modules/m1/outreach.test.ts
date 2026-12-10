import { describe, expect, it } from 'vitest';

import trMessages from '../../../messages/tr.json';
import enMessages from '../../../messages/en.json';
import {
  MAILTO_MAX_LENGTH,
  PARTNER_SEARCH_BASE_URLS,
  PARTNER_SEARCH_SOURCES,
  buildMailto,
  buildPartnerSearchLinks,
  fillTemplate,
  firstMessageDeliveryMode,
  mailtoFits,
  sanitizeQueryText,
} from './outreach';

/**
 * NG-524 (Ö-2): the consortium drafts, measured as the mailto link the screen would build.
 * "Upper bound" inputs: institution 120, call code 40, opportunity title 200 characters.
 * Turkish letters cost 6 characters each once encoded (%C5%9E), so the same text is much longer in
 * Turkish than in ASCII; both are measured.
 */
const UPPER_BOUND_TURKISH = {
  institution: 'Ş'.repeat(120),
  callCode: 'HORIZON-CL5-2024-D3-01-05'.padEnd(40, 'X'),
  projectTitle: 'Ü'.repeat(200),
};
const UPPER_BOUND_ASCII = {
  institution: 'X'.repeat(120),
  callCode: 'C'.repeat(40),
  projectTitle: 'T'.repeat(200),
};

describe('mailto length limit (NG-524 Ö-2)', () => {
  it('the limit is 2000 characters, and a link of exactly that length still fits', () => {
    expect(MAILTO_MAX_LENGTH).toBe(2000);
    const base = buildMailto('S', '').length;
    expect(mailtoFits('S', 'a'.repeat(MAILTO_MAX_LENGTH - base))).toBe(true);
    expect(mailtoFits('S', 'a'.repeat(MAILTO_MAX_LENGTH - base + 1))).toBe(false);
  });

  // NG-524 fix1 (Ö-2, lider kararı = c): no claim that every template fits. Measured sizes differ per
  // template and language; a draft above the limit takes the copy branch (FirstMessageDelivery), so
  // the test asserts that the fit decision follows the measured length exactly.
  it('every template, EN and TR, at upper-bound ASCII inputs: fits exactly when the length is within the limit', () => {
    for (const catalog of [trMessages, enMessages]) {
      const values = UPPER_BOUND_ASCII;
      for (const [id, tpl] of Object.entries(catalog.PartnerOutreach.templates)) {
        const subject = fillTemplate(tpl.subject, values);
        const body = fillTemplate(tpl.body, values);
        const length = buildMailto(subject, body).length;
        expect(mailtoFits(subject, body), id).toBe(length <= MAILTO_MAX_LENGTH);
      }
    }
  });

  it('upper-bound Turkish drafts exceed the limit: the link is not built, the copy hint is shown instead', () => {
    // Measured: TR invite 4759, TR follow-up 3902, EN invite 4556 characters with these inputs.
    const invite = trMessages.PartnerOutreach.templates.invite;
    const subject = fillTemplate(invite.subject, UPPER_BOUND_TURKISH);
    const body = fillTemplate(invite.body, UPPER_BOUND_TURKISH);
    expect(buildMailto(subject, body).length).toBeGreaterThan(MAILTO_MAX_LENGTH);
    expect(mailtoFits(subject, body)).toBe(false);
  });
});

const byId = (links: ReturnType<typeof buildPartnerSearchLinks>) =>
  Object.fromEntries(links.map((l) => [l.id, l]));

describe('buildPartnerSearchLinks', () => {
  const links = byId(
    buildPartnerSearchLinks({
      orgName: 'Fraunhofer Gesellschaft & Co',
      country: 'DE',
      topic: { code: 'HORIZON-CL5-2024-D3-01-05', title: 'Hydrogen valleys' },
    }),
  );

  it('has no LinkedIn deep link in any source, URL or search text (spec D2 l.14)', () => {
    const list = buildPartnerSearchLinks({ orgName: 'Acme', country: 'DE', topic: { code: 'X1', title: 'T' } });
    expect(list.map((l) => l.id)).not.toContain('linkedin');
    expect(PARTNER_SEARCH_SOURCES).not.toContain('linkedin');
    expect(Object.keys(PARTNER_SEARCH_BASE_URLS)).not.toContain('linkedin');
    for (const link of list) expect(`${link.url} ${link.searchText}`.toLowerCase()).not.toContain('linkedin');
  });

  it('returns all four sources in the declared order', () => {
    const list = buildPartnerSearchLinks({ orgName: 'X' });
    expect(list.map((l) => l.id)).toEqual([...PARTNER_SEARCH_SOURCES]);
  });

  it('pre-fills F&T Portal with the encoded organisation name', () => {
    expect(links.ft!.url).toBe(
      `${PARTNER_SEARCH_BASE_URLS.ft}?keywords=Fraunhofer%20Gesellschaft%20%26%20Co`,
    );
    expect(links.ft!.prefilled).toBe(true);
  });

  it('filters Ideal-ist by topic code and needs no copy text then', () => {
    expect(links.idealist!.url).toBe(
      `${PARTNER_SEARCH_BASE_URLS.idealist}?topic_id=HORIZON-CL5-2024-D3-01-05`,
    );
    expect(links.idealist!.prefilled).toBe(true);
    expect(links.idealist!.searchText).toBe('');
  });

  it('gives EEN and GREENET their plain page plus topic + English country name to copy', () => {
    expect(links.een!.url).toBe(PARTNER_SEARCH_BASE_URLS.een);
    expect(links.greenet!.url).toBe(PARTNER_SEARCH_BASE_URLS.greenet);
    expect(links.een!.prefilled).toBe(false);
    expect(links.een!.searchText).toBe('Hydrogen valleys Germany');
    expect(links.greenet!.searchText).toBe('Hydrogen valleys Germany');
  });

  it('encodes non-ASCII names (Turkish characters) as UTF-8', () => {
    const [ft] = buildPartnerSearchLinks({ orgName: 'Türkiye Bilimsel Ölçüm' });
    expect(ft!.url.endsWith('?keywords=T%C3%BCrkiye%20Bilimsel%20%C3%96l%C3%A7%C3%BCm')).toBe(true);
  });

  it('falls back to bare search pages when there is no topic', () => {
    const l = byId(buildPartnerSearchLinks({ orgName: 'Acme', country: null, topic: null }));
    expect(l.idealist!.url).toBe(PARTNER_SEARCH_BASE_URLS.idealist);
    expect(l.idealist!.prefilled).toBe(false);
    expect(l.een!.searchText).toBe('');
  });

  it('ignores a malformed country code', () => {
    const l = byId(buildPartnerSearchLinks({ orgName: 'Acme', country: 'Germany', topic: { code: 'X1' } }));
    expect(l.een!.searchText).toBe('X1');
  });

  it('never puts personal data (e-mail, phone) into any URL', () => {
    const list = buildPartnerSearchLinks({
      orgName: 'Acme Ltd jane.doe@acme.example +90 532 123 45 67',
      country: 'TR',
      topic: { code: 'HORIZON-CL4 info@x.org', title: 'Robots call 0212-555-1234' },
    });
    for (const link of list) {
      const decoded = decodeURIComponent(link.url) + ' ' + link.searchText;
      expect(decoded).not.toMatch(/@/);
      expect(decoded).not.toMatch(/532|555/);
      expect(link.url.startsWith('https://')).toBe(true);
    }
    expect(byId(list).ft!.url).toBe(`${PARTNER_SEARCH_BASE_URLS.ft}?keywords=Acme%20Ltd`);
  });
});

describe('sanitizeQueryText', () => {
  it('keeps topic codes intact', () => {
    expect(sanitizeQueryText('HORIZON-CL5-2024-D3-01-05')).toBe('HORIZON-CL5-2024-D3-01-05');
    // A long digit run glued to a code is part of the code, not a phone number.
    expect(sanitizeQueryText('HORIZON-MSCA-2021-101072345')).toBe('HORIZON-MSCA-2021-101072345');
  });
  it('caps length at 200 characters', () => {
    expect(sanitizeQueryText('a'.repeat(500))).toHaveLength(200);
  });
  it('returns empty for null/undefined', () => {
    expect(sanitizeQueryText(null)).toBe('');
    expect(sanitizeQueryText(undefined)).toBe('');
  });
});

describe('fillTemplate', () => {
  const tpl = 'Dear {institution}, re {callCode} / {projectTitle}. {institution}';
  it('fills every occurrence', () => {
    expect(fillTemplate(tpl, { institution: 'KTH', callCode: 'C-1', projectTitle: 'P' })).toBe(
      'Dear KTH, re C-1 / P. KTH',
    );
  });
  it('leaves the placeholder visible when a value is empty', () => {
    expect(fillTemplate(tpl, { institution: 'KTH', callCode: '  ', projectTitle: '' })).toBe(
      'Dear KTH, re {callCode} / {projectTitle}. KTH',
    );
  });
});

describe('buildMailto', () => {
  it('has an empty recipient and RFC 6068 encoding', () => {
    const url = buildMailto('Hi & bye', 'Line 1\nLine 2');
    expect(url).toBe('mailto:?subject=Hi%20%26%20bye&body=Line%201%0D%0ALine%202');
  });

  it('encodes Turkish letters as UTF-8 and every line break as CRLF (NG-512)', () => {
    const subject = 'Ortaklık daveti: Şebeke esnekliği — İzmir';
    const body = 'Sayın ğüşıöç ekibi,\n\nÇağrı: HORIZON-CL5\r\nSaygılarımla';
    const url = buildMailto(subject, body);
    expect(url).toBe(
      'mailto:?subject=Ortakl%C4%B1k%20daveti%3A%20%C5%9Eebeke%20esnekli%C4%9Fi%20%E2%80%94%20%C4%B0zmir' +
        '&body=Say%C4%B1n%20%C4%9F%C3%BC%C5%9F%C4%B1%C3%B6%C3%A7%20ekibi%2C%0D%0A%0D%0A%C3%87a%C4%9Fr%C4%B1%3A%20HORIZON-CL5%0D%0ASayg%C4%B1lar%C4%B1mla',
    );
    // Round trip: a mail client decoding the link gets the exact text back, with CRLF line ends.
    const parsed = new URL(url);
    expect(parsed.protocol).toBe('mailto:');
    expect(decodeURIComponent(url.split('subject=')[1]!.split('&')[0]!)).toBe(subject);
    expect(decodeURIComponent(url.split('&body=')[1]!)).toBe(body.replace(/\r?\n/g, '\r\n'));
    // No raw "+", "&" or newline survives in the parts (they would split or corrupt the fields).
    expect(url.split('&')).toHaveLength(2);
    expect(url).not.toMatch(/[\r\n+]/);
  });
});

describe('firstMessageDeliveryMode (NG-512, K-591294 = A)', () => {
  it('switch on → send; off, unread or unknown → mailto', () => {
    expect(firstMessageDeliveryMode({ enabled: true })).toBe('send');
    expect(firstMessageDeliveryMode({ enabled: false })).toBe('mailto');
    expect(firstMessageDeliveryMode(null)).toBe('mailto');
    expect(firstMessageDeliveryMode(undefined)).toBe('mailto');
  });
});
