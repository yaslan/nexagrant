import { test, expect } from '@playwright/test';

import { prisma } from '../../src/lib/db';
import { evidenceTenant } from './fixtures/evidence-tenant';
import { expectHydrated } from './fixtures/hydration';
import { shotsDir } from './fixtures/shots';

/**
 * NG-465 — kanıt ekranında konu bazlı başarı oranları kurum tipine göre filtrelenir.
 *
 * Kiracı UNIVERSITY → TopicStat HES. Varsayılan filtre HES olmalı, HES oranı görünmeli,
 * PRC oranı gizlenmeli. "Tümü" seçilince ikisi de görünmeli. Her oran bir TopicStat kaydına
 * (kayıt kimliği) bağlıdır (kural 7).
 *
 * Kendi kiracısı (fixtures/evidence-tenant.ts) ve kendi TopicStat satırları; afterAll siler.
 */

const RUN = Date.now().toString(36);
const PREFIX = `NG465-E2E-${RUN}`;
const SHOTS = shotsDir('NG-465-topic-stat-org');
const tenant = evidenceTenant('topicstat');

const HES_ROW = {
  id: `ng465-hes-${RUN}`,
  topicPrefix: PREFIX,
  country: null,
  orgType: 'HES',
  proposals: 40,
  funded: 9,
  successRate: 22.5,
  source: 'e2e-ng465',
};
const PRC_ROW = {
  id: `ng465-prc-${RUN}`,
  topicPrefix: PREFIX,
  country: 'DE',
  orgType: 'PRC',
  proposals: 36,
  funded: 4,
  successRate: 11.1,
  source: 'e2e-ng465',
};

test.beforeAll(async () => {
  await tenant.setup();
  await prisma.tenant.update({ where: { id: tenant.tenantId }, data: { orgType: 'UNIVERSITY' } });
  await prisma.topicStat.deleteMany({ where: { id: { in: [HES_ROW.id, PRC_ROW.id] } } });
  await prisma.topicStat.createMany({ data: [HES_ROW, PRC_ROW] });
});

test.afterAll(async () => {
  await prisma.topicStat.deleteMany({ where: { id: { in: [HES_ROW.id, PRC_ROW.id] } } });
  await tenant.teardown();
  await prisma.$disconnect();
});

test('kurum tipi varsayılan filtre olur; Tümü seçilince tüm gruplar görünür', async ({ page }) => {
  await tenant.signIn(page);
  const heading = page.getByRole('heading', { name: 'Konuya göre başarı oranları' });
  await expect(heading).toBeVisible();
  await expectHydrated(page.getByLabel('Kurum tipi'));

  const filter = page.locator('#topic-stat-org-filter');
  // Kiracı UNIVERSITY → HES, varsayılan olarak seçili.
  await expect(filter).toHaveValue('HES');
  await expect(page.getByText('Kurumunuzun tipi')).toBeVisible();
  await expect(page.getByText(`Kayıt: ${HES_ROW.id}`)).toBeVisible();
  await expect(page.getByText(/22,5%/)).toBeVisible();
  // PRC kaydı varsayılan filtrede gösterilmez.
  await expect(page.getByText(`Kayıt: ${PRC_ROW.id}`)).toHaveCount(0);

  await page.screenshot({ path: `${SHOTS}/tr-hes-default.png`, fullPage: true });

  await filter.selectOption('ALL');
  await expect(page.getByText(`Kayıt: ${PRC_ROW.id}`)).toBeVisible();
  await expect(page.getByText(`Kayıt: ${HES_ROW.id}`)).toBeVisible();
  await expect(page.getByText(/11,1%/)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/tr-all.png`, fullPage: true });
});
