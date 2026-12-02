// Rules for an assessment being worked on (routes/sessions.js). An assessment is scheduled (an open session), then begun:
// the payment for its fee and any past due balance is taken first, and the attendance is recorded on the begin date, In
// Progress. The counselor adds notes while it stays open (days or weeks: more sessions, waiting on results or other
// providers), then completes it. There is no refund once it is begun. Mirrors frontend/src/utils/assessmentWork.ts.

// Roles (as the session reads them: a DEV account is a Business Administrator) that see and work on every assessment
const ASSESSMENT_ADMIN_ROLES = ['Business Administrator', 'Office Admin'];
// Roles that add notes to an assessment and complete it
const ASSESSMENT_WORK_ROLES = ['Counselor', ...ASSESSMENT_ADMIN_ROLES];
// Kinds of assessment that need a second box checked to complete: intake paperwork, or the reinstatement contract
const PAPERWORK_KINDS = ['BIP Intake', 'BIP Reinstate'];

const NOTE_MAX = 4000;

const sameName =(a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const cents = (n) => Math.round(Number(n || 0) * 100) / 100;

// Admins work on every assessment; a counselor on the ones they are the counselor (Provider) on
const worksOnAssessment = (viewer, row) => {
    if (!viewer || !ASSESSMENT_WORK_ROLES.includes(viewer.role)) return false;
    if (ASSESSMENT_ADMIN_ROLES.includes(viewer.role)) return true;
    return !!viewer.displayname && sameName(row?.provider, viewer.displayname);
};

// A Business Administrator can begin an assessment without paying its fee up front when one of these will pay for it.
// The fee is still charged to the client's account; only any past due balance has to be paid first.
const FUNDING_SOURCES = ['DHS Voucher', 'Invoice'];
const FUNDING_ROLE = 'Business Administrator';

// What has to be paid to begin: the fee and any past due balance (stored sign: positive = owes), less any credit.
// With a funding source the fee goes on the account unpaid, so only the past due balance is due. maxOwed: a Max Debt Override lets
// the client begin owing up to that much afterwards.
const amountDueToBegin = (balance, fee, fundedBy = null, maxOwed = 0) =>
    Math.max(0, cents(Number(balance || 0) + (fundedBy ? 0 : Number(fee || 0)) - Math.max(0, Number(maxOwed) || 0)));

// Why the payment can't begin the assessment, or null
const beginPaymentProblem = ({ balance, fee, payment, paymentConfirmed, fundedBy = null, maxOwed = 0, clientName = 'The client', typeName = 'assessment' }) => {
    const due = amountDueToBegin(balance, fee, fundedBy, maxOwed);
    if (cents(payment) + 0.005 < due) {
        const limit = Number(maxOwed) > 0 ? ` Their Max Debt Override lets them owe up to $${Number(maxOwed).toFixed(2)} after it begins.` : '';
        return (fundedBy
            ? `${clientName} needs to pay $${due.toFixed(2)} of the past due balance before the assessment can begin. The ${fundedBy} pays only for the ${typeName}.`
            : `${clientName} needs to pay $${due.toFixed(2)} (the ${typeName}${Number(balance || 0) > 0 ? ' and the past due balance' : ''}) before the assessment can begin.`) + limit;
    }
    // Nothing to collect (credit, a DHS voucher or invoice, or a Max Debt Override covers it): no payment box
    if (paymentConfirmed !== true && due > 0) return 'Check off that the payment was received.';
    return null;
};

// Why the assessment can't begin on a DHS voucher or invoice, or null (none chosen is fine)
const fundingProblem = ({ fundedBy, fundingNote, role }) => {
    if (!fundedBy) return null;
    if (!FUNDING_SOURCES.includes(fundedBy)) return `Choose ${FUNDING_SOURCES.join(' or ')}.`;
    if (role !== FUNDING_ROLE) return 'Only a Business Administrator can begin an assessment on a DHS voucher or invoice.';
    if (!String(fundingNote || '').trim()) return `Enter a note about the ${fundedBy} (for example its number and who approved it).`;
    if (String(fundingNote).trim().length > NOTE_MAX) return `Notes can be up to ${NOTE_MAX} characters.`;
    return null;
};

const paperworkLabel = (kind) => (kind === 'BIP Reinstate' ? 'BIP Reinstatement Contract signed' : 'Intake paperwork completed');

// Why the assessment can't be completed, or null
const completeProblem = ({ kind, paperworkCompleted }) => {
    if (PAPERWORK_KINDS.includes(kind) && paperworkCompleted !== true) {
        return kind === 'BIP Reinstate' ? 'Check off that the BIP Reinstatement Contract is signed.' : 'Check off that the intake paperwork is completed.';
    }
    return null;
};

const noteProblem = (text) => {
    const t = String(text || '').trim();
    if (!t) return 'Type the note first.';
    if (t.length > NOTE_MAX) return `Notes can be up to ${NOTE_MAX} characters.`;
    return null;
};

// A note on an assessment can be changed by its author or an administrator (who also has to work on the assessment)
const editsAssessmentNote = (viewer, noteAuthor) =>
    !!viewer && (ASSESSMENT_ADMIN_ROLES.includes(viewer.role) || sameName(viewer.employeeemail, noteAuthor));

// Why the counselor or type can't be changed to these, or null. A completed assessment changed to a BIP intake or
// reinstate of another kind needs that kind's paperwork checked off, since completing it is what clears BIP check-in.
const changeDetailsProblem = ({ status, oldKind, newKind, paperworkCompleted, provider }) => {
    if (!String(provider || '').trim()) return 'Choose the counselor.';
    if (status === 'Completed' && newKind !== oldKind && PAPERWORK_KINDS.includes(newKind) && paperworkCompleted !== true) {
        return `Check off: ${paperworkLabel(newKind)}.`;
    }
    return null;
};

// Why a completed assessment can't be reopened, or null
const reopenProblem = ({ status, reason }) => {
    if (status !== 'Completed') return 'This assessment is not completed.';
    if (!String(reason || '').trim()) return 'Enter why the assessment is being reopened.';
    if (String(reason).trim().length > NOTE_MAX) return `Notes can be up to ${NOTE_MAX} characters.`;
    return null;
};

module.exports = {
    ASSESSMENT_ADMIN_ROLES, ASSESSMENT_WORK_ROLES, PAPERWORK_KINDS, NOTE_MAX, FUNDING_SOURCES, FUNDING_ROLE,
    worksOnAssessment, amountDueToBegin, beginPaymentProblem, fundingProblem, paperworkLabel, completeProblem, noteProblem,
    editsAssessmentNote, changeDetailsProblem, reopenProblem,
};
