// Files the case notes that import/fixAccountAttendance.js added (old account entries that showed as attendance) under
// "Old System Internal", which the monthly PO reports leave out. Run once, after migration 101 (a server start).
//
//   node import/markOldInternalNotes.js [--commit]     dry run unless --commit
//
// The fix added its notes in one insert, so they are the last unbroken run of note IDs among the "[Old system account
// entry]" Admin notes with no author; the run's size must match the count the fix logged, or nothing is changed.
const { pool } = require('../db');
const { ensureNotImported, logImport, runImport } = require('./csv');
const { OLD_SYSTEM_NOTE_CATEGORY } = require('../lib/oldLedger');

const COMMIT = process.argv.includes('--commit');
const ACTION = 'Old System Internal Notes';

runImport(pool, COMMIT, async (db) => {
    await ensureNotImported(db, ACTION);
    const fix = (await db.query(`SELECT Details FROM SystemLogs WHERE Action = 'Account Attendance Fix' LIMIT 1`)).rows[0];
    const logged = Number(fix?.details.match(/added (\d+) (?:Admin )?notes/)?.[1]);
    if (!logged) throw new Error('No "Account Attendance Fix" with a note count in SystemLogs: nothing to mark.');

    const run = (await db.query(
        `WITH notes AS (
             SELECT NoteId, NoteId - ROW_NUMBER() OVER (ORDER BY NoteId) AS RunKey FROM Notes
             WHERE Category = 'Admin' AND "User" IS NULL AND Comments LIKE '[Old system account entry]%')
         SELECT MIN(NoteId) AS lo, MAX(NoteId) AS hi, COUNT(*)::int AS n FROM notes
         GROUP BY RunKey ORDER BY MAX(NoteId) DESC LIMIT 1`)).rows[0];
    if (!run || run.n !== logged) {
        throw new Error(`The last run of old account notes has ${run?.n ?? 0}, but the fix added ${logged}: not changing anything.`);
    }
    const updated = await db.query(
        `UPDATE Notes SET Category = $1 WHERE NoteId BETWEEN $2 AND $3 AND Category = 'Admin' AND "User" IS NULL
           AND Comments LIKE '[Old system account entry]%'`, [OLD_SYSTEM_NOTE_CATEGORY, run.lo, run.hi]);
    const summary = `Filed ${updated.rowCount} old account entry notes (note IDs ${run.lo}-${run.hi}, added by the Account `
        + `Attendance Fix) under "${OLD_SYSTEM_NOTE_CATEGORY}", left off PO reports.`;
    await logImport(db, ACTION, summary);
    console.log(summary);
})
    .catch(err => { console.error('Failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
