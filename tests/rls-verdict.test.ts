import { describe, expect, it } from 'vitest';
import { rlsVerdict } from '../scripts/rls-verdict';

/** NG-528: the last line of rls:verify claims only what was measured, and is green only when both directions were. */
describe('rlsVerdict', () => {
  const base = { models: 77, role: 'fabrika_app' };

  it('is green and names both measurements when the read and the write probe ran', () => {
    const { text: line, green } = rlsVerdict({ ...base, readTables: 5, writeMeasured: true });
    expect(green).toBe(true);
    expect(line).toContain('✅');
    expect(line).toContain('okuma 5 dolu tabloda');
    expect(line).toContain('yazma AiUsageLog üzerinde');
  });

  it('is not green and does not claim reads were refused when no table holds a tenant row', () => {
    const { text: line, green } = rlsVerdict({ ...base, readTables: 0, writeMeasured: true });
    expect(green).toBe(false);
    expect(line).not.toContain('✅');
    expect(line).toContain('okuma ÖLÇÜLMEDİ');
    expect(line).toContain('yazma AiUsageLog üzerinde');
  });

  it('is not green and does not claim writes were refused when AiUsageLog is missing', () => {
    const { text: line, green } = rlsVerdict({ ...base, readTables: 5, writeMeasured: false });
    expect(green).toBe(false);
    expect(line).not.toContain('✅');
    expect(line).toContain('yazma ÖLÇÜLMEDİ');
    expect(line).toContain('okuma 5 dolu tabloda');
  });
});
