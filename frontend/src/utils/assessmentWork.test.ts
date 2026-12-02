import { describe, expect, it } from 'vitest';
import { amountDueToBegin, daysOpenText, editsAssessmentNote, groupCompletedAssessments, pageOf, paperworkLabel, worksOnAssessment } from './assessmentWork';

describe('assessment work', () => {
  it('needs the fee plus any past due balance, less any credit, to begin', () => {
    expect(amountDueToBegin(0, 150)).toBe(150);
    expect(amountDueToBegin('40.00', 150)).toBe(190);
    expect(amountDueToBegin(-30, 150)).toBe(120);
    expect(amountDueToBegin(-500, 150)).toBe(0);
    expect(amountDueToBegin(null, Number.NaN)).toBe(0);
  });

  it('lets counselors work on their own assessments and admins on all', () => {
    const row = { provider: 'Pat Lee' };
    expect(worksOnAssessment({ role: 'Counselor', displayname: ' pat lee ' }, row)).toBe(true);
    expect(worksOnAssessment({ role: 'Counselor', displayname: 'Sam Ray' }, row)).toBe(false);
    expect(worksOnAssessment({ role: 'Office Admin' }, row)).toBe(true);
    expect(worksOnAssessment({ role: 'Business Administrator' }, row)).toBe(true);
    expect(worksOnAssessment({ role: 'Polygrapher', displayname: 'Pat Lee' }, row)).toBe(false);
  });

  it('labels the paperwork box and how long it has been open', () => {
    expect(paperworkLabel('BIP Reinstate')).toBe('BIP Reinstatement Contract signed');
    expect(paperworkLabel('BIP Intake')).toBe('Intake paperwork completed');
    expect(daysOpenText(0)).toBe('Begun today');
    expect(daysOpenText(1)).toBe('Open 1 day');
    expect(daysOpenText(12)).toBe('Open 12 days');
  });
});

describe('completed assessments list', () => {
  const row = (id: number, last: string, provider: string | null, date: string, type = 'BIP Intake') =>
    ({ attendanceid: id, clientid: id, firstname: 'Pat', lastname: last, sessiontypename: type, sessiondate: date, provider, closedon: `${date}T15:00:00Z` });
  const rows = [
    row(1, 'Lee', 'Kelly McCoy', '2026-11-02'), row(2, 'Ames', 'Belinda Harris', '2026-11-20', 'BIP Reinstate'),
    row(3, 'Cole', 'Kelly McCoy', '2026-11-22'), row(4, 'Diaz', null, '2026-10-01'), row(5, 'Ames', 'Belinda Harris', '2026-11-05'),
  ];

  it('groups by counselor A-Z (no counselor last), newest first', () => {
    const groups = groupCompletedAssessments(rows);
    expect(groups.map(g => g.counselor)).toEqual(['Belinda Harris', 'Kelly McCoy', 'No counselor']);
    expect(groups[1].rows.map(r => r.attendanceid)).toEqual([3, 1]);
    expect(groups[0].rows.map(r => r.attendanceid)).toEqual([2, 5]);
  });

  it('pages 20 at a time and keeps the page in range', () => {
    const list = Array.from({ length: 45 }, (_, i) => i);
    expect(pageOf(list, 0)).toMatchObject({ page: 0, pages: 3 });
    expect(pageOf(list, 2).rows).toEqual([40, 41, 42, 43, 44]);
    expect(pageOf(list, 9).page).toBe(2);
    expect(pageOf([], 0)).toEqual({ rows: [], page: 0, pages: 1 });
  });

  it('lets a note be changed by its author or an administrator', () => {
    expect(editsAssessmentNote({ role: 'Counselor', employeeemail: 'k@x.com' }, 'K@x.com')).toBe(true);
    expect(editsAssessmentNote({ role: 'Counselor', employeeemail: 'k@x.com' }, 'b@x.com')).toBe(false);
    expect(editsAssessmentNote({ role: 'Office Admin', employeeemail: 'a@x.com' }, 'b@x.com')).toBe(true);
  });
});
