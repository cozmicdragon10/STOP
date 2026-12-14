// Moves old-system account entries that the first attendance import kept as check-ins out of attendance. Those were
// "ACCOUNT: ..." entries that had a fee (a workbook, a correction) and entries in the old "Account" groups. The import
// scripts now leave them out (lib/oldLedger.js isAccountEntry); this fixes a database imported before that. Run once.
//
//   node import/fixAccountAttendance.js [--commit]     dry run unless --commit
//
// For each such imported attendance row (no CreatedBy):
//   - its imported ledger rows are replaced by the rows the ledger import makes for an account entry (a Charge and/or a
//     Payment, not linked to a check-in), with the same date and the same balance after: balances don't change
//   - the case note the attendance import makes for an account entry is added
//   - the attendance row is deleted
// Then, for the clients touched: BIP weeks lose the weeks those rows counted, and a Last Date Attended that came from one
// of them goes back to the latest check-in left (as deleting a check-in does, lib/undoAttendance.js).
// A row whose ledger rows were changed in the app (not all Imported) is left alone and listed.
const { pool } = require('../db');
const { insertRows, ensureNotImported, logImport, runImport } = require('./csv');
const { accountRows, isAccountEntry, accountNoteText, OLD_SYSTEM_NOTE_CATEGORY } = require('../lib/oldLedger');
const { BIP_WEEKS } = require('../lib/sql');

const COMMIT = process.argv.includes('--commit');
const ACTION = 'Account Attendance Fix';
const LAST_DATE_ATTENDED_TYPES = ['Group', 'Individual', 'Assessment'];

// The attendance import added " Old group: <name>." (when the group didn't map) and " Poly $x." after the old comment
const splitComment = (stored) => {
    let comment = stored || '', poly = 0, oldGroupName = null;
    const polyMatch = comment.match(/(?:^| )Poly \$(-?[\d.]+)\.$/);
    if (polyMatch) { poly = Number(polyMatch[1]); comment = comment.slice(0, polyMatch.index); }
    const groupMatch = comment.match(/(?:^| )Old group: ([^.]*)\.$/);
    if (groupMatch) { oldGroupName = groupMatch[1]; comment = comment.slice(0, groupMatch.index); }
    return { comment: comment.trim() || null, poly, oldGroupName };
};

runImport(pool, COMMIT, async (db) => {
    await ensureNotImported(db, ACTION);
    const candidates = (await db.query(
        `SELECT a.AttendanceId, a.Client, a."Group" AS groupid, a.Comments, a.GroupFee, a.AccountPaid, a.AccountTotal,
                to_char(a.Date, 'YYYY-MM-DD') AS Day,
                to_char(COALESCE(a.CreatedOn, a.Date), 'YYYY-MM-DD HH24:MI:SS') AS At,
                (SELECT to_char(MIN(f.Date), 'YYYY-MM-DD HH24:MI:SS') FROM FinancialTransactions f WHERE f.AttendanceId = a.AttendanceId) AS LedgerAt,
                (SELECT COUNT(*) FROM FinancialTransactions f WHERE f.AttendanceId = a.AttendanceId AND f.Imported IS NOT TRUE)::int AS ChangedRows
         FROM Attendance a
         WHERE a.CreatedBy IS NULL AND (a.Comments ~* '^account' OR a.Comments ~* 'Old group: account')
         ORDER BY a.AttendanceId`)).rows;

    const moving = [], skipped = [], ledgerRows = [], notes = [];
    for (const a of candidates) {
        const { comment, poly, oldGroupName } = splitComment(a.comments);
        // A row with a group here mapped from a real old group, so only its comment can make it an account entry
        if (!isAccountEntry({ comment, oldGroup: -1, oldGroupName: a.groupid ? null : oldGroupName })) continue;
        if (a.changedrows) { skipped.push({ attendanceId: a.attendanceid, client: a.client, day: a.day, comments: a.comments }); continue; }
        const fee = Number(a.groupfee) || 0, paid = Number(a.accountpaid) || 0;
        const at = a.ledgerat || a.at;
        for (const r of accountRows({ fee, paid, finalOwed: Number(a.accounttotal) || 0, comment })) {
            ledgerRows.push({ at, row: [a.client, at, r.type, r.amount, r.feeType, r.finalBalance, r.comments, null, true] });
        }
        const note = accountNoteText({ fee, paid, poly, comment });
        if (note) notes.push([a.client, a.at, note, OLD_SYSTEM_NOTE_CATEGORY]);
        moving.push(a);
    }
    if (!moving.length) { console.log('Nothing to fix.'); return; }

    const ids = moving.map(a => a.attendanceid);
    const clients = [...new Set(moving.map(a => a.client))];
    // BIP weeks before, to take off only the weeks the deleted rows counted (a hand-set Phase keeps its difference)
    const weeksBefore = new Map((await db.query(
        `SELECT c.ClientId, ${BIP_WEEKS('c.ClientId')}::int AS weeks FROM Clients c WHERE c.ProgramType = 'BIP' AND c.ClientId = ANY($1)`,
        [clients])).rows.map(r => [r.clientid, r.weeks]));

    const removedLedger = await db.query('DELETE FROM FinancialTransactions WHERE AttendanceId = ANY($1) AND Imported', [ids]);
    ledgerRows.sort((x, y) => x.at.localeCompare(y.at));
    await insertRows(db, 'FinancialTransactions',
        ['Client', 'Date', 'Type', 'Amount', 'FeeType', 'FinalBalance', 'Comments', 'AttendanceId', 'Imported'],
        ledgerRows.map(r => r.row));
    await insertRows(db, 'Notes', ['Client', 'Date', 'Comments', 'Category'], notes);
    await db.query('DELETE FROM Attendance WHERE AttendanceId = ANY($1)', [ids]);

    let bipChanged = 0;
    for (const r of (await db.query(
        `SELECT c.ClientId, ${BIP_WEEKS('c.ClientId')}::int AS weeks FROM Clients c WHERE c.ProgramType = 'BIP' AND c.ClientId = ANY($1)`,
        [clients])).rows) {
        const lost = (weeksBefore.get(r.clientid) || 0) - r.weeks;
        if (lost <= 0) continue;
        const u = await db.query(
            `UPDATE Clients SET Phase = GREATEST(TRIM(Phase)::int - $1, 0)::text WHERE ClientId = $2 AND TRIM(Phase) ~ '^\\d+$'`,
            [lost, r.clientid]);
        bipChanged += u.rowCount;
    }

    const lastDate = await db.query(
        `UPDATE Clients c SET LastDateAttended = (SELECT MAX(Date) FROM Attendance w WHERE w.Client = c.ClientId AND w.Type = ANY($3::text[]))
         WHERE c.ClientId = ANY($1)
           AND c.LastDateAttended = ANY($2::date[])
           AND NOT EXISTS (SELECT 1 FROM Attendance w WHERE w.Client = c.ClientId AND w.Type = ANY($3::text[]) AND w.Date >= c.LastDateAttended)`,
        [clients, [...new Set(moving.map(a => a.day))], LAST_DATE_ATTENDED_TYPES]);

    const summary = `Moved ${moving.length} old account entries for ${clients.length} clients out of attendance: replaced their `
        + `${removedLedger.rowCount} ledger rows with ${ledgerRows.length} account-entry rows (balances unchanged), added `
        + `${notes.length} notes; BIP weeks lowered for ${bipChanged} clients, Last Date Attended moved back for `
        + `${lastDate.rowCount}.${skipped.length ? ` Left ${skipped.length} whose ledger rows were changed in the app.` : ''}`;
    await logImport(db, ACTION, summary);
    console.log(summary);
    if (skipped.length) console.table(skipped);
    console.table((await db.query(
        `SELECT Type, FeeType, COUNT(*)::int AS n, SUM(Amount)::numeric(14,2) AS amount
         FROM FinancialTransactions WHERE Imported AND AttendanceId IS NULL GROUP BY 1, 2 ORDER BY 1, 2`)).rows);
})
    .catch(err => { console.error('Fix failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
