import React from 'react';
import FonHazirlikPage from '../fon-hazirlik/page';

// Segment config must be literal here; it is not inherited from the re-exported page.
export const dynamic = 'force-dynamic';

export { generateMetadata } from '../fon-hazirlik/page';

export default async function FundingReadinessPage(props: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <FonHazirlikPage {...props} />;
}
