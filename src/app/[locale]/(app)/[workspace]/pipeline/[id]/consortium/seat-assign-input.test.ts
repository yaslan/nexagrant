import { describe, expect, it } from 'vitest';
import { assignSeatInput } from './seat-assign-input';

describe('assignSeatInput (NG-18 partner candidates)', () => {
  it('accepts a CORDIS organisation id and trims it', () => {
    expect(assignSeatInput.safeParse({ organizationId: 'PIC-1' }).data).toEqual({ organizationId: 'PIC-1' });
    expect(assignSeatInput.safeParse({ organizationId: '  PIC-1 ' }).data).toEqual({ organizationId: 'PIC-1' });
  });

  it('refuses null, undefined, empty and blank ids (a partner candidate has none)', () => {
    for (const organizationId of [null, undefined, '', '   ']) {
      expect(assignSeatInput.safeParse({ organizationId }).success).toBe(false);
    }
  });
});
