const express = require('express');
const { effectiveRole } = require('../lib/roles');
const { ymdOf } = require('../lib/dates');
const { logAction, pool } = require('../db');
const { requireRole } = require('../lib/auth');
const { dateText, logClientChange, noteText: shortText } = require('../lib/changeLog');
const { LAST_POLY_RESULT_SQL, NO_POLY_PROGRAM_TYPES, POLY_INCENTIVE_OVERRIDE_RESULTS, POLY_NDI_WAIT, POLY_VOUCHER_MAX_SQL, polyVoucherMax, activePolyFeeOverride, endPolyFeeOverride, polyOverrideText } = require('../lib/poly');
const { FEDERAL_PROGRAM_TYPES } = require('../lib/busPasses');
const { federalPolyNeeds, postCopay } = require('../lib/copays');
const { ACTIVE_DEBT_LIMIT } = require('../lib/sql');
const { POLY_REPORT_MAX_BYTES, isPolyReportType } = require('../lib/polyReports');

const router = express.Router();

// For printed receipts: when the client last took a polygraph and their next scheduled one (read only).
// takesPolygraphs is false for programs without polygraphs and clients marked as not needing one.
router.get('/api/clients/:id/poly-summary', async (req, res) => {
    try {
        const { id } = req.params;
        const clientRes = await pool.query('SELECT ProgramType, NoPolyRequired FROM Clients WHERE ClientId = $1', [id]);
        const c = clientRes.rows[0];
        if (!c) return res.status(404).json({ error: 'Client not found.' });
        const lastRes = await pool.query(
            `SELECT to_char(MAX(COALESCE(PolygraphDateTime::date, Date)), 'YYYY-MM-DD') AS LastTaken FROM PolygraphResults WHERE Client = $1`,
            [id]
        );
        const nextRes = await pool.query(
            `SELECT to_char(s.Date, 'YYYY-MM-DD') AS Date, to_char(s.Time, 'HH24:MI') AS Time, s.Location, s.Address
             FROM PolygraphAppointments a JOIN PolygraphSlots s ON s.SlotId = a.SlotId
             WHERE a.Client = $1 AND a.Status = 'Scheduled' AND s.Date + COALESCE(s.Time, '23:59') >= NOW()
             ORDER BY s.Date, s.Time LIMIT 1`,
            [id]
        );
        res.json({
            takesPolygraphs: !NO_POLY_PROGRAM_TYPES.includes(c.programtype) && !c.nopolyrequired,
            lastTaken: lastRes.rows[0].lasttaken,
            next: nextRes.rows[0] || null,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/api/polygraphs/slots', async (req, res) => {
    try {
        await deletePastOpenSlots();
        const query = `
            SELECT 
                s.*,
                a.appointmentid,
                a.client AS "assignedClientId",
                CASE 
                    WHEN a.appointmentid IS NOT NULL AND a.status = 'Scheduled' THEN 'Assigned'
                    -- Filled with no scheduled appointment: the reservation was cancelled after the appointment time
                    WHEN s.isfilled = TRUE THEN 'Closed'
                    ELSE 'Open'
                END AS status,
                CASE
                    WHEN c.clientid IS NOT NULL THEN CONCAT(c.lastname, ', ', c.firstname)
                    ELSE NULL
                END AS "assignedClientName"
            FROM PolygraphSlots s
            LEFT JOIN PolygraphAppointments a ON s.slotid = a.slotid AND a.status = 'Scheduled'
            LEFT JOIN Clients c ON a.client = c.clientid
            ORDER BY s.Date ASC, s.Time ASC;
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Business Administrators and Polygraphers open slots, as on the Polygraphs tab
router.post('/api/polygraphs/slots', requireRole('Business Administrator', 'Polygrapher'), async (req, res) => {
    try {
        // No poly type here: it is chosen when a client is assigned to the slot
        const { location, address, date, time, polygrapher, comments, slots } = req.body;

        // The examiner must be an active Polygrapher
        const examinerRes = await pool.query(
            "SELECT 1 FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Role = 'Polygrapher' AND Active = TRUE", [polygrapher]
        );
        if (examinerRes.rows.length === 0) {
            return res.status(400).json({ error: 'Choose an active polygrapher as the examiner.' });
        }

        if (date && time) {
            const todayStr = new Date().toLocaleDateString('en-CA');
            const now = new Date();
            const curHours = String(now.getHours()).padStart(2, '0');
            const curMinutes = String(now.getMinutes()).padStart(2, '0');
            const currentTimeStr = `${curHours}:${curMinutes}`;

            const dateOnly = date.includes('T') ? date.split('T')[0] : date;

            let timeOnly = time;
            if (/am|pm/i.test(time)) {
                const match = time.match(/(\d+):(\d+)\s*(am|pm)/i);
                if (match) {
                    let h = parseInt(match[1], 10);
                    const m = match[2];
                    const isPm = match[3].toLowerCase() === 'pm';
                    if (isPm && h < 12) h += 12;
                    if (!isPm && h === 12) h = 0;
                    timeOnly = `${String(h).padStart(2, '0')}:${m}`;
                }
            } else if (time.includes(':')) {
                const [h, m] = time.split(':');
                timeOnly = `${String(parseInt(h, 10)).padStart(2, '0')}:${m.slice(0, 2)}`;
            }

            if (dateOnly < todayStr || (dateOnly === todayStr && timeOnly < currentTimeStr)) {
                return res.status(400).json({ error: 'Appointment date and time must be in the future.' });
            }
        }

        const result = await pool.query(
            `INSERT INTO PolygraphSlots (Location, Address, Date, Time, Polygrapher, Comments, SlotsAvailable)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING SlotId`,
            [location, address, date, time, polygrapher, comments, slots || 1]
        );
        res.status(201).json({ success: true, slotId: result.rows[0].slotid });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/api/polygraphs/results', async (req, res) => {
    try {
        const { client, date, type, results, polygrapher, notes, slotId, incentiveContinued, user } = req.body;
        // A result without a client would never appear on any account
        if (!(Number(client) > 0)) {
            return res.status(400).json({ error: 'The polygraph result has no client. Select an assigned slot and try again.' });
        }
        // Continuing the incentive is off unless a Business Administrator overrides it on an Inconclusive or No Opinion result
        const continueIncentive = incentiveContinued === true;
        if (continueIncentive) {
            if (!POLY_INCENTIVE_OVERRIDE_RESULTS.includes(results)) {
                return res.status(400).json({ error: 'Incentive program continuation only applies to Inconclusive or No Opinion results.' });
            }
            const roleRes = await pool.query('SELECT Role FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Active = TRUE', [user]);
            if (effectiveRole(roleRes.rows[0]?.role) !== 'Business Administrator') {
                return res.status(403).json({ error: 'Only Business Administrators can continue the incentive program.' });
            }
        }
        // When the polygraph took place comes from its slot, built the same way as the appointment's ScheduledDateTime
        let polygraphDateTime = null;
        if (slotId) {
            const slotRes = await pool.query('SELECT Date, Time FROM PolygraphSlots WHERE SlotId = $1', [slotId]);
            const slot = slotRes.rows[0];
            if (slot) {
                const dateStr = ymdOf(slot.date);
                polygraphDateTime = `${dateStr} ${slot.time}`;
            }
        }
        const inserted = await pool.query(
            `INSERT INTO PolygraphResults (Client, Date, Type, Results, Polygrapher, Notes, PolygraphDateTime, IncentiveContinued)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ResultId`,
            [client, date, type, results, polygrapher, notes, polygraphDateTime, continueIncentive]
        );
        const examiner = (await pool.query('SELECT DisplayName FROM EmployeeRoles WHERE EmployeeEmail = $1', [polygrapher])).rows[0]?.displayname || polygrapher;
        await logClientChange(pool, {
            clientId: client, changedBy: user, changeType: 'Polygraph', newValue: results || 'Result recorded',
            details: `${type ? `${type} polygraph` : 'Polygraph'} result recorded for ${dateText(polygraphDateTime || date)}${examiner ? ` with examiner ${examiner}` : ''}.`
                + (continueIncentive ? ' Incentive program continued by Business Administrator override.' : '')
                + (String(notes || '').trim() ? ` Notes: ${shortText(notes)}` : ''),
        });
        res.status(201).json({ success: true, resultId: inserted.rows[0].resultid });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Attaches the examiner's report to a result: saved as one of the client's attachments and linked to the result.
// Sent as raw bytes like any attachment (name and type in headers). Replacing a report links the new file; the old one
// stays on the Attachments tab. Counselors can view reports but not attach them (lib/counselorAccess.js).
router.post('/api/polygraphs/results/:resultId/report', express.raw({ type: 'application/octet-stream', limit: POLY_REPORT_MAX_BYTES }), async (req, res) => {
    const db = await pool.connect();
    try {
        const user = req.get('X-User') || '';
        const fileName = decodeURIComponent(req.get('X-File-Name') || '').trim();
        const contentType = (req.get('X-File-Type') || '').toLowerCase();
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'Choose the polygraph report file.' });
        }
        if (!fileName) {
            return res.status(400).json({ error: 'The file needs a name.' });
        }
        if (!isPolyReportType(contentType)) {
            return res.status(400).json({ error: 'The polygraph report must be a PDF or a picture (PNG, JPG, GIF, WebP or BMP).' });
        }
        const roleRes = await db.query('SELECT 1 FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Active = TRUE', [user]);
        if (roleRes.rows.length === 0) {
            return res.status(403).json({ error: 'Only active employees can attach polygraph reports.' });
        }
        await db.query('BEGIN');
        const resultRes = await db.query(
            'SELECT Client, Type, Date, PolygraphDateTime, ReportAttachmentId FROM PolygraphResults WHERE ResultId = $1 FOR UPDATE',
            [req.params.resultId]);
        const result = resultRes.rows[0];
        if (!result) {
            await db.query('ROLLBACK');
            return res.status(404).json({ error: 'Polygraph result not found.' });
        }
        if (!result.client) {
            await db.query('ROLLBACK');
            return res.status(400).json({ error: 'This polygraph result has no client, so the report has nowhere to go.' });
        }
        const attachment = (await db.query(
            `INSERT INTO ClientAttachments (ClientId, FileName, ContentType, FileSize, Data, UploadedBy)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING AttachmentId, FileName`,
            [result.client, fileName.slice(0, 255), contentType, req.body.length, req.body, user])).rows[0];
        await db.query('UPDATE PolygraphResults SET ReportAttachmentId = $1 WHERE ResultId = $2', [attachment.attachmentid, req.params.resultId]);
        const polyText = `${result.type ? `${result.type} polygraph` : 'Polygraph'} of ${dateText(result.polygraphdatetime || result.date)}`;
        await logClientChange(db, {
            clientId: result.client, changedBy: user, changeType: 'Polygraph',
            newValue: result.reportattachmentid ? 'Report replaced' : 'Report attached',
            details: `${attachment.filename} attached as the report for the ${polyText}.`,
        });
        await db.query('COMMIT');
        await logAction(user, 'Attach Polygraph Report', `Client ID ${result.client}, result ${req.params.resultId}: ${attachment.filename}`);
        res.status(201).json({ success: true, attachmentId: attachment.attachmentid, fileName: attachment.filename });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// Slot times are stored as "HH:MM" or "h:mm AM"; the case note reads like "9:00 AM"
const formatSlotTime = (value) => {
    const match = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\s*$/i.exec(String(value || ''));
    if (!match) return String(value || '');
    const h = parseInt(match[1], 10);
    if (match[3]) return `${h}:${match[2]} ${match[3].toUpperCase()}`;
    return `${h % 12 || 12}:${match[2]} ${h < 12 ? 'AM' : 'PM'}`;
};

// Describes a slot for case notes: "at <location> on 10/19/2026 @ 9:00 AM with examiner <name>"
const slotNoteContext = async (slot) => {
    const dateStr = ymdOf(slot.date);
    const [year, month, day] = dateStr.split('-');
    const examinerRes = await pool.query('SELECT DisplayName FROM EmployeeRoles WHERE EmployeeEmail = $1', [slot.polygrapher]);
    const examiner = examinerRes.rows[0]?.displayname || slot.polygrapher || 'Unassigned';
    return `at ${slot.location} on ${Number(month)}/${Number(day)}/${year} @ ${formatSlotTime(slot.time)} with examiner ${examiner}`;
};

// Assign Client to Polygraph Slot. The client needs a full set of poly fee vouchers (polyVoucherMax) and an
// account balance of $0.00 or better. Otherwise the request is refused with what is owed, so the front end can take
// that payment. Scheduling uses all of the vouchers.
// Federal clients (Federal SO, Poly Only) don't use poly fee vouchers and can owe any amount: their Polygraph Copay, if
// any, is charged to the account when they are scheduled. A Max Debt Override caps that charge: the client pays down
// first if the copay would leave them owing more than it (refused the same way, with amountDue toward the account).
router.post('/api/polygraphs/slots/:slotId/assign', async (req, res) => {
    const db = await pool.connect();
    try {
        const { slotId } = req.params;
        const { clientId, type, user, comments, bypassWaitPeriod } = req.body;

        if (!clientId) {
            return res.status(400).json({ error: 'Client ID is required.' });
        }
        // Only active clients are booked, and BIP, Fed Drug Test and Chaperon clients don't take polygraphs
        const programRes = await db.query('SELECT ProgramType, ProgramStatus, FirstName, LastName FROM Clients WHERE ClientId = $1', [clientId]);
        const bookedClient = programRes.rows[0];
        if (NO_POLY_PROGRAM_TYPES.includes(bookedClient?.programtype)) {
            return res.status(400).json({ error: `${bookedClient.lastname}, ${bookedClient.firstname} is a ${bookedClient.programtype} client. ${bookedClient.programtype} clients don't take polygraphs.` });
        }
        if (bookedClient && bookedClient.programstatus !== 'Active') {
            return res.status(400).json({ error: `${bookedClient.lastname}, ${bookedClient.firstname} is ${bookedClient.programstatus || 'not active'}. Only active clients can be scheduled for a polygraph.` });
        }

        const slotRes = await db.query('SELECT * FROM PolygraphSlots WHERE SlotId = $1', [slotId]);
        if (slotRes.rows.length === 0) {
            return res.status(404).json({ error: 'Slot not found.' });
        }

        const slot = slotRes.rows[0];
        if (slot.isfilled) {
            const bookedRes = await db.query("SELECT 1 FROM PolygraphAppointments WHERE SlotId = $1 AND Status = 'Scheduled'", [slotId]);
            if (bookedRes.rows.length === 0) {
                return res.status(409).json({ error: 'This slot is closed: its reservation was cancelled after the appointment time.' });
            }
        }
        const dateStr = ymdOf(slot.date);
        const scheduledDateTime = `${dateStr} ${slot.time}`;
        const slotType = type || slot.type || 'Maintenance';
        const noteContext = await slotNoteContext(slot);

        // After a No Deception Indicated result, the next polygraph must be at least POLY_NDI_WAIT after the day it took place
        const waitRes = await db.query(
            `SELECT r.Results,
                    to_char(r.Taken, 'MM/DD/YYYY') AS lastTaken,
                    to_char(r.Taken::date + INTERVAL '${POLY_NDI_WAIT}', 'MM/DD/YYYY') AS earliest,
                    s.Date < (r.Taken::date + INTERVAL '${POLY_NDI_WAIT}')::date AS tooSoon
             FROM PolygraphSlots s
             CROSS JOIN LATERAL (${LAST_POLY_RESULT_SQL('$2')}) r
             WHERE s.SlotId = $1`,
            [slotId, clientId]
        );
        const lastPoly = waitRes.rows[0];
        // Set when a Business Administrator chose to schedule inside the waiting period; recorded on the case note and system log
        let waitBypassed = null;
        if (lastPoly && lastPoly.results === 'No Deception Indicated' && lastPoly.toosoon) {
            if (!bypassWaitPeriod) {
                return res.status(409).json({
                    code: 'POLY_TOO_SOON',
                    error: `This client's last polygraph (${lastPoly.lasttaken}) was No Deception Indicated, so the next one must be at least 5 months and 2 weeks later: on or after ${lastPoly.earliest}. Choose a later slot.`,
                    lastPolyDate: lastPoly.lasttaken, earliestDate: lastPoly.earliest
                });
            }
            const roleRes = await db.query('SELECT Role FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Active = TRUE', [user]);
            if (effectiveRole(roleRes.rows[0]?.role) !== 'Business Administrator') {
                return res.status(403).json({ error: 'Only Business Administrators can bypass the polygraph waiting period.' });
            }
            waitBypassed = lastPoly;
        }

        await db.query('BEGIN');
        const clientRes = await db.query(
            `SELECT PolyFeeVoucher, PolyFeePaid, PolyFee, AccountBalance, Phase, ProgramType, PolyCopay, ${ACTIVE_DEBT_LIMIT('$1::int')} AS MaxOwed
             FROM Clients WHERE ClientId = $1 FOR UPDATE`, [clientId]);
        if (clientRes.rows.length === 0) {
            await db.query('ROLLBACK');
            return res.status(404).json({ error: 'Client not found.' });
        }

        // One scheduled polygraph per client at a time. Checked after locking the client so two bookings can't race past it.
        const existingRes = await db.query(
            `SELECT s.SlotId FROM PolygraphAppointments a JOIN PolygraphSlots s ON s.SlotId = a.SlotId
             WHERE a.Client = $1 AND a.Status = 'Scheduled' AND a.SlotId <> $2 LIMIT 1`,
            [clientId, slotId]
        );
        if (existingRes.rows.length > 0) {
            await db.query('ROLLBACK');
            const existing = (await db.query('SELECT * FROM PolygraphSlots WHERE SlotId = $1', [existingRes.rows[0].slotid])).rows[0];
            return res.status(409).json({
                code: 'POLY_ALREADY_SCHEDULED',
                slotId: existing.slotid,
                error: `This client already has a polygraph scheduled ${await slotNoteContext(existing)}. Cancel that reservation before scheduling another.`,
            });
        }
        const vouchers = Number(clientRes.rows[0].polyfeevoucher || 0);
        const fullSet = polyVoucherMax(clientRes.rows[0].phase);
        // Stored sign: positive = owes
        const accountBalance = Number(clientRes.rows[0].accountbalance || 0);
        const federal = FEDERAL_PROGRAM_TYPES.includes(clientRes.rows[0].programtype);
        const maxOwed = Number(clientRes.rows[0].maxowed || 0);
        const federalNeeds = federal ? federalPolyNeeds(clientRes.rows[0].polycopay, accountBalance, maxOwed) : null;
        if (federalNeeds && federalNeeds.amountDue > 0) {
            await db.query('ROLLBACK');
            return res.status(409).json({
                code: 'POLY_SCHEDULING_REQUIREMENTS',
                error: `This client's $${federalNeeds.copay.toFixed(2)} polygraph copay would put the account past their Max Debt Override (owing at most $${maxOwed.toFixed(2)}); pay at least $${federalNeeds.amountDue.toFixed(2)} on the account first.`,
                vouchers, polyFeePaid: Number(clientRes.rows[0].polyfeepaid || 0), polyFee: Number(clientRes.rows[0].polyfee || 0),
                accountBalance, amountDue: 0, balanceDue: federalNeeds.amountDue, polyCopay: federalNeeds.copay, maxOwed,
            });
        }
        if (!federal && (vouchers < fullSet || accountBalance > 0)) {
            await db.query('ROLLBACK');
            const polyFeePaid = Number(clientRes.rows[0].polyfeepaid || 0);
            const polyFee = Number(clientRes.rows[0].polyfee || 0);
            // Paying off the poly fee is what fills the vouchers, so it is only owed while they are short
            const amountDue = vouchers < fullSet ? Math.max(0, polyFee - polyFeePaid) : 0;
            const balanceDue = Math.max(0, accountBalance);
            const problems = [];
            if (vouchers < fullSet) problems.push(`has ${vouchers}/${fullSet} poly fee vouchers`);
            if (balanceDue > 0) problems.push(`owes $${balanceDue.toFixed(2)} on the account`);
            return res.status(409).json({
                code: 'POLY_SCHEDULING_REQUIREMENTS',
                error: `Scheduling a polygraph needs ${fullSet} poly fee voucher${fullSet === 1 ? '' : 's'} and an account balance of $0.00 or better; this client ${problems.join(' and ')}.`,
                vouchers, polyFeePaid, polyFee, accountBalance, amountDue, balanceDue
            });
        }

        // Delete any existing scheduled appointment on this slot
        await db.query("DELETE FROM PolygraphAppointments WHERE SlotId = $1 AND Status = 'Scheduled'", [slotId]);

        // Insert new scheduled appointment
        await db.query(
            `INSERT INTO PolygraphAppointments (SlotId, Client, ScheduledDateTime, Polygrapher, Type, Status, PolyVouchersUsed, PolyCopayCharged)
             VALUES ($1, $2, $3, $4, $5, 'Scheduled', $6, $7)`,
            [slotId, clientId, scheduledDateTime, slot.polygrapher, slotType, federal ? 0 : fullSet, federalNeeds?.copay || 0]
        );

        // Mark slot as filled
        await db.query('UPDATE PolygraphSlots SET IsFilled = TRUE, Type = $1 WHERE SlotId = $2', [slotType, slotId]);

        let overrideText = '';
        if (federal) {
            // A federal client's polygraph copay goes on the account instead of vouchers being used
            if (federalNeeds.copay > 0) {
                await postCopay(db, {
                    clientId, amount: federalNeeds.copay, changedBy: user,
                    comments: `Polygraph copay for the polygraph scheduled ${noteContext}.`,
                });
                overrideText = ` Polygraph copay of $${federalNeeds.copay.toFixed(2)} charged to the account.`;
            }
        } else {
            // Use the vouchers. The paid-in-full poly fee they came from is spent too, so the next polygraph starts a new poly fee.
            await db.query(
                `UPDATE Clients SET
                    PolyFeeVoucher = PolyFeeVoucher - $1,
                    PolyFeePaid = CASE WHEN PolyFeePaid >= PolyFee THEN PolyFeePaid - PolyFee ELSE PolyFeePaid END,
                    PolyVouchersBeforeFill = NULL
                 WHERE ClientId = $2`,
                [fullSet, clientId]
            );
            // The vouchers used go on the account's change log, not the case note
            await logClientChange(db, {
                clientId, changedBy: user, changeType: 'Poly Fee Vouchers',
                oldValue: String(vouchers), newValue: String(vouchers - fullSet),
                details: `${fullSet} poly fee voucher${fullSet === 1 ? '' : 's'} used to schedule the polygraph ${noteContext}.`,
            });

            // Spending the last fill a poly fee override allows ends it and puts the regular poly fee back
            const polyOverride = await activePolyFeeOverride(db, clientId);
            if (polyOverride && Number(polyOverride.fillsused) >= Number(polyOverride.fillsallowed)) {
                const { override } = await endPolyFeeOverride(db, clientId);
                overrideText = ` Temporary poly fee override (${polyOverrideText(override)}) used up; poly fee back to $${Number(override.regularfee).toFixed(2)}.`;
                await logClientChange(db, {
                    clientId, changedBy: user, changeType: 'Poly Fee Override',
                    oldValue: polyOverrideText(override), newValue: 'Ended',
                    details: `All ${override.fillsallowed} fill(s) used; poly fee back to $${Number(override.regularfee).toFixed(2)}.`,
                });
            }
        }

        // Record the appointment in the client's case notes
        const bypassText = waitBypassed
            ? `Scheduled inside the waiting period after the No Deception Indicated polygraph on ${waitBypassed.lasttaken} (earliest normal date ${waitBypassed.earliest}) by Business Administrator override.`
            : '';
        const noteText = `Polygraph scheduled ${noteContext}.${overrideText}`
            + (bypassText ? ` ${bypassText}` : '')
            + (String(comments || '').trim() ? ` Notes: ${String(comments).trim()}` : '');
        await db.query(
            `INSERT INTO Notes (Client, Date, "User", Comments, Category) VALUES ($1, NOW(), $2, $3, 'Polygraph')`,
            [clientId, user || 'Unknown', noteText]
        );
        await logClientChange(db, { clientId, changedBy: user, changeType: 'Polygraph', newValue: 'Scheduled', details: noteText });

        await db.query('COMMIT');
        if (waitBypassed) {
            await logAction(user, 'Polygraph Wait Bypassed', `Client ID ${clientId} scheduled in slot ${slotId}. ${bypassText}`);
        }
        res.json({ success: true, message: 'Client assigned to polygraph slot successfully.' });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        console.error('Error assigning client to slot:', err);
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// Hours of notice a client must give for a requested cancellation to get their poly fee vouchers back
const POLY_CANCEL_NOTICE_HOURS = 48;

// When a slot starts, in server local time. Times may be stored as "14:30:00" or "2:30 PM".
const slotStart = (slot) => {
    const dateStr = ymdOf(slot.date);
    const [year, month, day] = dateStr.split('-').map(Number);
    const match = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\s*$/i.exec(String(slot.time || ''));
    if (!year || !month || !day || !match) return null;
    let hours = parseInt(match[1], 10) % (match[3] ? 12 : 24);
    if (match[3] && match[3].toLowerCase() === 'pm') hours += 12;
    return new Date(year, month - 1, day, hours, Number(match[2]));
};

// Deletes open slots (nobody booked) whose start time has passed. Runs before slots are listed and every few minutes.
const deletePastOpenSlots = async () => {
    const openRes = await pool.query(
        `SELECT s.* FROM PolygraphSlots s
         WHERE s.IsFilled = FALSE
           AND NOT EXISTS (SELECT 1 FROM PolygraphAppointments a WHERE a.SlotId = s.SlotId)`
    );
    const pastIds = openRes.rows
        .filter(slot => { const start = slotStart(slot); return start !== null && start.getTime() <= Date.now(); })
        .map(slot => slot.slotid);
    if (pastIds.length > 0) {
        await pool.query('DELETE FROM PolygraphSlots WHERE SlotId = ANY($1::int[]) AND IsFilled = FALSE', [pastIds]);
        console.log(`Deleted ${pastIds.length} past open polygraph slot(s): ${pastIds.join(', ')}`);
    }
};
// unref: the timer alone doesn't keep the process running (the HTTPS server does), so tests can exit
setInterval(() => deletePastOpenSlots().catch(err => console.error('Error deleting past open slots:', err)), 5 * 60 * 1000).unref();

// Whether a cancellation returns the booking's poly fee vouchers: true/false is fixed by the reason, null leaves it to staff
const polyVoucherReturnRule = (reason, slot) => {
    switch (reason) {
        case 'Weather':
        case 'Examiner rescheduled':
            return true;
        case 'Client late / did not show':
            return false;
        case 'Client requested cancellation': {
            const start = slotStart(slot);
            return start ? start.getTime() - Date.now() > POLY_CANCEL_NOTICE_HOURS * 60 * 60 * 1000 : null;
        }
        default:
            return null;
    }
};

// Reopen Polygraph Slot (Cancel reservation and make slot available again).
// The poly fee vouchers the booking used go back to the client as the cancellation reason dictates (polyVoucherReturnRule),
// or, where the reason leaves it open, unless returnVouchers is false. A Business Administrator can override the reason's
// rule (overrideVoucherRule), in which case returnVouchers decides. Money paid toward the poly fee is not refunded.
router.post('/api/polygraphs/slots/:slotId/open', async (req, res) => {
    const db = await pool.connect();
    try {
        const { slotId } = req.params;
        const { reason, notes, user, returnVouchers, overrideVoucherRule } = req.body;
        if (!String(reason || '').trim()) {
            return res.status(400).json({ error: 'A cancellation reason is required.' });
        }
        if (overrideVoucherRule) {
            const roleRes = await db.query('SELECT Role FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Active = TRUE', [user]);
            if (effectiveRole(roleRes.rows[0]?.role) !== 'Business Administrator') {
                return res.status(403).json({ error: 'Only Business Administrators can override the poly voucher return.' });
            }
        }

        const slotRes = await db.query('SELECT * FROM PolygraphSlots WHERE SlotId = $1', [slotId]);
        if (slotRes.rows.length === 0) {
            return res.status(404).json({ error: 'Slot not found.' });
        }
        const slot = slotRes.rows[0];
        const noteContext = await slotNoteContext(slot);
        // A reservation cancelled after its appointment time leaves the slot closed instead of reopening it
        const start = slotStart(slot);
        const appointmentPassed = start !== null && start.getTime() <= Date.now();

        await db.query('BEGIN');

        // Remember who was booked so the cancellation can be logged on their account
        const apptRes = await db.query("SELECT Client, PolyVouchersUsed, PolyCopayCharged FROM PolygraphAppointments WHERE SlotId = $1 AND Status = 'Scheduled'", [slotId]);

        // Remove the scheduled appointment
        await db.query("DELETE FROM PolygraphAppointments WHERE SlotId = $1 AND Status = 'Scheduled'", [slotId]);

        if (apptRes.rows.length > 0) {
            const { client, polyvouchersused, polycopaycharged } = apptRes.rows[0];
            const rule = overrideVoucherRule ? null : polyVoucherReturnRule(String(reason).trim(), slot);
            const ruleOverridden = overrideVoucherRule && polyVoucherReturnRule(String(reason).trim(), slot) !== null;
            // A federal client's polygraph copay is credited back whenever vouchers would be returned
            const giveBack = Boolean(rule ?? returnVouchers !== false);
            const refunded = giveBack ? Number(polyvouchersused || 0) : 0;
            // Whether the vouchers went back goes on the account's change log, not the case note
            const overrideText = ruleOverridden ? ` Set to ${giveBack ? 'returned' : 'not returned'} by Business Administrator override.` : '';
            const copay = Number(polycopaycharged || 0);
            if (copay > 0 && giveBack) {
                await db.query('SELECT 1 FROM Clients WHERE ClientId = $1 FOR UPDATE', [client]);
                await postCopay(db, {
                    clientId: client, amount: -copay, changedBy: user,
                    comments: `Polygraph copay credited back: polygraph reservation canceled ${noteContext} (${String(reason).trim()}).${overrideText}`,
                });
            } else if (copay > 0) {
                await logClientChange(db, {
                    clientId: client, changedBy: user, changeType: 'Polygraph Copay',
                    details: `$${copay.toFixed(2)} polygraph copay not credited back: polygraph reservation canceled ${noteContext} (${String(reason).trim()}).${overrideText}`,
                });
            }
            if (refunded > 0) {
                const voucherRes = await db.query(
                    `UPDATE Clients c SET PolyFeeVoucher = LEAST(c.PolyFeeVoucher + $1, ${POLY_VOUCHER_MAX_SQL('c.Phase')})
                     FROM (SELECT PolyFeeVoucher FROM Clients WHERE ClientId = $2) before
                     WHERE c.ClientId = $2 RETURNING before.PolyFeeVoucher AS before, c.PolyFeeVoucher AS after`,
                    [refunded, client]
                );
                const { before, after } = voucherRes.rows[0];
                await logClientChange(db, {
                    clientId: client, changedBy: user, changeType: 'Poly Fee Vouchers',
                    oldValue: String(before), newValue: String(after),
                    details: `${refunded} poly fee vouchers returned: polygraph reservation canceled ${noteContext} (${String(reason).trim()}).${overrideText}`,
                });
            } else if (Number(polyvouchersused || 0) > 0) {
                await logClientChange(db, {
                    clientId: client, changedBy: user, changeType: 'Poly Fee Vouchers',
                    details: `${polyvouchersused} poly fee vouchers not returned: polygraph reservation canceled ${noteContext} (${String(reason).trim()}).${overrideText}`,
                });
            }
            const noteText = `Polygraph reservation canceled ${noteContext}. Reason: ${String(reason).trim()}.`
                + (appointmentPassed ? ' The slot was not reopened because the appointment time had passed.' : '')
                + (String(notes || '').trim() ? ` Notes: ${String(notes).trim()}` : '');
            await db.query(
                `INSERT INTO Notes (Client, Date, "User", Comments, Category) VALUES ($1, NOW(), $2, $3, 'Polygraph')`,
                [client, user || 'Unknown', noteText]
            );
            await logClientChange(db, { clientId: client, changedBy: user, changeType: 'Polygraph', newValue: 'Canceled', details: noteText });
        }

        if (appointmentPassed && apptRes.rows.length > 0) {
            await db.query('COMMIT');
            return res.json({ success: true, reopened: false, message: 'Reservation cancelled. The appointment time has passed, so the slot was closed instead of reopened.' });
        }

        // Mark slot as not filled (Open); the next booking picks its own poly type
        await db.query('UPDATE PolygraphSlots SET IsFilled = FALSE, Type = NULL WHERE SlotId = $1', [slotId]);

        await db.query('COMMIT');
        res.json({ success: true, reopened: true, message: 'Reservation removed. Slot is now open for scheduling.' });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        console.error('Error reopening slot:', err);
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// Reschedule Polygraph Slot: moves an open or assigned slot to a new date, time, examiner or location. A booked client
// stays on the slot and keeps the vouchers already used, so client-requested moves go through a cancellation instead,
// where the notice rule decides the vouchers. An appointment whose time has passed can still be moved, since the
// examiner may not have made it.
router.post('/api/polygraphs/slots/:slotId/reschedule', requireRole('Business Administrator', 'Polygrapher'), async (req, res) => {
    const db = await pool.connect();
    try {
        const { slotId } = req.params;
        const { date, time, polygrapher, reason, notes, user, bypassWaitPeriod } = req.body;
        const location = String(req.body.location || '').trim();
        const address = String(req.body.address || '').trim();

        const start = slotStart({ date, time });
        if (!start) {
            return res.status(400).json({ error: 'Choose a new date and time.' });
        }
        if (start.getTime() <= Date.now()) {
            return res.status(400).json({ error: 'The new date and time must be in the future.' });
        }
        if (!location) {
            return res.status(400).json({ error: 'Enter the office location.' });
        }

        await db.query('BEGIN');
        const refuse = async (status, body) => {
            await db.query('ROLLBACK');
            return res.status(status).json(body);
        };

        const slotRes = await db.query('SELECT * FROM PolygraphSlots WHERE SlotId = $1 FOR UPDATE', [slotId]);
        const slot = slotRes.rows[0];
        if (!slot) return refuse(404, { error: 'Slot not found.' });
        const apptRes = await db.query("SELECT Client FROM PolygraphAppointments WHERE SlotId = $1 AND Status = 'Scheduled'", [slotId]);
        const client = apptRes.rows[0]?.client ?? null;
        if (slot.isfilled && client === null) {
            return refuse(409, { error: 'This slot is closed: its reservation was cancelled after the appointment time.' });
        }
        if (client !== null && !String(reason || '').trim()) {
            return refuse(400, { error: 'A reason is required to reschedule a booked polygraph.' });
        }

        const moved = { ...slot, date, time, polygrapher, location, address };
        const oldStart = slotStart(slot);
        if (oldStart?.getTime() === start.getTime() && polygrapher === slot.polygrapher && location === slot.location && address === slot.address) {
            return refuse(400, { error: 'Nothing was changed. Choose a new date, time, examiner or location.' });
        }

        // An examiner kept from before may have been deactivated since; a new one must be active
        if (polygrapher !== slot.polygrapher) {
            const examinerRes = await db.query(
                "SELECT 1 FROM EmployeeRoles WHERE EmployeeEmail = $1 AND Role = 'Polygrapher' AND Active = TRUE", [polygrapher]
            );
            if (examinerRes.rows.length === 0) {
                return refuse(400, { error: 'Choose an active polygrapher as the examiner.' });
            }
        }

        // Closed slots no longer hold their time
        const clashRes = await db.query(
            `SELECT s.IsFilled FROM PolygraphSlots s
             WHERE s.Date = $1 AND s.Time = $2::time AND s.Polygrapher = $3 AND s.SlotId <> $4
               AND (s.IsFilled = FALSE OR EXISTS (SELECT 1 FROM PolygraphAppointments a WHERE a.SlotId = s.SlotId AND a.Status = 'Scheduled'))
             ORDER BY s.IsFilled DESC LIMIT 1`,
            [date, time, polygrapher, slotId]
        );
        if (clashRes.rows.length > 0) {
            return refuse(409, {
                error: clashRes.rows[0].isfilled
                    ? 'This examiner already has a client booked at that date and time. Choose another time.'
                    : 'This examiner already has an open slot at that date and time. Delete that open slot first, or choose another time.',
            });
        }

        // Moving a booking earlier can't land inside the post-NDI waiting period without the same override as assigning.
        // Moving it later is allowed: that can only widen the gap.
        let waitBypassed = null;
        if (client !== null && oldStart && start.getTime() < oldStart.getTime()) {
            const waitRes = await db.query(
                `SELECT r.Results,
                        to_char(r.Taken, 'MM/DD/YYYY') AS lastTaken,
                        to_char(r.Taken::date + INTERVAL '${POLY_NDI_WAIT}', 'MM/DD/YYYY') AS earliest,
                        $2::date < (r.Taken::date + INTERVAL '${POLY_NDI_WAIT}')::date AS tooSoon
                 FROM (${LAST_POLY_RESULT_SQL('$1')}) r`,
                [client, date]
            );
            const lastPoly = waitRes.rows[0];
            if (lastPoly && lastPoly.results === 'No Deception Indicated' && lastPoly.toosoon) {
                if (!bypassWaitPeriod) {
                    return refuse(409, {
                        code: 'POLY_TOO_SOON',
                        error: `This client's last polygraph (${lastPoly.lasttaken}) was No Deception Indicated, so the next one must be at least 5 months and 2 weeks later: on or after ${lastPoly.earliest}. Choose a later date.`,
                        lastPolyDate: lastPoly.lasttaken, earliestDate: lastPoly.earliest
                    });
                }
                if (req.user?.role !== 'Business Administrator') {
                    return refuse(403, { error: 'Only Business Administrators can bypass the polygraph waiting period.' });
                }
                waitBypassed = lastPoly;
            }
        }

        const oldContext = await slotNoteContext(slot);
        const newContext = await slotNoteContext(moved);

        await db.query(
            'UPDATE PolygraphSlots SET Date = $1, Time = $2, Polygrapher = $3, Location = $4, Address = $5 WHERE SlotId = $6',
            [date, time, polygrapher, location, address, slotId]
        );

        const bypassText = waitBypassed
            ? `Moved inside the waiting period after the No Deception Indicated polygraph on ${waitBypassed.lasttaken} (earliest normal date ${waitBypassed.earliest}) by Business Administrator override.`
            : '';
        if (client !== null) {
            await db.query(
                "UPDATE PolygraphAppointments SET ScheduledDateTime = $1, Polygrapher = $2 WHERE SlotId = $3 AND Status = 'Scheduled'",
                [`${date} ${time}`, polygrapher, slotId]
            );
            const noteText = `Polygraph rescheduled. Was ${oldContext}. Now ${newContext}. Reason: ${String(reason).trim()}.`
                + (bypassText ? ` ${bypassText}` : '')
                + (String(notes || '').trim() ? ` Notes: ${String(notes).trim()}` : '');
            await db.query(
                `INSERT INTO Notes (Client, Date, "User", Comments, Category) VALUES ($1, NOW(), $2, $3, 'Polygraph')`,
                [client, user || 'Unknown', noteText]
            );
            await logClientChange(db, { clientId: client, changedBy: user, changeType: 'Polygraph', newValue: 'Rescheduled', details: noteText });
        }

        await db.query('COMMIT');
        await logAction(user, 'Polygraph Rescheduled', `Slot ${slotId}${client !== null ? ` (client ID ${client})` : ''} moved. Was ${oldContext}. Now ${newContext}.${bypassText ? ` ${bypassText}` : ''}`);
        res.json({ success: true, message: client !== null ? 'Polygraph rescheduled and added to the client\'s case notes.' : 'Polygraph slot rescheduled.' });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        console.error('Error rescheduling slot:', err);
        res.status(500).json({ error: err.message });
    } finally {
        db.release();
    }
});

// Delete Polygraph Slot (and any associated appointments)
// Business Administrators only, as on the Polygraphs tab
router.delete('/api/polygraphs/slots/:slotId', requireRole('Business Administrator'), async (req, res) => {
    const db = await pool.connect();
    try {
        const { slotId } = req.params;
        await db.query('BEGIN');
        const slot = (await db.query('SELECT * FROM PolygraphSlots WHERE SlotId = $1', [slotId])).rows[0];
        // A client booked into the slot loses the booking; that goes on their change log (vouchers used aren't returned,
        // nor is a polygraph copay credited back)
        const booked = (await db.query(
            "DELETE FROM PolygraphAppointments WHERE SlotId = $1 RETURNING Client, Status, PolyVouchersUsed, PolyCopayCharged", [slotId]
        )).rows.filter(a => a.status === 'Scheduled' && a.client);
        if (slot) {
            const context = booked.length ? await slotNoteContext(slot) : '';
            for (const a of booked) {
                const used = Number(a.polyvouchersused || 0);
                const copay = Number(a.polycopaycharged || 0);
                await logClientChange(db, {
                    clientId: a.client, changedBy: req.user.employeeemail, changeType: 'Polygraph', newValue: 'Canceled',
                    details: `Polygraph slot ${context} was deleted.${used > 0 ? ` The ${used} poly fee voucher${used === 1 ? '' : 's'} used to book it ${used === 1 ? 'was' : 'were'} not returned.` : ''}`
                        + (copay > 0 ? ` The $${copay.toFixed(2)} polygraph copay charged to book it was not credited back.` : ''),
                });
            }
        }
        await db.query('DELETE FROM PolygraphSlots WHERE SlotId = $1', [slotId]);
        await db.query('COMMIT');
        res.json({ success: true, message: 'Polygraph slot deleted successfully.' });
    } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        console.error('Error deleting slot:', err);
        res.status(500).json({ error: 'Failed to delete slot.' });
    } finally {
        db.release();
    }
});

module.exports = router;
