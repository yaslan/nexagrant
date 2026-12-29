import { moduleGate } from '@/lib/modules/guard';
import { CallFitScreen } from '@/modules/m0/ui/call-fit-screen';

// M0 (Call Fit). While the manifest says `statusBadge: 'soon'` the gate answers with the "Yakında"
// page, exactly as before NG-630. The screen below renders only when the module is open for this
// tenant (`moduleGate` returns null then); no flag or env variable opens it (NG-630 kilit).
export default async function CallFitPage({
  params,
}: {
  params: Promise<{ locale: string; workspace: string }>;
}) {
  const { locale, workspace } = await params;
  const locked = await moduleGate('M0', locale);
  if (locked) return locked;
  return <CallFitScreen locale={locale} workspace={workspace} />;
}
