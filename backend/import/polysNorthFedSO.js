// Moves the clients who were in the old "Tulsa Polys - North" group (old GroupId 136) but came over as Federal SO
// (old phase 14, not 35 Federal Polygraphs) into Poly Only / Polygraphs and the Polys North group, active or not
// (user's call, 2026-12-01). Run after importClients.js and polyGroups.js.
//
//   node import/polysNorthFedSO.js [folder]            dry run: makes the changes in a transaction, reports, rolls back
//   node import/polysNorthFedSO.js [folder] --commit   same, then commits
//
// folder defaults to D:\DataImports and must hold ClientData.csv. Only Federal SO clients with no group are moved; any
// that were given a group in the app since are left alone and listed. Leaving an SO program drops an individual group,
// as Edit Info does (routes/clients.js).
const { pool } = require('../db');
const { readCsv, num, ensureNotImported, logImport, runImport } = require('./csv');

const args = process.argv.slice(2);
const COMMIT = args.includes('--commit');
const FOLDER = args.find(a => !a.startsWith('--')) || 'D:\\DataImports';
const ACTION = 'Polys North Federal SO';
const IMPORTED_BY = 'Data Import';
const OLD_GROUP = 136;
const GROUP_NAME = 'Polys North';
const FROM_PROGRAM = 'Federal SO';
const TO_PROGRAM = 'Poly Only';
const TO_PHASE = 'Polygraphs';
const DETAILS = 'In the old system\'s "Tulsa Polys - North" group.';

runImport(pool, COMMIT, async (db) => {
    await ensureNotImported(db, ACTION);
    const group = (await db.query('SELECT GroupId FROM Groups WHERE GroupName = $1', [GROUP_NAME])).rows[0];
    if (!group) throw new Error(`No "${GROUP_NAME}" group; run polyGroups.js first.`);

    const oldIds = readCsv(FOLDER, 'ClientData.csv').rows.filter(r => num(r.GroupId) === OLD_GROUP).map(r => num(r.ClientId));
    const clients = (await db.query(
        `SELECT c.ClientId, c.LastName || ', ' || c.FirstName AS name, c.ProgramStatus, c.Phase, c.GroupId, c.IndividualGroupId,
                ig.GroupName AS individualgroup
         FROM Clients c LEFT JOIN Groups ig ON ig.GroupId = c.IndividualGroupId
         WHERE c.ClientId = ANY($1) AND c.ProgramType = $2 ORDER BY c.ClientId`, [oldIds, FROM_PROGRAM])).rows;

    const log = (id, type, oldValue, newValue) => db.query(
        `INSERT INTO ClientChangeLog (ClientId, ChangedBy, ChangeType, OldValue, NewValue, Details) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, IMPORTED_BY, type, oldValue, newValue, DETAILS]);
    const moved = [], skipped = [];
    for (const c of clients) {
        if (c.groupid) { skipped.push({ id: c.clientid, name: c.name, status: c.programstatus, groupId: c.groupid }); continue; }
        await db.query(
            'UPDATE Clients SET ProgramType = $1, Phase = $2, GroupId = $3, IndividualGroupId = NULL WHERE ClientId = $4',
            [TO_PROGRAM, TO_PHASE, group.groupid, c.clientid]);
        await log(c.clientid, 'Program Type', FROM_PROGRAM, TO_PROGRAM);
        if (c.phase !== TO_PHASE) await log(c.clientid, 'Phase', c.phase, TO_PHASE);
        await log(c.clientid, 'Group', null, GROUP_NAME);
        if (c.individualgroupid) await log(c.clientid, 'Individual Group', c.individualgroup, null);
        moved.push({ id: c.clientid, name: c.name, status: c.programstatus, droppedIndividual: c.individualgroup || '' });
    }

    const summary = `Moved ${moved.length} Federal SO clients from old "Tulsa Polys - North" to Poly Only / Polygraphs in ${GROUP_NAME} ` +
        `(${moved.filter(m => m.status === 'Active').length} active).`;
    await logImport(db, ACTION, summary);
    console.log(summary);
    console.table(moved);
    if (skipped.length) { console.log('Left alone (already in a group):'); console.table(skipped); }
})
    .catch(err => { console.error('Failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
