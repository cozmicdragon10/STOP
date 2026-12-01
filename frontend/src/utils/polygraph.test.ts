import { afterEach, describe, expect, it, vi } from 'vitest';
import { POLY_VOUCHER_MAX, polygraphHistoryText, polygraphNotice, rosterPolygraphNotice, polySchedulingNeeds, polyVoucherReturnRule, polyResultTone, slotStart, cancelReservationHint, cancelReservationLabel } from './polygraph';
import { polyReportFileProblem } from './polyReports';

afterEach(() => {
  vi.useRealTimers();
});

describe('polySchedulingNeeds', () => {
  it('is met with full vouchers and nothing owed (a credit balance is fine)', () => {
    expect(polySchedulingNeeds({ polyfeevoucher: POLY_VOUCHER_MAX, accountbalance: '-25.00' }).met).toBe(true);
  });

  it('asks for the rest of the poly fee while vouchers are short', () => {
    const needs = polySchedulingNeeds({ polyfeevoucher: 2, polyfeepaid: '100', polyfee: '250', accountbalance: '0' });
    expect(needs).toMatchObject({ short: true, polyDue: 150, balanceDue: 0, met: false });
  });

  it('asks for the account balance even with full vouchers', () => {
    const needs = polySchedulingNeeds({ polyfeevoucher: POLY_VOUCHER_MAX, polyfeepaid: '0', polyfee: '250', accountbalance: '40' });
    expect(needs).toMatchObject({ short: false, polyDue: 0, balanceDue: 40, met: false });
  });

  it('needs only 2 vouchers for quarterly clients and 1 for semi-annual clients', () => {
    expect(polySchedulingNeeds({ phase: 'Phase 3 - Quarterly', polyfeevoucher: 2, accountbalance: '0' })).toMatchObject({ fullSet: 2, met: true });
    expect(polySchedulingNeeds({ phase: 'Phase 3 - Quarterly', polyfeevoucher: 1, accountbalance: '0' })).toMatchObject({ fullSet: 2, short: true });
    expect(polySchedulingNeeds({ phase: 'Phase 4 - Semi Anual', polyfeevoucher: 1, accountbalance: '0' })).toMatchObject({ fullSet: 1, met: true });
    expect(polySchedulingNeeds({ phase: 'Phase 2 - Monthly', polyfeevoucher: 2, accountbalance: '0' })).toMatchObject({ fullSet: POLY_VOUCHER_MAX, short: true });
  });
});

describe('slotStart', () => {
  it('reads 12-hour and 24-hour slot times as local time', () => {
    expect(slotStart({ date: '2026-03-10', time: '2:30 PM' })).toEqual(new Date(2026, 2, 10, 14, 30));
    expect(slotStart({ date: '2026-03-10T00:00:00.000Z', time: '14:30:00' })).toEqual(new Date(2026, 2, 10, 14, 30));
    expect(slotStart({ date: '2026-03-10', time: '12:15 AM' })).toEqual(new Date(2026, 2, 10, 0, 15));
  });

  it('returns null when the slot cannot be read', () => {
    expect(slotStart({ date: '2026-03-10', time: 'noon' })).toBeNull();
    expect(slotStart(null)).toBeNull();
  });
});

describe('polyVoucherReturnRule', () => {
  const slot = { date: '2026-03-10', time: '14:00' };

  it('is fixed by the reason for examiner, weather, and no-show cancellations', () => {
    expect(polyVoucherReturnRule('Weather', slot)).toBe(true);
    expect(polyVoucherReturnRule('Examiner rescheduled', slot)).toBe(true);
    expect(polyVoucherReturnRule('Client late / did not show', slot)).toBe(false);
    expect(polyVoucherReturnRule('Other', slot)).toBeNull();
  });

  it('returns vouchers for client cancellations only with 48 hours notice', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 7, 10, 0));
    expect(polyVoucherReturnRule('Client requested cancellation', slot)).toBe(true);
    vi.setSystemTime(new Date(2026, 2, 9, 10, 0));
    expect(polyVoucherReturnRule('Client requested cancellation', slot)).toBe(false);
    expect(polyVoucherReturnRule('Client requested cancellation', { date: '', time: '' })).toBeNull();
  });
});

describe('polygraphNotice', () => {
  const today = new Date(2026, 6, 15);

  it('does not apply to BIP, Fed Drug Test or Chaperon clients or clients with No Poly Required', () => {
    expect(polygraphNotice({ programtype: 'BIP' }, [], today)).toBeNull();
    expect(polygraphNotice({ programtype: 'Fed Drug Test', lastdateattended: '2026-07-05' }, [], today)).toBeNull();
    expect(polygraphNotice({ programtype: 'Chaperon', lastdateattended: '2026-07-05' }, [], today)).toBeNull();
    expect(polygraphNotice({ programtype: 'State SO', nopolyrequired: true }, [], today)).toBeNull();
  });

  it('flags a polygraph six or more months old', () => {
    const client = { programtype: 'State SO' };
    expect(polygraphNotice(client, [{ date: '2026-01-15' }], today)).toBe('Client is overdue for their next Polygraph');
    expect(polygraphNotice(client, [{ date: '2026-01-16' }], today)).toBeNull();
  });

  it('says the first polygraph is still to come once the client has attended', () => {
    expect(polygraphNotice({ programtype: 'State SO', lastdateattended: '2026-07-05' }, [], today))
      .toBe("Client hasn't taken their first polygraph yet");
    expect(polygraphNotice({ programtype: 'State SO' }, [], today)).toBeNull();
  });
});

describe('polygraphHistoryText', () => {
  it('says when no polygraph has been taken', () => {
    expect(polygraphHistoryText([])).toBe('No polygraph taken yet.');
  });

  it('uses the polygraph date and time over the recorded date', () => {
    const text = polygraphHistoryText([{ date: '2026-01-01', polygraphdatetime: new Date(2026, 6, 10, 9).toISOString() }], new Date(2026, 6, 15));
    expect(text.startsWith('5 days since last polygraph')).toBe(true);
    expect(text.endsWith(').')).toBe(true);
  });
});

describe('cancel reservation label', () => {
  const now = new Date(2026, 10, 12, 12, 0);
  it('offers to reopen a slot whose appointment is still ahead', () => {
    expect(cancelReservationLabel({ date: '2026-11-13', time: '09:00:00' }, now)).toBe('Cancel Reservation & Reopen');
    expect(cancelReservationHint({ date: '2026-11-13', time: '09:00:00' }, now)).toBeUndefined();
  });
  it('only cancels, and says the slot closes, once the appointment time has passed', () => {
    expect(cancelReservationLabel({ date: '2026-11-05', time: '9:00 AM' }, now)).toBe('Cancel Reservation');
    expect(cancelReservationHint({ date: '2026-11-12', time: '11:30:00' }, now)).toMatch(/closes the slot/);
  });
});

describe('polyResultTone', () => {
  it('reads NDI and NSR as passed', () => {
    expect(polyResultTone('No Deception Indicated')).toBe('pass');
    expect(polyResultTone('No Significant Response')).toBe('pass');
  });

  it('reads DI as failed', () => {
    expect(polyResultTone('Deception Indicated')).toBe('fail');
    expect(polyResultTone(' deception indicated ')).toBe('fail');
  });

  it('reads everything else as neither', () => {
    for (const r of ['Inconclusive', 'No Opinion', 'Unable to Perform Test', 'Other - See Test', '', null, undefined]) {
      expect(polyResultTone(r)).toBe('unclear');
    }
  });
});

describe('rosterPolygraphNotice', () => {
  const today = new Date(2026, 6, 15);

  it('flags a roster row whose last polygraph is six or more months old', () => {
    expect(rosterPolygraphNotice({ programtype: 'State SO', lastpoly: '2026-01-15T06:00:00.000Z' }, today))
      .toBe('Client is overdue for their next Polygraph');
    expect(rosterPolygraphNotice({ programtype: 'State SO', lastpoly: '2026-01-16T06:00:00.000Z' }, today)).toBeNull();
  });

  it('flags a client who has attended but not taken a first polygraph, using the roster\'s last attended date', () => {
    expect(rosterPolygraphNotice({ programtype: 'State SO', lastpoly: null, lastattended: '2026-07-05' }, today))
      .toBe("Client hasn't taken their first polygraph yet");
    expect(rosterPolygraphNotice({ programtype: 'State SO', lastpoly: null, lastattended: null }, today)).toBeNull();
  });

  it('skips programs without polygraphs and No Poly Required', () => {
    expect(rosterPolygraphNotice({ programtype: 'BIP', lastpoly: '2025-01-01', lastattended: '2026-07-05' }, today)).toBeNull();
    expect(rosterPolygraphNotice({ programtype: 'State SO', nopolyrequired: true, lastpoly: '2025-01-01' }, today)).toBeNull();
  });
});

describe('polyReportFileProblem', () => {
  it('takes PDFs and pictures up to 25 MB', () => {
    expect(polyReportFileProblem({ type: 'application/pdf', size: 1000 })).toBe('');
    expect(polyReportFileProblem({ type: 'image/JPEG', size: 25 * 1024 * 1024 })).toBe('');
  });
  it('refuses other types, empty files, and files over 25 MB', () => {
    expect(polyReportFileProblem({ type: 'application/msword', size: 1000 })).toMatch(/PDF or a picture/);
    expect(polyReportFileProblem({ type: 'text/html', size: 1000 })).toMatch(/PDF or a picture/);
    expect(polyReportFileProblem({ type: 'application/pdf', size: 0 })).toMatch(/empty/);
    expect(polyReportFileProblem({ type: 'application/pdf', size: 25 * 1024 * 1024 + 1 })).toMatch(/25 MB/);
  });
});
