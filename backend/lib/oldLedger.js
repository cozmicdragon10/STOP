// Ledger rows for the old system's money (import/importLedger.js): each imported check-in's fee and payment, and the old
// system's account-only entries (payments with no check-in, which the attendance import turned into case notes).
//
// Amounts are as the old system recorded them (the same ones the imported attendance shows), and the balance on the
// entry's last row is the old system's balance after it. The old system's arithmetic doesn't always add up from one entry
// to the next (edits, polygraph money in the paid amount), so the ledger shows these rows' balance after, not before.
//
// Rows follow the app's own: a check-in that took a payment has one row, its payment (the ledger shows the check-in's
// fee beside it, SESSION_FEE_SQL in lib/sql.js); one with no payment has a Charge row for its fee. Negative amounts in the
// old data become a Refund (money paid back) or an Adjustment (a fee taken off), which move the balance the right way.

const cents = (n) => Math.round(Number(n || 0) * 100) / 100;
const money = (n) => `$${Math.abs(cents(n)).toFixed(2)}`;
const FROM_OLD = 'From the old system.';
const CHECK_IN_FEE_TYPES = { Group: 'Group Fee', Assessment: 'Assessment Fee', Individual: 'Individual Fee' };
const OLD_CREDIT_FEE_TYPE = 'Old System Credit';
const OLD_ACCOUNT_FEE_TYPE = 'Old System Fee';

// How a row moves what the client owes (stored sign: positive = owes)
const effectOf = (row) => (row.type === 'Charge' || row.type === 'Refund' ? row.amount : -row.amount) + (row.sessionFee || 0);

// Gives each row its balance after, working back from the entry's final balance (finalOwed, stored sign)
const withBalances = (rows, finalOwed) => {
    let after = cents(finalOwed);
    for (let i = rows.length - 1; i >= 0; i--) {
        rows[i].finalBalance = after;
        after = cents(after - effectOf(rows[i]));
    }
    return rows.map(({ sessionFee: _sessionFee, ...row }) => row);
};

/**
 * Rows for one imported check-in, oldest first: { type, amount, feeType, finalBalance, comments }.
 * @param {{ type: string, day: string, fee: number, paid: number, finalOwed: number }} p  type: Group, Assessment or
 *   Individual; day: YYYY-MM-DD; finalOwed: the attendance's balance after (AccountTotal, stored sign)
 */
const checkInRows = ({ type, day, fee, paid, finalOwed }) => {
    fee = cents(fee); paid = cents(paid);
    const feeType = CHECK_IN_FEE_TYPES[type] || `${type} Fee`;
    const paymentText = `Payment applied during ${type} session on ${day}. ${FROM_OLD}`;
    const rows = [];
    if (paid > 0 && fee > 0) {
        rows.push({ type: 'Payment', amount: paid, feeType, comments: paymentText, sessionFee: fee });
    } else {
        if (fee > 0) rows.push({ type: 'Charge', amount: fee, feeType, comments: `${type} fee assessed on ${day}. ${FROM_OLD}` });
        if (fee < 0) rows.push({ type: 'Adjustment', amount: -fee, feeType: OLD_CREDIT_FEE_TYPE, comments: `${type} on ${day}: ${money(fee)} taken off the fee. ${FROM_OLD}` });
        if (paid > 0) rows.push({ type: 'Payment', amount: paid, feeType, comments: paymentText });
    }
    if (paid < 0) rows.push({ type: 'Refund', amount: -paid, feeType, comments: `${type} on ${day}: ${money(paid)} paid back. ${FROM_OLD}` });
    return withBalances(rows, finalOwed);
};

/**
 * Rows for one old account-only entry (no check-in), oldest first. comment: the old entry's text.
 * @param {{ fee: number, paid: number, finalOwed: number, comment?: string|null }} p
 */
const accountRows = ({ fee, paid, finalOwed, comment }) => {
    fee = cents(fee); paid = cents(paid);
    const text = `Old system account entry${comment ? `: ${comment}` : '.'}`;
    const rows = [];
    if (fee > 0) rows.push({ type: 'Charge', amount: fee, feeType: OLD_ACCOUNT_FEE_TYPE, comments: text });
    if (fee < 0) rows.push({ type: 'Adjustment', amount: -fee, feeType: OLD_CREDIT_FEE_TYPE, comments: text });
    if (paid > 0) rows.push({ type: 'Payment', amount: paid, feeType: 'Account Payment', comments: text });
    if (paid < 0) rows.push({ type: 'Refund', amount: -paid, feeType: 'Account Payment', comments: `${text} (${money(paid)} paid back)` });
    return withBalances(rows, finalOwed);
};

// Which old ClientAttendance entries are check-ins. The old table also held call-ins and account entries (charges,
// payments, workbook fees, corrections), which aren't attendance here. The attendance import, the ledger import and
// import/fixAccountAttendance.js all decide with these.
const isCallIn = (comment) => !!comment && /^call[\s-]*in\b/i.test(comment);
// Old groups named "Account", "Accounts - AR", "Account - CP" ... were where staff entered account changes
const isAccountGroupName = (name) => !!name && /^accounts?\b/i.test(name.trim());
/**
 * True for an old entry that belongs on the Financial Ledger (and in a case note), not in attendance: one with no group
 * (old group 0), one in an old Account group, or one whose comment starts "ACCOUNT", whatever its fee.
 * @param {{ comment?: string|null, oldGroup: number, oldGroupName?: string|null }} p
 */
const isAccountEntry = ({ comment, oldGroup, oldGroupName }) =>
    !isCallIn(comment) && (!oldGroup || isAccountGroupName(oldGroupName) || (!!comment && /^account\b/i.test(comment)));

// Case note category for the old account entries that the first import showed as attendance (those under a group, other
// than an "ACCOUNT" entry with no fee): internal to the office, so left off the monthly PO reports. The other account
// entries stay Admin notes, as they were imported.
const OLD_SYSTEM_NOTE_CATEGORY = 'Old System Internal';
/** The case note category for an old account entry (one isAccountEntry accepts). */
const accountNoteCategory = ({ comment, oldGroup, fee }) =>
    oldGroup && !(!!comment && /^account\b/i.test(comment) && !fee) ? OLD_SYSTEM_NOTE_CATEGORY : 'Admin';

/** The case note an old account entry becomes: its amounts, then its text. Null when there is nothing to say. */
const accountNoteText = ({ fee = 0, paid = 0, poly = 0, comment }) => {
    const amounts = [fee ? `${money(fee)} ${fee > 0 ? 'charged' : 'taken off'}` : '',
        paid ? `${money(paid)} ${paid > 0 ? 'paid' : 'paid back'}` : '', poly ? `${money(poly)} poly` : '']
        .filter(Boolean).join(', ');
    if (!comment && !amounts) return null;
    return `[Old system account entry]${amounts ? ` ${amounts}.` : ''} ${comment || ''}`.trim();
};

module.exports = {
    checkInRows, accountRows, isCallIn, isAccountGroupName, isAccountEntry, accountNoteText,
    accountNoteCategory, OLD_SYSTEM_NOTE_CATEGORY, OLD_CREDIT_FEE_TYPE, OLD_ACCOUNT_FEE_TYPE, FROM_OLD,
};
