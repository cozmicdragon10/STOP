// Moves the clients who were in an old polygraph group but came over as Federal SO (old phase 14, not 35 Federal
// Polygraphs) into Poly Only / Polygraphs and the matching Polys group, active or not (user's call: North 2026-12-01,
// East 2026-12-01). Run after importClients.js and polyGroups.js.
//
//   node import/polysFedSO.js north|east [folder]            dry run: makes the changes in a transaction, reports, rolls back
//   node import/polysFedSO.js north|east [folder] --commit   same, then commits
//
// north: old "Tulsa Polys - North" (old GroupId 136) -> Polys North. east: old "Polygraphs" (old GroupId 118) -> Polys East.
// folder defaults to D:\DataImports and must hold ClientData.csv. Only Federal SO clients with no group are moved; any
// that were given a group in the app since are left alone and listed. Leaving an SO program drops an individual group,
// as Edit Info does (routes/clients.js).
const { pool } = require('../db');
const { readCsv, num, ensureNotImported, logImport, runImport } = require('./csv');

const TARGETS = {
    north: { oldGroup: 136, oldName: 'Tulsa Polys - North', groupName: 'Polys North', action: 'Polys North Federal SO' },
    east: { oldGroup: 118, oldName: 'Polygraphs', groupName: 'Polys East', action: 'Polys East Federal SO' },
};
const args = process.argv.slice(2);
const COMMIT = args.includes('--commit');
const [which, folderArg] = args.filter(a => !a.startsWith('--'));
const target = TARGETS[String(which || '').toLowerCase()];
if (!target) {
    console.error('Usage: node import/polysFedSO.js north|east [folder] [--commit]');
    process.exit(1);
}
const FOLDER = folderArg || 'D:\\DataImports';
const IMPORTED_BY = 'Data Import';
const FROM_PROGRAM = 'Federal SO';
const TO_PROGRAM = 'Poly Only';
const TO_PHASE = 'Polygraphs';
const DETAILS = `In the old system's "${target.oldName}" group.`;

runImport(pool, COMMIT, async (db) => {
    await ensureNotImported(db, target.action);
    const group = (await db.query('SELECT GroupId FROM Groups WHERE GroupName = $1', [target.groupName])).rows[0];
    if (!group) throw new Error(`No "${target.groupName}" group; run polyGroups.js first.`);

    const oldIds = readCsv(FOLDER, 'ClientData.csv').rows.filter(r => num(r.GroupId) === target.oldGroup).map(r => num(r.ClientId));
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
        await log(c.clientid, 'Group', null, target.groupName);
        if (c.individualgroupid) await log(c.clientid, 'Individual Group', c.individualgroup, null);
        moved.push({ id: c.clientid, name: c.name, status: c.programstatus, droppedIndividual: c.individualgroup || '' });
    }

    const summary = `Moved ${moved.length} Federal SO clients from old "${target.oldName}" to Poly Only / Polygraphs in ${target.groupName} ` +
        `(${moved.filter(m => m.status === 'Active').length} active).`;
    await logImport(db, target.action, summary);
    console.log(summary);
    console.table(moved);
    if (skipped.length) { console.log('Left alone (already in a group):'); console.table(skipped); }
})
    .catch(err => { console.error('Failed:', err.message); process.exitCode = 1; })
    .finally(() => pool.end());
