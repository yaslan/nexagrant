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
  mailtoDraftBody,
  mailtoFits,
  q7FooterText,
  q7FooterValues,
  sanitizeQueryText,
  type Q7FooterLabels,
} from './outreach';

/** A realistic filled Q7 block (NG-525): Turkish letters, a long purpose, an https privacy link. */
const Q7_SAMPLE = {
  senderOrganization: 'Örnek Danışmanlık Ltd. Şti.',
  senderPerson: 'Ayşe Yılmaz, Proje Koordinatörü',
  dataSource: 'Kurumların kamuya açık web sitelerindeki iletişim bilgileri',
  purpose: 'Ortaklık ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ornek.example/gizlilik',
};
/** The same Q7 block in ASCII: each Turkish letter costs 6 characters once encoded in a mailto link. */
const Q7_SAMPLE_ASCII = {
  senderOrganization: 'Ornek Danismanlik Ltd.',
  senderPerson: 'Ayse Yilmaz, Proje Koordinatoru',
  dataSource: 'Kurumlarin kamuya acik web sitelerindeki iletisim bilgileri',
  purpose: 'Ortaklik ve proje konsorsiyumu daveti',
  privacyPolicyUrl: 'https://ornek.example/gizlilik',
};
const Q7_LABELS_TR = trMessages.FirstContact.fields as Q7FooterLabels;
const REFUSE_TR = trMessages.OutreachDelivery.refuseLine;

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

/** The mailto each template draft produces (NG-525): template text + Q7 footer + refusal line. */
function mailtoLengths(
  catalog: { PartnerOutreach: { templates: Record<string, { subject: string; body: string }> } },
  values: typeof UPPER_BOUND_ASCII,
  q7: typeof Q7_SAMPLE,
): number[] {
  return Object.values(catalog.PartnerOutreach.templates).map((tpl) =>
    buildMailto(
      fillTemplate(tpl.subject, values),
      mailtoDraftBody(fillTemplate(tpl.body, values), q7FooterValues(q7), Q7_LABELS_TR, REFUSE_TR),
    ).length,
  );
}

describe('mailto length limit (NG-524 Ö-2)', () => {
  it('the limit is 2000 characters, and a link of exactly that length still fits', () => {
    expect(MAILTO_MAX_LENGTH).toBe(2000);
    const base = buildMailto('S', '').length;
    expect(mailtoFits('S', 'a'.repeat(MAILTO_MAX_LENGTH - base))).toBe(true);
    expect(mailtoFits('S', 'a'.repeat(MAILTO_MAX_LENGTH - base + 1))).toBe(false);
  });

  // NG-525: the Q7 footer and the refusal line add about 540-580 characters per draft (measured, ASCII Q7).
  // Realistic inputs (institution 60, call code 30, title 100) with that footer fit for every template.
  it('realistic drafts with the ASCII Q7 footer and the refusal line fit the limit (EN and TR)', () => {
    const realistic = { institution: 'X'.repeat(60), callCode: 'C'.repeat(30), projectTitle: 'T'.repeat(100) };
    for (const catalog of [trMessages, enMessages]) {
      for (const length of mailtoLengths(catalog, realistic, Q7_SAMPLE_ASCII)) {
        expect(length).toBeLessThanOrEqual(MAILTO_MAX_LENGTH);
      }
    }
  });

  // NG-524 fix1 (Ö-2, lider kararı = c): no claim that every template fits without Q7. Measured sizes differ
  // per template and language; the fit decision must follow the measured length exactly.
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

  // NG-525 decision: at the NG-524 upper bound the Q7 footer pushes the TR invite to 2135 characters, so
  // the link is not built and the copy hint is shown (no silent truncation). Measured: TR invite 2135,
  // TR info 1757, TR follow-up 1878, EN invite 1894 (fits).
  it('upper-bound drafts with the Q7 footer: over the limit → no link (the copy hint); the limit still holds', () => {
    const trInvite = trMessages.PartnerOutreach.templates.invite;
    const draft = mailtoDraftBody(
      fillTemplate(trInvite.body, UPPER_BOUND_ASCII),
      q7FooterValues(Q7_SAMPLE_ASCII),
      Q7_LABELS_TR,
      REFUSE_TR,
    );
    const subject = fillTemplate(trInvite.subject, UPPER_BOUND_ASCII);
    expect(buildMailto(subject, draft).length).toBeGreaterThan(MAILTO_MAX_LENGTH);
    expect(mailtoFits(subject, draft)).toBe(false);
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

describe('mailto draft with the Q7 footer (NG-525, K-1 = B)', () => {
  const labels = Q7_LABELS_TR;
  const body = 'Sayın İzmir Üniversitesi ekibi,\n\nÇağrı: HORIZON-CL5';

  it('the Q7 footer is the text the app send writes: "Label: value" per line, values trimmed', () => {
    const values = q7FooterValues({ ...Q7_SAMPLE, purpose: '  Ortaklık daveti  ' });
    expect(values.purpose).toBe('Ortaklık daveti');
    expect(q7FooterText(values, labels).split('\n')).toEqual([
      `${labels.senderOrganization}: Örnek Danışmanlık Ltd. Şti.`,
      `${labels.senderPerson}: Ayşe Yılmaz, Proje Koordinatörü`,
      `${labels.dataSource}: Kurumların kamuya açık web sitelerindeki iletişim bilgileri`,
      `${labels.purpose}: Ortaklık daveti`,
      `${labels.privacyPolicyUrl}: https://ornek.example/gizlilik`,
    ]);
  });

  it('the draft carries the template, the Q7 block with the privacy link, and the refusal line last', () => {
    const draft = mailtoDraftBody(body, q7FooterValues(Q7_SAMPLE), labels, REFUSE_TR);
    expect(draft.startsWith(body)).toBe(true);
    expect(draft).toContain(`${labels.privacyPolicyUrl}: https://ornek.example/gizlilik`);
    expect(draft.endsWith(REFUSE_TR)).toBe(true);
  });

  it('round trip: the mailto href decodes back to the exact draft (Turkish letters, CRLF)', () => {
    const draft = mailtoDraftBody(body, q7FooterValues(Q7_SAMPLE), labels, REFUSE_TR);
    const href = buildMailto('Ortaklık daveti — Şebeke esnekliği', draft);
    const encodedBody = href.split('&body=')[1]!;
    expect(decodeURIComponent(encodedBody)).toBe(draft.replace(/\r?\n/g, '\r\n'));
    expect(href).toContain(encodeURIComponent('https://ornek.example/gizlilik'));
  });

  it('a multi-line value (purpose) is folded to one line, so the footer keeps one "Label: value" per line', () => {
    const values = q7FooterValues({ ...Q7_SAMPLE, purpose: 'Birinci satır\r\nİkinci satır\n\n  Üçüncü' });
    expect(values.purpose).toBe('Birinci satır İkinci satır Üçüncü');
    const lines = q7FooterText(values, labels).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[3]).toBe(`${labels.purpose}: Birinci satır İkinci satır Üçüncü`);
    const draft = mailtoDraftBody(body, values, labels, REFUSE_TR);
    expect(draft).toContain(`\n${labels.purpose}: Birinci satır İkinci satır Üçüncü\n`);
    const href = buildMailto('Ortaklık daveti', draft);
    expect(decodeURIComponent(href.split('&body=')[1]!)).toBe(draft.replace(/\r?\n/g, '\r\n'));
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
