const express = require('express');
const { todayLocal } = require('../lib/dates');
const { logAction, pool } = require('../db');
const { OPEN_GROUP_ADMIN_ROLES, activeRoleFor, openGroupViewer } = require('../lib/access');
const { recordAttendance } = require('../lib/attendance');
const { recountBipWeek } = require('../lib/bipWeeks');
const { dateText, dollars, logClientChange } = require('../lib/changeLog');
const { moneyText } = require('../lib/moneyFields');
const { ACTIVE_DEBT_LIMIT, BIP_CHECKIN_BLOCK, INDIVIDUAL_SESSION_TYPES, NEEDS_OUR_INTAKE, YMD } = require('../lib/sql');
const { staleFields, staleMessage } = require('../lib/editConflicts');
const {
    ASSESSMENT_WORK_ROLES, FUNDING_ROLE, PAPERWORK_KINDS, beginPaymentProblem, changeDetailsProblem, completeProblem, editsAssessmentNote,
    fundingProblem, noteProblem, paperworkLabel, reopenProblem, worksOnAssessment,
} = require('../lib/assessmentWork');

const router = express.Router();

router.get('/api/session-types', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM SessionTypes ORDER BY Category, Active DESC, Name');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const SESSION_TYPE_KINDS = ['Standard', 'BIP Intake', 'BIP Reinstate'];
// The client program types an "SO clients only" price list entry is for
const SO_CLIENT_TYPES = ['State SO', 'Federal SO', 'Voluntary SO'];
const validPrice = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0;

// Checks a price list entry from the body; returns an error message or null
const sessionTypeProblem = ({ category, name, fee, kind = 'Standard', bipOnly, soOnly, lateFee }) => {
    if (!INDIVIDUAL_SESSION_TYPES.includes(category)) return 'Choose Assessment or Individual.';
    if (!String(name || '').trim()) return 'Enter a name.';
    if (!validPrice(fee)) return 'Enter a price of $0.00 or more.';
    if (!SESSION_TYPE_KINDS.includes(kind)) return `Choose a kind: ${SESSION_TYPE_KINDS.join(', ')}.`;
    if (kind !== 'Standard' && category !== 'Assessment') return 'Only assessments can be a BIP intake or BIP reinstate.';
    if (kind === 'BIP Reinstate' && !validPrice(lateFee)) return 'Enter the price for a reinstate done 6 months to a year after the intake.';
    if (soOnly === true && (bipOnly === true || kind !== 'Standard')) return 'An entry can be BIP clients only or SO clients only, not both.';
    return null;
};

// The stored settings for a price list entry; BIP intakes and reinstates are always BIP only
const sessionTypeValues = ({ name, fee, kind = 'Standard', bipOnly, soOnly, lateFee }) => [
    String(name).trim().slice(0, 100), Number(fee).toFixed(2), kind, kind !== 'Standard' || bipOnly === true,
    kind === 'BIP Reinstate' ? Number(lateFee).toFixed(2) : null, soOnly === true,
];
const describeSessionType = (t) => `${t.name} $${Number(t.fee).toFixed(2)}${t.latefee !== null && t.latefee !== undefined ? ` / $${Number(t.latefee).toFixed(2)} after 6 months` : ''}`
    + `${t.kind !== 'Standard' ? ` [${t.kind}]` : ''}${t.biponly ? ' (BIP only)' : ''}${t.soonly ? ' (SO only)' : ''}${t.active === false ? ' (inactive)' : ''}`;

// The client's most recent completed BIP intake (BIP Intake or DV Assessment, here or at another provider) on or before
// the date, and where the date falls: 'early' (under 6 months after it), 'late' (6 months to under a year), or 'expired'
// (a year or more). Null when there is none.
const lastBipIntake = async (db, clientId, onDate) => {
    const r = await db.query(
        `SELECT to_char(x.Done, 'YYYY-MM-DD') AS IntakeDate, x.Name AS IntakeName,
                CASE WHEN $2::date < x.Done + INTERVAL '6 months' THEN 'early'
                     WHEN $2::date < x.Done + INTERVAL '1 year' THEN 'late' ELSE 'expired' END AS Window
         FROM (
             SELECT a.Date AS Done, st.Name FROM Attendance a JOIN SessionTypes st ON st.SessionTypeId = a.SessionTypeId
             WHERE a.Client = $1 AND st.Kind = 'BIP Intake' AND a.AssessmentStatus IS DISTINCT FROM 'In Progress'
             UNION ALL
             SELECT o.AssessmentDate, o.AssessmentType || ' (' || o.ProviderName || ')' FROM OutsideBipAssessments o WHERE o.ClientId = $1
         ) x
         WHERE x.Done <= $2::date
         ORDER BY x.Done DESC LIMIT 1`,
        [clientId, onDate]
    );
    return r.rows[0] || null;
};

// The client's Progress tab: for BIP clients, why they can't be checked into group yet (block: 'intake', 'our-intake',
// 'reinstate', or null) and their last discharge; every completed assessment (done here, or a BIP intake recorded from
// another provider), newest first; and the assessments still open on the Assessments tab: scheduled (not begun yet) and
// In Progress (begun and paid, not completed yet).
router.get('/api/clients/:id/progress', async (req, res) => {
    try {
        const { id } = req.params;
        const statusRes = await pool.query(
            `SELECT c.ProgramType, ${BIP_CHECKIN_BLOCK} AS Block,
                    (SELECT to_char(MAX(d.DischargedOn), 'YYYY-MM-DD') FROM ClientDischarges d WHERE d.ClientId = c.ClientId) AS LastDischarge
             FROM Clients c WHERE c.ClientId = $1`,
            [id]
        );
        if (!statusRes.rows[0]) return res.status(404).json({ error: 'Client not found.' });
        const done = await pool.query(
            `SELECT 'here' AS Source, a.AttendanceId AS Id, COALESCE(st.Name, 'Assessment') AS Name, COALESCE(st.Kind, 'Standard') AS Kind,
                    to_char(a.Date, 'YYYY-MM-DD') AS Date, a.Provider, a.Comments AS Notes, a.CreatedBy AS RecordedBy,
                    a.GroupFee AS Fee, a.AccountPaid AS Paid, a.PaymentMethod
             FROM Attendance a LEFT JOIN SessionTypes st ON st.SessionTypeId = a.SessionTypeId
             WHERE a.Client = $1 AND a.Type = 'Assessment' AND a.AssessmentStatus IS DISTINCT FROM 'In Progress'
             UNION ALL
             SELECT 'outside', o.OutsideAssessmentId, o.AssessmentType, 'BIP Intake', to_char(o.AssessmentDate, 'YYYY-MM-DD'),
                    o.ProviderName, o.Notes, o.RecordedBy, NULL, NULL, NULL
             FROM OutsideBipAssessments o WHERE o.ClientId = $1
             ORDER BY Date DESC, Id DESC`,
            [id]
        );
        const open = await pool.query(
            `SELECT o.OpenSessionId, 'Scheduled' AS Status, COALESCE(st.Name, 'Assessment (type not chosen yet)') AS Name, to_char(o.SessionDate, 'YYYY-MM-DD') AS Date, o.Provider, o.Fee, o.CreatedBy
             FROM OpenIndividualSessions o LEFT JOIN SessionTypes st ON st.SessionTypeId = o.SessionTypeId
             WHERE o.ClientId = $1 AND o.Category = 'Assessment'
             UNION ALL
             SELECT a.AttendanceId, 'In Progress', COALESCE(st.Name, 'Assessment') || COALESCE(' (' || a.FundedBy || ')', ''), to_char(a.Date, 'YYYY-MM-DD'), a.Provider,
                    COALESCE(a.FundedPrice, a.GroupFee), a.CreatedBy
             FROM Attendance a LEFT JOIN SessionTypes st ON st.SessionTypeId = a.SessionTypeId
             WHERE a.Client = $1 AND a.Type = 'Assessment' AND a.AssessmentStatus = 'In Progress'
             ORDER BY Date DESC`,
            [id]
        );
        const s = statusRes.rows[0];
        res.json({ isBip: s.programtype === 'BIP', block: s.block, lastDischarge: s.lastdischarge, completed: done.rows, open: open.rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Records a BIP Intake or DV Assessment done at another provider (Business Administrators and Office Admins)
router.post('/api/clients/:id/outside-bip-assessments', async (req, res) => {
    try {
        const { id } = req.params;
        const { assessmentType, assessmentDate, providerName, notes, user } = req.body;
        if (!OPEN_GROUP_ADMIN_ROLES.includes(await activeRoleFor(user))) {
            return res.status(403).json({ error: 'Only Business Administrators and Office Admins can record outside assessments.' });
        }
        if (!['BIP Intake', 'DV Assessment'].includes(assessmentType)) return res.status(400).json({ error: 'Choose BIP Intake or DV Assessment.' });
        if (!YMD.test(String(assessmentDate || ''))) return res.status(400).json({ error: 'Enter the date the assessment was completed.' });
        if (!String(providerName || '').trim()) return res.status(400).json({ error: 'Enter the provider that did the assessment.' });
        const clientRes = await pool.query('SELECT ProgramType FROM Clients WHERE ClientId = $1', [id]);
        if (!clientRes.rows[0]) return res.status(404).json({ error: 'Client not found.' });
        if (clientRes.rows[0].programtype !== 'BIP') return res.status(400).json({ error: 'Outside BIP assessments can only be recorded for BIP clients.' });
        const result = await pool.query(
            `INSERT INTO OutsideBipAssessments (ClientId, AssessmentType, AssessmentDate, ProviderName, Notes, RecordedBy)
             SELECT $1, $2, $3, $4, $5, $6 WHERE $3::date <= CURRENT_DATE RETURNING OutsideAssessmentId`,
            [id, assessmentType, assessmentDate, String(providerName).trim().slice(0, 255), String(notes || '').trim() || null, user]
        );
        if (!result.rows[0]) return res.status(400).json({ error: 'The assessment date cannot be in the future.' });
        const what = `${assessmentType} on ${assessmentDate} at ${String(providerName).trim()}`;
        await logClientChange(pool, { clientId: id, changedBy: user, changeType: 'Outside BIP Assessment', newValue: what, details: String(notes || '').trim() || null });
        // BIP weeks count from the last intake (lib/bipWeeks.js)
        await recountBipWeek(pool, { clientId: id, changedBy: user, why: `${what} recorded.` });
        await logAction(user, 'Outside BIP Assessment Recorded', `Client ID ${id}: ${what}`);
        res.status(201).json({ success: true, id: result.rows[0].outsideassessmentid });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Removes an outside assessment recorded by mistake (Business Administrators only)
router.delete('/api/outside-bip-assessments/:id', async (req, res) => {
    try {
        const { user } = req.body || {};
        if (await activeRoleFor(user) !== 'Business Administrator') {
            return res.status(403).json({ error: 'Only Business Administrators can remove outside assessments.' });
        }
        const result = await pool.query(
            `DELETE FROM OutsideBipAssessments WHERE OutsideAssessmentId = $1
             RETURNING ClientId, AssessmentType, to_char(AssessmentDate, 'YYYY-MM-DD') AS AssessmentDate, ProviderName`,
            [req.params.id]
        );
        const row = result.rows[0];
        if (!row) return res.status(404).json({ error: 'Outside assessment not found.' });
        const what = `${row.assessmenttype} on ${row.assessmentdate} at ${row.providername}`;
        await logClientChange(pool, { clientId: row.clientid, changedBy: user, changeType: 'Outside BIP Assessment', oldValue: what, newValue: 'Removed' });
        await recountBipWeek(pool, { clientId: row.clientid, changedBy: user, why: `${what} removed.` });
        await logAction(user, 'Outside BIP Assessment Removed', `Client ID ${row.clientid}: ${what}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/api/clients/:id/bip-intake', async (req, res) => {
    try {
        const date = YMD.test(String(req.query.date || '')) ? req.query.date : todayLocal();
        const intake = await lastBipIntake(pool, req.params.id, date);
        // needsOurIntake: no reinstate allowed (discharged after an outside intake); our own intake is needed
        const ourRes = await pool.query(`SELECT ${NEEDS_OUR_INTAKE('$1::int')} AS needs`, [req.params.id]);
        res.json(intake && { ...intake, needsOurIntake: ourRes.rows[0].needs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Business Administrators only. A duplicate name in the same category is refused by the unique key.
router.post('/api/session-types', async (req, res) => {
    try {
        const { category, user } = req.body;
        if (await activeRoleFor(user) !== 'Business Administrator') {
            return res.status(403).json({ error: 'Only Business Administrators can change the price list.' });
        }
        const problem = sessionTypeProblem(req.body);
        if (problem) return res.status(400).json({ error: problem });
        const result = await pool.query(
            'INSERT INTO SessionTypes (Category, Name, Fee, Kind, BipOnly, LateFee, SoOnly) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
            [category, ...sessionTypeValues(req.body)]
        );
        await logAction(user, 'Price List Added', `${category}: ${describeSessionType(result.rows[0])}`);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'That name is already on the price list.' : err.message });
    }
});

// Entries are deactivated rather than deleted, so closed sessions keep their name.
// expected: the entry as the form loaded it; a change made since then (say, a new price) refuses the save instead of
// being undone (lib/editConflicts.js)
const SESSION_TYPE_FIELDS = [['name', 'Name'], ['fee', 'Price', 'money'], ['kind', 'Kind'], ['biponly', 'BIP clients only', 'yesno'],
    ['latefee', 'Price after 6 months', 'money'], ['soonly', 'SO clients only', 'yesno'], ['active', 'Active', 'yesno']];
router.put('/api/session-types/:id', async (req, res) => {
    const db = await pool.connect();
    try {
        const { active, user, expected } = req.body;
        if (await activeRoleFor(user) !== 'Business Administrator') {
            return res.status(403).json({ error: 'Only Business Administrators can change the price list.' });
        }
        await db.query('BEGIN');
        const refuse = async (status, body) => {
            await db.query('ROLLBACK');
            return res.status(status).json(body);
        };
        const beforeRes = await db.query('SELECT * FROM SessionTypes WHERE SessionTypeId = $1 FOR UPDATE', [req.params.id]);
        const before = beforeRes.rows[0];
        if (!before) return refuse(404, { error: 'Price list entry not found.' });
        const stale = staleFields(expected, before, SESSION_TYPE_FIELDS);
        if (stale.length) return refuse(409, { error: staleMessage('this price list entry', stale, before), conflict: true });
        const problem = sessionTypeProblem({ ...req.body, category: before.category });
        if (problem) return refuse(400, { error: problem });
        const result = await db.query(
            'UPDATE SessionTypes SET Name = $1, Fee = $2, Kind = $3, BipOnly = $4, LateFee = $5, SoOnly = $6, Active = $7 WHERE SessionTypeId = $8 RETURNING *',
            [...sessionTypeValues(req.body), active !== false, req.params.id]
        );
        await db.query('COMMIT');
        const after = result.rows[0];
        await logAction(user, 'Price List Changed', `${before.category}: ${describeSessionType(before)} to ${describeSessionType(after)}`);
        res.json(after);
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'That name is already on the price list.' : err.message });
    } finally {
        db.release();
    }
});

// Who may see and change an open session: Business Administrators, Office Admins, the employee who opened it,
// and the counselor/therapist it is with (Provider holds the employee's display name)
const canSeeIndividualSession = (viewer, row) => {
    if (!viewer) return false;
    if (OPEN_GROUP_ADMIN_ROLES.includes(viewer.role)) return true;
    const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    return same(row.createdby, viewer.employeeemail) || (!!viewer.displayname && same(row.provider, viewer.displayname));
};

const OPEN_INDIVIDUAL_COLUMNS = `o.OpenSessionId, o.ClientId, c.FirstName, c.LastName, c.DOCNumber, c.DocType, c.ProgramType, o.Category, o.SessionTypeId,
    st.Name AS SessionTypeName, to_char(o.SessionDate, 'YYYY-MM-DD') AS SessionDate, o.Fee, o.Payment, o.PaymentMethod,
    o.Provider, o.Comments, o.PaymentComments, o.PaidOnOpen, o.CreatedBy, o.UpdatedOn`;
// An open assessment from the Assessment Calendar has no type until it's reviewed (migration 076)
const OPEN_INDIVIDUAL_FROM = `OpenIndividualSessions o JOIN Clients c ON c.ClientId = o.ClientId LEFT JOIN SessionTypes st ON st.SessionTypeId = o.SessionTypeId`;

router.get('/api/individual-sessions/open', async (req, res) => {
    try {
        const viewer = await openGroupViewer(req.query.user);
        const result = await pool.query(`SELECT ${OPEN_INDIVIDUAL_COLUMNS} FROM ${OPEN_INDIVIDUAL_FROM} ORDER BY o.SessionDate DESC, c.LastName, c.FirstName`);
        res.json(result.rows.filter(row => canSeeIndividualSession(viewer, row)));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Closed sessions, newest first. Business Administrators see all; others see the ones they opened, closed, or provided.
// ?category=Assessment: completed assessments only, the most recent 1000 (the Assessments tab pages through them);
// otherwise the most recent 100 of both kinds. ?q=: only those where every word appears in the client's name (either way
// round), ID #, type, counselor, billed to, or the begun or completed date (M/D/YYYY), from the whole history.
router.get('/api/individual-sessions/closed', async (req, res) => {
    try {
        const viewer = await openGroupViewer(req.query.user);
        if (!viewer) return res.json([]);
        const onlyCategory = INDIVIDUAL_SESSION_TYPES.includes(req.query.category) ? req.query.category : null;
        const words = String(req.query.q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)
            .map(w => `%${w.replace(/[\\%_]/g, m => `\\${m}`)}%`);
        const result = await pool.query(
            `SELECT a.AttendanceId, a.Client AS ClientId, c.FirstName, c.LastName, a.Type AS Category, st.Name AS SessionTypeName,
                    to_char(a.Date, 'YYYY-MM-DD') AS SessionDate, a.GroupFee AS Fee, a.AccountPaid AS Payment, a.PaymentMethod, a.PaidOnOpen,
                    a.Provider, a.Comments, COALESCE(a.OpenedBy, a.CreatedBy) AS OpenedBy,
                    -- An assessment closes when it is completed; other sessions when they were recorded
                    COALESCE(a.CompletedBy, a.CreatedBy) AS ClosedBy, COALESCE(a.CompletedOn, a.CreatedOn) AS ClosedOn,
                    a.CreatedBy AS BegunBy, a.CreatedOn AS BegunOn, a.FundedBy, a.FundedPrice,
                    (SELECT COUNT(*)::int FROM Notes n WHERE n.AttendanceId = a.AttendanceId) AS NoteCount,
                    -- What was typed as payment comments: the payment's ledger text without its standard opening sentence
                    (SELECT NULLIF(regexp_replace(f.Comments, '^Payment applied during .* session on \\d{4}-\\d{2}-\\d{2}\\.\\s*', ''), '')
                     FROM FinancialTransactions f WHERE f.AttendanceId = a.AttendanceId AND f.Type = 'Payment'
                     ORDER BY f.TransactionId LIMIT 1) AS PaymentComments
             FROM Attendance a
             JOIN Clients c ON c.ClientId = a.Client
             LEFT JOIN SessionTypes st ON st.SessionTypeId = a.SessionTypeId
             WHERE a.Type IN ('Assessment', 'Individual') AND a.AssessmentStatus IS DISTINCT FROM 'In Progress'
               AND ($4::text IS NULL OR a.Type = $4)
               AND ($1::boolean OR LOWER(COALESCE(a.OpenedBy, a.CreatedBy)) = LOWER($2) OR LOWER(a.CreatedBy) = LOWER($2)
                    OR ($3 <> '' AND LOWER(TRIM(a.Provider)) = LOWER(TRIM($3))))
               AND NOT EXISTS (SELECT 1 FROM unnest($5::text[]) w WHERE LOWER(CONCAT_WS(' ',
                    c.LastName || ', ' || c.FirstName, c.FirstName || ' ' || c.LastName, c.DOCNumber, st.Name, a.Provider, a.FundedBy,
                    to_char(a.Date, 'FMMM/FMDD/YYYY'), to_char(COALESCE(a.CompletedOn, a.CreatedOn), 'FMMM/FMDD/YYYY'))) NOT LIKE w)
             ORDER BY a.Date DESC, a.CreatedOn DESC NULLS LAST
             LIMIT ${onlyCategory ? 1000 : 100}`,
            [viewer.role === 'Business Administrator', viewer.employeeemail, viewer.displayname || '', onlyCategory, words]
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// A scheduled assessment keeps the price it was saved with (a Business Administrator may have changed it) while its type
// stays the same; only a Business Administrator sets a different one. Returns the fee to use.
const keptScheduledFee = (viewer, saved, s) => (
    viewer?.role !== 'Business Administrator' && saved.sessiontypeid !== null && Number(saved.sessiontypeid) === s.sessionTypeId
        ? Math.round(Number(saved.fee) * 100) / 100 : s.fee);

const INDIVIDUAL_MOVED = 'Individual sessions are now checked in on the Attendance tab: pick the counselor\'s individual group.';

// Checks a session from the body against the price list and the client; returns { error } or the cleaned-up session.
// Only a Business Administrator can set a fee other than the price list's.
const checkIndividualSession = async (db, body, viewer) => {
    const { client, category, sessionTypeId, date, fee, payment, paymentMethod, provider } = body;
    if (!INDIVIDUAL_SESSION_TYPES.includes(category)) return { error: 'Choose Assessment or Individual.' };
    if (!YMD.test(String(date || ''))) return { error: 'Enter the session date.' };
    if (!String(provider || '').trim()) return { error: 'Choose the counselor or therapist.' };
    let feeNum = Number(fee);
    const paymentNum = Number(payment || 0);
    if (!Number.isFinite(feeNum) || feeNum < 0) return { error: 'Enter a fee of $0.00 or more.' };
    if (!Number.isFinite(paymentNum) || paymentNum < 0) return { error: 'Enter a payment of $0.00 or more.' };
    if (paymentNum > 0 && !['Cash', 'Credit Card'].includes(paymentMethod)) return { error: 'Choose a payment method: Cash or Credit Card.' };
    // Assessments are paid in cash only
    if (paymentNum > 0 && category === 'Assessment' && paymentMethod !== 'Cash') return { error: 'Assessments can only be paid in cash.' };
    // Card payments are applied to the account when processed, so a session never records one
    if (paymentNum > 0 && paymentMethod === 'Credit Card') return { error: 'Press Process Payment to apply the card payment, or clear the amount.' };
    const typeRes = await db.query('SELECT Category, Name, Fee, Kind, BipOnly, SoOnly, LateFee FROM SessionTypes WHERE SessionTypeId = $1', [sessionTypeId]);
    const type = typeRes.rows[0];
    if (!type || type.category !== category) return { error: `Choose ${category === 'Assessment' ? 'an assessment' : 'an individual session'} type from the price list.` };
    const clientRes = await db.query('SELECT ProgramType, FirstName, LastName FROM Clients WHERE ClientId = $1', [client]);
    const c = clientRes.rows[0];
    if (!c) return { error: 'Client not found.' };
    const name = `${c.lastname}, ${c.firstname}`;
    if (category === 'Individual' && c.programtype === 'BIP') return { error: `${name} is a BIP client. BIP clients do not have individual sessions.` };
    if (type.biponly && c.programtype !== 'BIP') return { error: `${type.name} is only for BIP clients, and ${name} is not in BIP.` };
    if (type.soonly && !SO_CLIENT_TYPES.includes(c.programtype)) return { error: `${type.name} is only for SO clients, and ${name} is not in SO.` };
    // A reinstate is priced by the time since the client's last BIP intake, and can't be done a year or more after it
    let listFee = Number(type.fee);
    if (type.kind === 'BIP Reinstate') {
        const ourRes = await db.query(`SELECT ${NEEDS_OUR_INTAKE('$1::int')} AS needs`, [client]);
        if (ourRes.rows[0].needs) {
            return { error: `${name} was discharged after an intake done at another provider, so a ${type.name} can't be done. Complete our BIP Intake or DV Assessment instead.` };
        }
        const intake = await lastBipIntake(db, client, date);
        if (!intake) return { error: `${name} has no BIP Intake or DV Assessment on record, so a ${type.name} can't be done. Do a new BIP Intake or DV Assessment instead.` };
        if (intake.window === 'expired') {
            return { error: `It has been a year or more since ${name}'s last ${intake.intakename} (${intake.intakedate}), so a ${type.name} can't be done. Do a new BIP Intake or DV Assessment instead.` };
        }
        if (intake.window === 'late') listFee = Number(type.latefee ?? type.fee);
    }
    if (viewer?.role !== 'Business Administrator') feeNum = listFee;
    return {
        session: {
            client: Number(client), category, sessionTypeId: Number(sessionTypeId), typeName: type.name, kind: type.kind, date,
            fee: Math.round(feeNum * 100) / 100, payment: Math.round(paymentNum * 100) / 100,
            paymentMethod: paymentNum > 0 ? paymentMethod : null, provider: String(provider).trim().slice(0, 255),
            clientName: `${c.lastname}, ${c.firstname}`,
        },
    };
};

// Saves a session as open (new, or an update of openSessionId). The fee is not charged until it is closed.
// An individual session's cash payment is applied to the account now (added to PaidOnOpen), so it isn't kept as pending;
// an assessment's payment is taken when it is closed.
router.put('/api/individual-sessions/open', async (req, res) => {
    const { openSessionId, comments, paymentComments, user } = req.body;
    const db = await pool.connect();
    try {
        const viewer = await openGroupViewer(user);
        if (!viewer) return res.status(403).json({ error: 'Only active employees can save sessions.' });
        await db.query('BEGIN');
        const checked = await checkIndividualSession(db, req.body, viewer);
        const refuse = async (status, error) => { await db.query('ROLLBACK'); return res.status(status).json({ error }); };
        if (checked.error) return refuse(400, checked.error);
        const s = checked.session;
        // Individual sessions are now checked in through the counselor's individual group on the Attendance tab; ones
        // already open here can still be saved and closed
        if (!openSessionId && s.category === 'Individual') return refuse(400, INDIVIDUAL_MOVED);
        let id = openSessionId;
        if (id) {
            const existing = await db.query('SELECT CreatedBy, Provider, SessionTypeId, Fee FROM OpenIndividualSessions WHERE OpenSessionId = $1 FOR UPDATE', [id]);
            if (!existing.rows[0]) return refuse(404, 'This open session was already closed or discarded.');
            if (!canSeeIndividualSession(viewer, existing.rows[0])) return refuse(403, 'Only the employee who opened this session, its counselor or therapist, or an administrator can change it.');
            s.fee = keptScheduledFee(viewer, existing.rows[0], s);
        }
        const payNow = s.category === 'Individual' && s.payment > 0;
        let newBalance = null;
        if (payNow) {
            const balRes = await db.query('SELECT AccountBalance FROM Clients WHERE ClientId = $1 FOR UPDATE', [s.client]);
            newBalance = Math.round((Number(balRes.rows[0].accountbalance || 0) - s.payment) * 100) / 100;
            const note = String(paymentComments || '').trim();
            await db.query(
                `INSERT INTO FinancialTransactions (Client, Date, Type, Amount, FeeType, FinalBalance, Comments, PaymentMethod, EnteredBy)
                 VALUES ($1, NOW(), 'Payment', $2, 'Individual Fee', $3, $4, $5, $6)`,
                [s.client, s.payment, newBalance, `Payment applied when opening ${s.typeName} session on ${s.date}.${note ? ` ${note}` : ''}`, s.paymentMethod, viewer.employeeemail]
            );
            await db.query('UPDATE Clients SET AccountBalance = $1 WHERE ClientId = $2', [newBalance, s.client]);
            await logClientChange(db, {
                clientId: s.client, changedBy: viewer.employeeemail, changeType: 'Payment',
                oldValue: moneyText('accountbalance', balRes.rows[0].accountbalance), newValue: moneyText('accountbalance', newBalance),
                details: `${dollars(s.payment)} ${s.paymentMethod} payment when opening ${s.typeName} on ${dateText(s.date)}.${note ? ` ${note}` : ''}`,
            });
        }
        // A payment applied now is not stored as pending on the open session
        const pending = payNow ? 0 : s.payment;
        const pendingMethod = payNow ? null : s.paymentMethod;
        const paidNow = payNow ? s.payment : 0;
        if (id) {
            await db.query(
                `UPDATE OpenIndividualSessions SET ClientId = $1, Category = $2, SessionTypeId = $3, SessionDate = $4, Fee = $5, Payment = $6,
                     PaymentMethod = $7, Provider = $8, Comments = $9, PaymentComments = $10, PaidOnOpen = PaidOnOpen + $12, UpdatedOn = NOW() WHERE OpenSessionId = $11`,
                [s.client, s.category, s.sessionTypeId, s.date, s.fee, pending, pendingMethod, s.provider, comments || null, payNow ? null : (paymentComments || null), id, paidNow]
            );
        } else {
            const inserted = await db.query(
                `INSERT INTO OpenIndividualSessions (ClientId, Category, SessionTypeId, SessionDate, Fee, Payment, PaymentMethod, Provider, Comments, PaymentComments, CreatedBy, PaidOnOpen)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING OpenSessionId`,
                [s.client, s.category, s.sessionTypeId, s.date, s.fee, pending, pendingMethod, s.provider, comments || null, payNow ? null : (paymentComments || null), viewer.employeeemail, paidNow]
            );
            id = inserted.rows[0].opensessionid;
        }
        await db.query('COMMIT');
        await logAction(user, `${s.category} Saved`, `Saved open ${s.typeName} for ${s.clientName} (Client ID ${s.client}) on ${s.date}${payNow ? `; payment $${s.payment.toFixed(2)} ${s.paymentMethod} applied to the account` : ''}`);
        const result = await pool.query(`SELECT ${OPEN_INDIVIDUAL_COLUMNS} FROM ${OPEN_INDIVIDUAL_FROM} WHERE o.OpenSessionId = $1`, [id]);
        res.json({ ...result.rows[0], newBalance });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

router.delete('/api/individual-sessions/open/:id', async (req, res) => {
    try {
        const { user } = req.body || {};
        const existing = await pool.query('SELECT ClientId, Category, CreatedBy, Provider FROM OpenIndividualSessions WHERE OpenSessionId = $1', [req.params.id]);
        const row = existing.rows[0];
        if (!row) return res.status(404).json({ error: 'This open session was already closed or discarded.' });
        if (!canSeeIndividualSession(await openGroupViewer(user), row)) {
            return res.status(403).json({ error: 'Only the employee who opened this session, its counselor or therapist, or an administrator can discard it.' });
        }
        await pool.query('DELETE FROM OpenIndividualSessions WHERE OpenSessionId = $1', [req.params.id]);
        await logAction(user, `${row.category} Discarded`, `Discarded open ${row.category.toLowerCase()} ID ${req.params.id} for Client ID ${row.clientid}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const ASSESSMENT_BEGUN_INSTEAD = 'Assessments are begun once the payment is taken, then completed by the counselor. Use Begin Assessment.';

// A begun assessment takes the client off the waiting list for an assessment
const clearWaitingAssessor = async (db, clientId, changedBy, details) => {
    const waiting = (await db.query('SELECT Assessor FROM Clients WHERE ClientId = $1 AND Assessor IS NOT NULL', [clientId])).rows[0];
    if (!waiting) return;
    await db.query('UPDATE Clients SET Assessor = NULL WHERE ClientId = $1', [clientId]);
    await logClientChange(db, { clientId, changedBy, changeType: 'Assessor', oldValue: waiting.assessor, newValue: 'None', details });
};

// Closes an individual session opened before individual sessions moved to the Attendance tab: records the attendance,
// the fee, and any payment in one transaction, and clears the open session (openSessionId) it came from.
router.post('/api/individual-sessions/close', async (req, res) => {
    const { openSessionId, comments, paymentComments, user } = req.body;
    const db = await pool.connect();
    try {
        const viewer = await openGroupViewer(user);
        if (!viewer) return res.status(403).json({ error: 'Only active employees can close sessions.' });
        await db.query('BEGIN');
        let openedBy = viewer.employeeemail;
        let paidOnOpen = 0;
        if (openSessionId) {
            const openRes = await db.query('SELECT CreatedBy, Provider, PaidOnOpen FROM OpenIndividualSessions WHERE OpenSessionId = $1 FOR UPDATE', [openSessionId]);
            const open = openRes.rows[0];
            if (!open) {
                await db.query('ROLLBACK');
                return res.status(409).json({ error: 'This open session was already closed or discarded.' });
            }
            if (!canSeeIndividualSession(viewer, open)) {
                await db.query('ROLLBACK');
                return res.status(403).json({ error: 'Only the employee who opened this session, its counselor or therapist, or an administrator can close it.' });
            }
            openedBy = open.createdby || openedBy;
            paidOnOpen = Number(open.paidonopen || 0);
            await db.query('DELETE FROM OpenIndividualSessions WHERE OpenSessionId = $1', [openSessionId]);
        }
        const checked = await checkIndividualSession(db, req.body, viewer);
        if (checked.error) {
            await db.query('ROLLBACK');
            return res.status(400).json({ error: checked.error });
        }
        const s = checked.session;
        if (!openSessionId && s.category === 'Individual') {
            await db.query('ROLLBACK');
            return res.status(400).json({ error: INDIVIDUAL_MOVED });
        }
        // Assessments are begun (paid) and later completed instead (POST /api/assessments/begin and /complete)
        if (s.category === 'Assessment') {
            await db.query('ROLLBACK');
            return res.status(400).json({ error: ASSESSMENT_BEGUN_INSTEAD });
        }
        const note = String(comments || '').trim();
        const { attendanceId, newBalance } = await recordAttendance(db, {
            client: s.client, group: null, date: s.date, sessionNumber: 1, paid: true, groupFee: s.fee, accountPaid: s.payment,
            paymentMethod: s.paymentMethod, voucherUsed: false, type: s.category, createdBy: viewer.employeeemail, feeType: `${s.category} Fee`,
            paymentComments: String(paymentComments || '').trim(), comments: note || s.typeName,
        });
        await db.query('UPDATE Attendance SET SessionTypeId = $1, Provider = $2, OpenedBy = $3, PaidOnOpen = $5 WHERE AttendanceId = $4', [s.sessionTypeId, s.provider, openedBy, attendanceId, paidOnOpen]);
        await db.query('COMMIT');
        await logAction(user, `${s.category} Closed`, `${s.typeName} for ${s.clientName} (Client ID ${s.client}) on ${s.date} with ${s.provider}: fee $${s.fee.toFixed(2)}, paid $${s.payment.toFixed(2)}${s.paymentMethod ? ` ${s.paymentMethod}` : ''}${paidOnOpen > 0 ? ` (plus $${paidOnOpen.toFixed(2)} paid when opened)` : ''}`);
        res.status(201).json({ success: true, attendanceId, newBalance });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// ---- Assessments being worked on (lib/assessmentWork.js) ----

// Begins an assessment: from a scheduled one (openSessionId) or on the spot. The payment must cover the fee and any past
// due balance and be checked off as received (paymentConfirmed). The attendance is recorded today with the fee and the
// payment, marked In Progress; the scheduled open session is cleared and the client comes off the waiting list.
// Only a Business Administrator's fee is used; everyone else gets the price list's (checkIndividualSession).
// fundedBy ('DHS Voucher' or 'Invoice', Business Administrators only, with a required fundingNote): the fee is still
// charged to the client's account but doesn't have to be paid to begin (only a past due balance does); the price is kept
// in FundedPrice for billing and the note goes on the client's case notes.
router.post('/api/assessments/begin', async (req, res) => {
    const { openSessionId, comments, paymentComments, paymentConfirmed } = req.body;
    const fundedBy = req.body.fundedBy || null;
    const fundingNote = String(req.body.fundingNote || '').trim();
    const viewer = req.user;
    if (!ASSESSMENT_WORK_ROLES.includes(viewer?.role)) return res.status(403).json({ error: 'Only counselors and the office can begin assessments.' });
    const fundingError = fundingProblem({ fundedBy, fundingNote, role: viewer.role });
    if (fundingError) return res.status(fundedBy && viewer.role !== FUNDING_ROLE ? 403 : 400).json({ error: fundingError });
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const refuse = async (status, error) => { await db.query('ROLLBACK'); return res.status(status).json({ error }); };
        let open = null;
        if (openSessionId) {
            open = (await db.query('SELECT ClientId, Category, CreatedBy, Provider, SessionTypeId, Fee, AssessmentAppointmentId FROM OpenIndividualSessions WHERE OpenSessionId = $1 FOR UPDATE', [openSessionId])).rows[0];
            if (!open) return refuse(409, 'This assessment was already begun or removed. Refresh the list.');
            if (open.category !== 'Assessment') return refuse(400, 'That open session is not an assessment.');
            if (!canSeeIndividualSession(viewer, open)) return refuse(403, 'Only the employee who scheduled this assessment, its counselor, or an administrator can begin it.');
            if (Number(open.clientid) !== Number(req.body.client)) return refuse(400, 'This assessment is for a different client. Refresh the list.');
        }
        const checked = await checkIndividualSession(db, { ...req.body, category: 'Assessment', date: todayLocal(), paymentMethod: 'Cash' }, viewer);
        if (checked.error) return refuse(400, checked.error);
        const s = checked.session;
        if (open) s.fee = keptScheduledFee(viewer, open, s);
        if (!worksOnAssessment(viewer, s)) return refuse(403, 'A counselor can only begin assessments they are the counselor on.');
        const already = await db.query(
            `SELECT 1 FROM Attendance WHERE Client = $1 AND SessionTypeId = $2 AND AssessmentStatus = 'In Progress' LIMIT 1`,
            [s.client, s.sessionTypeId]
        );
        if (already.rows[0]) return refuse(409, `${s.clientName} already has a ${s.typeName} in progress. Add notes to it or complete it instead.`);
        const balRes = await db.query(`SELECT AccountBalance, ${ACTIVE_DEBT_LIMIT('$1::int')} AS MaxOwed FROM Clients WHERE ClientId = $1 FOR UPDATE`, [s.client]);
        const problem = beginPaymentProblem({
            balance: balRes.rows[0].accountbalance, fee: s.fee, payment: s.payment, paymentConfirmed, fundedBy, maxOwed: balRes.rows[0].maxowed,
            clientName: s.clientName, typeName: s.typeName,
        });
        if (problem) return refuse(400, problem);
        const note = String(comments || '').trim();
        const { attendanceId, newBalance } = await recordAttendance(db, {
            client: s.client, group: null, date: s.date, sessionNumber: 1, paid: true, groupFee: s.fee, accountPaid: s.payment,
            paymentMethod: s.paymentMethod, voucherUsed: false, type: 'Assessment', createdBy: viewer.employeeemail, feeType: 'Assessment Fee',
            paymentComments: String(paymentComments || '').trim(),
            comments: fundedBy ? `${s.typeName} begun on a ${fundedBy} ($${s.fee.toFixed(2)} charged to the client's account).` : `${s.typeName} begun. Payment received.`,
            sessionTypeId: s.sessionTypeId, provider: s.provider,
        });
        await db.query(
            `UPDATE Attendance SET AssessmentStatus = 'In Progress', OpenedBy = $2, FundedBy = $3, FundedPrice = $4 WHERE AttendanceId = $1`,
            [attendanceId, open?.createdby || viewer.employeeemail, fundedBy, fundedBy ? s.fee : null]
        );
        if (fundedBy) {
            const fundingText = `${s.typeName} begun without payment: billed to a ${fundedBy} ($${s.fee.toFixed(2)}, charged to the client's account). ${fundingNote}`;
            await db.query(
                `INSERT INTO Notes (Client, Date, "User", Comments, Category, ApprovalStatus, AttendanceId) VALUES ($1, NOW(), $2, $3, 'Assessment', NULL, $4)`,
                [s.client, viewer.employeeemail, fundingText, attendanceId]
            );
            await logClientChange(db, { clientId: s.client, changedBy: viewer.employeeemail, changeType: 'Assessment Funding', newValue: fundedBy, details: fundingText });
        }
        if (note) {
            await db.query(
                `INSERT INTO Notes (Client, Date, "User", Comments, Category, ApprovalStatus, AttendanceId) VALUES ($1, NOW(), $2, $3, 'Assessment', NULL, $4)`,
                [s.client, viewer.employeeemail, note, attendanceId]
            );
        }
        // The calendar time it was scheduled at now shows as begun (then completed)
        if (open?.assessmentappointmentid) {
            await db.query('UPDATE AssessmentAppointments SET AttendanceId = $1 WHERE AppointmentId = $2', [attendanceId, open.assessmentappointmentid]);
        }
        if (openSessionId) await db.query('DELETE FROM OpenIndividualSessions WHERE OpenSessionId = $1', [openSessionId]);
        await clearWaitingAssessor(db, s.client, viewer.employeeemail, `${s.typeName} begun on ${dateText(s.date)} with ${s.provider}.`);
        await db.query('COMMIT');
        await logAction(viewer.employeeemail, 'Assessment Begun', `${s.typeName} for ${s.clientName} (Client ID ${s.client}) on ${s.date} with ${s.provider}: ${fundedBy ? `billed to ${fundedBy}, fee $${s.fee.toFixed(2)} charged to account` : `fee $${s.fee.toFixed(2)}`}, paid $${s.payment.toFixed(2)}${s.paymentMethod ? ` ${s.paymentMethod}` : ''}`);
        res.status(201).json({ success: true, attendanceId, newBalance });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(err.status || 500).json({ error: err.message });
    } finally {
        db.release();
    }
});

const IN_PROGRESS_COLUMNS = `a.AttendanceId, a.Client AS ClientId, c.FirstName, c.LastName, c.DOCNumber, c.DocType, c.ProgramType,
    a.SessionTypeId, COALESCE(st.Name, 'Assessment') AS SessionTypeName, COALESCE(st.Kind, 'Standard') AS Kind,
    to_char(a.Date, 'YYYY-MM-DD') AS BeganOn, (CURRENT_DATE - a.Date) AS DaysOpen, a.Provider, a.GroupFee AS Fee, a.AccountPaid AS Paid,
    a.PaymentMethod, COALESCE(a.OpenedBy, a.CreatedBy) AS OpenedBy, a.CreatedBy AS BegunBy, a.AssessmentStatus, a.FundedBy, a.FundedPrice,
    a.CompletedOn, a.CompletedBy, n.NoteCount, n.LastNoteOn`;
const IN_PROGRESS_FROM = `Attendance a JOIN Clients c ON c.ClientId = a.Client LEFT JOIN SessionTypes st ON st.SessionTypeId = a.SessionTypeId
    LEFT JOIN LATERAL (SELECT COUNT(*)::int AS NoteCount, MAX(x.Date) AS LastNoteOn FROM Notes x
                       WHERE x.AttendanceId = a.AttendanceId AND x.ApprovalStatus IS DISTINCT FROM 'Denied') n ON TRUE`;

// Assessments begun and not completed yet, oldest first: every one for admins, a counselor's own for counselors
router.get('/api/assessments/in-progress', async (req, res) => {
    try {
        if (!ASSESSMENT_WORK_ROLES.includes(req.user?.role)) return res.json([]);
        const result = await pool.query(
            `SELECT ${IN_PROGRESS_COLUMNS} FROM ${IN_PROGRESS_FROM}
             WHERE a.Type = 'Assessment' AND a.AssessmentStatus = 'In Progress'
             ORDER BY a.Date, c.LastName, c.FirstName`
        );
        res.json(result.rows.filter(row => worksOnAssessment(req.user, row)));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// The assessment (In Progress or Completed) if the employee works on it: { row } or { status, error }
// lock: hold the attendance row for the caller's transaction, so two people completing it at once can't both go through
const assessmentFor = async (db, attendanceId, viewer, lock = false) => {
    if (!/^\d+$/.test(String(attendanceId))) return { status: 404, error: 'Assessment not found.' };
    if (lock) await db.query('SELECT 1 FROM Attendance WHERE AttendanceId = $1 FOR UPDATE', [attendanceId]);
    const r = await db.query(
        `SELECT ${IN_PROGRESS_COLUMNS} FROM ${IN_PROGRESS_FROM} WHERE a.AttendanceId = $1 AND a.Type = 'Assessment'`,
        [attendanceId]
    );
    const row = r.rows[0];
    if (!row) return { status: 404, error: 'Assessment not found.' };
    if (!worksOnAssessment(viewer, row)) return { status: 403, error: 'Only the assessment\'s counselor or an administrator can work on it.' };
    return { row };
};

// An assessment with its notes, newest first
router.get('/api/assessments/:id', async (req, res) => {
    try {
        const found = await assessmentFor(pool, req.params.id, req.user);
        if (found.error) return res.status(found.status).json({ error: found.error });
        const notes = await pool.query(
            `SELECT NoteId, Date, "User", Comments, EditedBy, EditedOn FROM Notes
             WHERE AttendanceId = $1 AND ApprovalStatus IS DISTINCT FROM 'Denied' ORDER BY Date DESC, NoteId DESC`,
            [req.params.id]
        );
        res.json({ ...found.row, notes: notes.rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Adds a note to an assessment, in progress or completed. It is also a case note on the client's account (category Assessment).
router.post('/api/assessments/:id/notes', async (req, res) => {
    try {
        const found = await assessmentFor(pool, req.params.id, req.user);
        if (found.error) return res.status(found.status).json({ error: found.error });
        const problem = noteProblem(req.body.comments);
        if (problem) return res.status(400).json({ error: problem });
        const text = String(req.body.comments).trim();
        const inserted = await pool.query(
            `INSERT INTO Notes (Client, Date, "User", Comments, Category, ApprovalStatus, AttendanceId) VALUES ($1, NOW(), $2, $3, 'Assessment', NULL, $4)
             RETURNING NoteId, Date, "User", Comments, EditedBy, EditedOn`,
            [found.row.clientid, req.user.employeeemail, text, req.params.id]
        );
        await logAction(req.user.employeeemail, 'Assessment Note Added', `${found.row.sessiontypename} for Client ID ${found.row.clientid} (attendance ${req.params.id})`);
        res.status(201).json(inserted.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Completes an assessment in progress. A BIP intake or reinstate needs its paperwork box checked (paperworkCompleted);
// completing one is what clears a BIP client for group (lib/sql.js). An optional last note is added with it.
router.post('/api/assessments/:id/complete', async (req, res) => {
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const refuse = async (status, error) => { await db.query('ROLLBACK'); return res.status(status).json({ error }); };
        const found = await assessmentFor(db, req.params.id, req.user, true);
        if (found.error) return refuse(found.status, found.error);
        const a = found.row;
        if (a.assessmentstatus !== 'In Progress') return refuse(409, 'This assessment was already completed.');
        const problem = completeProblem({ kind: a.kind, paperworkCompleted: req.body.paperworkCompleted });
        if (problem) return refuse(400, problem);
        const note = String(req.body.comments || '').trim();
        if (note) {
            const noteError = noteProblem(note);
            if (noteError) return refuse(400, noteError);
        }
        const paperwork = PAPERWORK_KINDS.includes(a.kind) ? ` ${paperworkLabel(a.kind)}.` : '';
        await db.query(
            `INSERT INTO Notes (Client, Date, "User", Comments, Category, ApprovalStatus, AttendanceId) VALUES ($1, NOW(), $2, $3, 'Assessment', NULL, $4)`,
            [a.clientid, req.user.employeeemail, `${a.sessiontypename} completed.${paperwork}${note ? ` ${note}` : ''}`, req.params.id]
        );
        await db.query(
            `UPDATE Attendance SET AssessmentStatus = 'Completed', CompletedOn = NOW(), CompletedBy = $2,
                 Comments = COALESCE(NULLIF(TRIM(Comments), ''), $3) || $4 WHERE AttendanceId = $1`,
            [req.params.id, req.user.employeeemail, a.sessiontypename, ` Completed.${paperwork}`]
        );
        await logClientChange(db, {
            clientId: a.clientid, changedBy: req.user.employeeemail, changeType: 'Assessment Completed',
            newValue: a.sessiontypename, details: `Begun ${dateText(a.beganon)} with ${a.provider}.${paperwork}${note ? ` ${note}` : ''}`,
        });
        // A BIP client's weeks count from their last intake (lib/bipWeeks.js), so a new one starts the count again
        if (a.kind === 'BIP Intake') {
            await recountBipWeek(db, { clientId: a.clientid, changedBy: req.user.employeeemail, why: `${a.sessiontypename} begun ${dateText(a.beganon)} completed.` });
        }
        await db.query('COMMIT');
        await logAction(req.user.employeeemail, 'Assessment Completed', `${a.sessiontypename} for ${a.lastname}, ${a.firstname} (Client ID ${a.clientid}), begun ${a.beganon}`);
        res.json({ success: true });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

const insertAssessmentNote = (db, a, user, text, attendanceId) => db.query(
    `INSERT INTO Notes (Client, Date, "User", Comments, Category, ApprovalStatus, AttendanceId) VALUES ($1, NOW(), $2, $3, 'Assessment', NULL, $4)`,
    [a.clientid, user, text, attendanceId]
);

// Changes the text of a note on an assessment (its author or an administrator). original: the text when editing began;
// if the note was changed since, nothing is saved (409, with the note as it is now).
router.put('/api/assessments/:id/notes/:noteId', async (req, res) => {
    try {
        const found = await assessmentFor(pool, req.params.id, req.user);
        if (found.error) return res.status(found.status).json({ error: found.error });
        const problem = noteProblem(req.body.comments);
        if (problem) return res.status(400).json({ error: problem });
        const note = (await pool.query(
            'SELECT NoteId, "User", Comments FROM Notes WHERE NoteId = $1 AND AttendanceId = $2', [req.params.noteId, req.params.id]
        )).rows[0];
        if (!note) return res.status(404).json({ error: 'This note was deleted. Refresh the assessment.' });
        if (!editsAssessmentNote(req.user, note.User)) return res.status(403).json({ error: 'Only the note\'s author or an administrator can change this note.' });
        const original = typeof req.body.original === 'string' ? req.body.original : null;
        const text = String(req.body.comments).trim();
        const updated = await pool.query(
            `UPDATE Notes SET Comments = $1, EditedBy = $2, EditedOn = NOW()
             WHERE NoteId = $3 AND ($4::text IS NULL OR COALESCE(Comments, '') = $4)
             RETURNING NoteId, Date, "User", Comments, EditedBy, EditedOn`,
            [text, req.user.employeeemail, note.noteid, original]
        );
        if (!updated.rows[0]) {
            return res.status(409).json({ error: 'Not saved: someone else changed this note while you were editing it. Your text is still in the box; refresh to see theirs.' });
        }
        await logClientChange(pool, {
            clientId: found.row.clientid, changedBy: req.user.employeeemail, changeType: 'Case Note', oldValue: note.comments, newValue: text,
            details: `Note on the ${found.row.sessiontypename} begun ${dateText(found.row.beganon)} edited.`,
        });
        await logAction(req.user.employeeemail, 'Assessment Note Edited', `${found.row.sessiontypename} for Client ID ${found.row.clientid} (attendance ${req.params.id}, note ${note.noteid})`);
        res.json(updated.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Corrects an assessment's counselor (Provider) and/or type. The price and payment stay as they were. original: the
// { provider, sessionTypeId } shown when editing began; if either changed since, nothing is saved (409).
// paperworkCompleted: needed when a completed assessment becomes a BIP intake or reinstate of another kind.
router.put('/api/assessments/:id', async (req, res) => {
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const refuse = async (status, error) => { await db.query('ROLLBACK'); return res.status(status).json({ error }); };
        const found = await assessmentFor(db, req.params.id, req.user, true);
        if (found.error) return refuse(found.status, found.error);
        const a = found.row;
        const original = req.body.original || {};
        if (String(original.provider ?? '').trim() !== String(a.provider ?? '').trim()
            || Number(original.sessionTypeId) !== Number(a.sessiontypeid)) {
            return refuse(409, 'Not saved: someone else changed this assessment\'s counselor or type while you were editing. Refresh to see the change.');
        }
        const provider = String(req.body.provider || '').trim();
        const sessionTypeId = Number(req.body.sessionTypeId);
        const providerChanged = provider.toLowerCase() !== String(a.provider || '').trim().toLowerCase();
        const typeChanged = sessionTypeId !== Number(a.sessiontypeid);
        if (!providerChanged && !typeChanged) return refuse(400, 'Nothing was changed.');
        if (providerChanged) {
            const counselor = (await db.query(
                `SELECT DisplayName FROM EmployeeRoles WHERE Active = TRUE AND Role = 'Counselor' AND LOWER(TRIM(DisplayName)) = LOWER($1)`, [provider]
            )).rows[0];
            if (!counselor) return refuse(400, 'Choose an active counselor.');
        }
        const type = (await db.query('SELECT SessionTypeId, Category, Name, Kind, BipOnly, SoOnly, Active FROM SessionTypes WHERE SessionTypeId = $1', [sessionTypeId])).rows[0];
        if (!type || type.category !== 'Assessment' || (typeChanged && !type.active)) return refuse(400, 'Choose an assessment type from the price list.');
        const name = `${a.lastname}, ${a.firstname}`;
        if (typeChanged && type.biponly && a.programtype !== 'BIP') return refuse(400, `${type.name} is only for BIP clients, and ${name} is not in BIP.`);
        if (typeChanged && type.soonly && !SO_CLIENT_TYPES.includes(a.programtype)) return refuse(400, `${type.name} is only for SO clients, and ${name} is not in SO.`);
        const problem = changeDetailsProblem({
            status: a.assessmentstatus, oldKind: a.kind, newKind: type.kind, paperworkCompleted: req.body.paperworkCompleted, provider,
        });
        if (problem) return refuse(400, problem);
        if (typeChanged && a.assessmentstatus === 'In Progress') {
            const already = await db.query(
                `SELECT 1 FROM Attendance WHERE Client = $1 AND SessionTypeId = $2 AND AssessmentStatus = 'In Progress' AND AttendanceId <> $3 LIMIT 1`,
                [a.clientid, sessionTypeId, req.params.id]
            );
            if (already.rows[0]) return refuse(409, `${name} already has a ${type.name} in progress.`);
        }
        await db.query('UPDATE Attendance SET Provider = $2, SessionTypeId = $3 WHERE AttendanceId = $1', [req.params.id, provider, sessionTypeId]);
        const changes = [
            providerChanged ? `counselor ${a.provider || 'none'} → ${provider}` : '',
            typeChanged ? `type ${a.sessiontypename} → ${type.name}` : '',
        ].filter(Boolean).join('; ');
        const paperwork = a.assessmentstatus === 'Completed' && typeChanged && type.kind !== a.kind && PAPERWORK_KINDS.includes(type.kind) ? ` ${paperworkLabel(type.kind)}.` : '';
        await insertAssessmentNote(db, a, req.user.employeeemail, `Assessment corrected: ${changes}. Price and payment unchanged.${paperwork}`, req.params.id);
        await logClientChange(db, {
            clientId: a.clientid, changedBy: req.user.employeeemail, changeType: 'Assessment Updated',
            oldValue: `${a.sessiontypename} with ${a.provider || 'no counselor'}`, newValue: `${type.name} with ${provider}`,
            details: `Begun ${dateText(a.beganon)}.${paperwork}`,
        });
        // The BIP week counts from the last completed intake, so a completed one becoming (or no longer being) an intake recounts it
        if (a.assessmentstatus === 'Completed' && type.kind !== a.kind && (type.kind === 'BIP Intake' || a.kind === 'BIP Intake')) {
            await recountBipWeek(db, { clientId: a.clientid, changedBy: req.user.employeeemail, why: `${a.sessiontypename} begun ${dateText(a.beganon)} changed to ${type.name}.` });
        }
        await db.query('COMMIT');
        await logAction(req.user.employeeemail, 'Assessment Updated', `${name} (Client ID ${a.clientid}), attendance ${req.params.id}: ${changes}`);
        res.json({ success: true });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// Moves a completed assessment back to In Progress (reason required, saved as a note). A reopened BIP intake or reinstate
// no longer clears the client for BIP check-in until it is completed again.
router.post('/api/assessments/:id/reopen', async (req, res) => {
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const refuse = async (status, error) => { await db.query('ROLLBACK'); return res.status(status).json({ error }); };
        const found = await assessmentFor(db, req.params.id, req.user, true);
        if (found.error) return refuse(found.status, found.error);
        const a = found.row;
        const problem = reopenProblem({ status: a.assessmentstatus, reason: req.body.reason });
        if (problem) return refuse(a.assessmentstatus !== 'Completed' ? 409 : 400, problem);
        const already = await db.query(
            `SELECT 1 FROM Attendance WHERE Client = $1 AND SessionTypeId = $2 AND AssessmentStatus = 'In Progress' AND AttendanceId <> $3 LIMIT 1`,
            [a.clientid, a.sessiontypeid, req.params.id]
        );
        if (already.rows[0]) return refuse(409, `${a.lastname}, ${a.firstname} already has a ${a.sessiontypename} in progress. Work on that one instead.`);
        const reason = String(req.body.reason).trim();
        // Completing added " Completed." (and the paperwork line) to the attendance comments; completing again adds it back
        await db.query(
            `UPDATE Attendance SET AssessmentStatus = 'In Progress', CompletedOn = NULL, CompletedBy = NULL,
                 Comments = regexp_replace(Comments, '\\s*Completed\\.( (Intake paperwork completed|BIP Reinstatement Contract signed)\\.)?\\s*$', '')
             WHERE AttendanceId = $1`,
            [req.params.id]
        );
        await insertAssessmentNote(db, a, req.user.employeeemail, `${a.sessiontypename} reopened: ${reason}`, req.params.id);
        await logClientChange(db, {
            clientId: a.clientid, changedBy: req.user.employeeemail, changeType: 'Assessment Reopened',
            oldValue: 'Completed', newValue: 'In Progress', details: `${a.sessiontypename} begun ${dateText(a.beganon)}. ${reason}`,
        });
        if (a.kind === 'BIP Intake') {
            await recountBipWeek(db, { clientId: a.clientid, changedBy: req.user.employeeemail, why: `${a.sessiontypename} begun ${dateText(a.beganon)} reopened.` });
        }
        await db.query('COMMIT');
        await logAction(req.user.employeeemail, 'Assessment Reopened', `${a.sessiontypename} for ${a.lastname}, ${a.firstname} (Client ID ${a.clientid}), begun ${a.beganon}: ${reason}`);
        res.json({ success: true });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

module.exports = router;
