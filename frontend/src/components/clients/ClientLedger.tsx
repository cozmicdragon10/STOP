import { useEffect, useState } from 'react';
import { useUnsavedForm } from '../../hooks/useUnsavedForm';
import { AlertCircle, Ban, HandCoins, Pencil, Plus, Printer, Undo2, X } from 'lucide-react';
import { printReceipt } from '../../utils/receipt';
import { adjustCashPayment, fetchPolyFeeOverride, forgiveClientDebt, getClientAttendance, getClientFinancials, recordCardPaymentAction, setClientCardPayments, submitCustomCharge, updateForgiveness } from '../../api';
import type { CardBlock, CardPaymentAction, CheckBlock, PaymentChangeResult, PolyFeeOverride } from '../../api';
import RecordFilterBar from './RecordFilterBar';
import CheckBlockPanel from './CheckBlockPanel';
import MonthHeader from './MonthHeader';
import { EMPTY_LEDGER_FILTERS, groupByMonth, sortedUnique, toggleInSet } from '../../utils/filters';
import { FORGIVEN_FEE_TYPE, LEDGER_TONES, PAYMENT_REVERSAL_TYPES, cardPaymentStatus, feesCharged, forgivenessProblem, formatMoney, ledgerBalanceChange, sessionFeeOf, signedMoney } from '../../utils/ledger';
import { formatBalance } from '../../utils/balance';
import { formatDisplayTime, localYmd } from '../../utils/dates';
import { useEmployeeLabel } from '../../hooks/useEmployeeLabel';
import { polyVoucherMax, slotSummary } from '../../utils/polygraph';
import { idText } from '../../utils/clients';
import { paymentMethodText, type PaymentMethod } from '../../utils/paymentMethods';
import { askConfirm } from '../../utils/confirm';

/* eslint-disable @typescript-eslint/no-explicit-any -- client, ledger, and slot rows are untyped throughout App */
export interface LedgerRefresh {
  // The client the change was made on (another client may be open by the time it finishes)
  clientId: number;
  // Balance and poly fee figures the change moved, for the client record
  changes: Record<string, unknown>;
  // Later ledger and attendance rows carry the new balance; a poly fee change can add or take back an override fill
  attendance: any[];
  financials: any[];
  polyOverride: PolyFeeOverride | null;
}

interface Props {
  client: any;
  role: string;
  userEmail: string;
  // The client's ledger, loaded by App with the account
  financials: any[];
  // A transaction to scroll to and highlight (opened from Admin > Transaction Lookup)
  highlightTransactionId?: number | null;
  // The slot this client is booked into, if any (poly fee changes can't return the vouchers it used)
  bookedSlot: any | null;
  canViewSlot: boolean;
  onViewSlot: (slotId: number) => void;
  onPaymentChanged: (refresh: LedgerRefresh) => void;
  onSuccess: (message: string) => void;
  // For reprinted payment receipts (pop-ups blocked)
  onError: (message: string) => void;
  // Card or check payments were blocked or allowed again (Business Administrators); the client record takes these fields
  onCardBlockChanged: (clientId: number, changes: CardBlock | CheckBlock) => void;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// forgive-change and forgive-undo correct a debt forgiveness (a wrong amount, or the wrong client)
type PaymentActionKind = 'adjust' | 'forgive-change' | 'forgive-undo' | CardPaymentAction;
const isForgiveAction = (kind: PaymentActionKind) => kind === 'forgive-change' || kind === 'forgive-undo';

const ACTION_TITLES: Record<PaymentActionKind, string> = { adjust: 'Adjust payment', 'forgive-change': 'Change the amount forgiven', 'forgive-undo': 'Undo this forgiveness: the client owes it again', refund: 'Refund', dispute: 'Dispute (owed again until won)', 'dispute-won': 'Dispute won: apply the payment again', 'dispute-lost': 'Dispute lost' };
const ACTION_SUBMIT_LABELS: Record<PaymentActionKind, string> = { adjust: 'Save Adjustment', 'forgive-change': 'Save Change', 'forgive-undo': 'Undo Forgiveness', refund: 'Record Refund', dispute: 'Record Dispute', 'dispute-won': 'Mark Won', 'dispute-lost': 'Mark Lost' };

// The Financial Ledger tab of a client's account: entries by month, and (Business Administrators) charging a custom fee,
// forgiving debt, and corrections to a payment: adjust a cash payment, or refund, dispute, and settle a dispute on a
// card payment
export default function ClientLedger({ client, role, userEmail, financials, highlightTransactionId, bookedSlot, canViewSlot, onViewSlot, onPaymentChanged, onSuccess, onError, onCardBlockChanged }: Props) {
  const employeeLabel = useEmployeeLabel();
  // Blocking card payments: the reason being typed; null when the form is closed
  const [blockReason, setBlockReason] = useState<string | null>(null);
  // Block Check Payments form open (CheckBlockPanel)
  const [checkBlockOpen, setCheckBlockOpen] = useState(false);
  const [blockSaving, setBlockSaving] = useState(false);
  // Recording a dispute also blocks card payments unless unchecked
  const [blockWithDispute, setBlockWithDispute] = useState(true);
  useUnsavedForm(!!blockReason?.trim());

  const changeCardBlock = async (blocked: boolean, reason: string) => {
    const clientid = client.clientid;
    setBlockSaving(true);
    try {
      const saved = await setClientCardPayments(clientid, blocked, reason);
      onCardBlockChanged(clientid, saved);
      setBlockReason(null);
      onSuccess(blocked
        ? `Credit card payments blocked for ${client.lastname}, ${client.firstname}. Only cash will be taken.`
        : `Credit card payments allowed again for ${client.lastname}, ${client.firstname}.`);
      return true;
    } catch (err) {
      onError(err instanceof Error && err.message ? err.message : 'Could not change card payments for this client.');
      return false;
    } finally {
      setBlockSaving(false);
    }
  };

  // Reprints the receipt for a past payment, marked as a copy: the amount as it stands now (after any adjustment), what
  // it went to, and the balance saved with it. Refunds and disputes on a card payment are noted under it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ledger rows are untyped throughout App
  const printPastPayment = (fin: any) => {
    const card = fin.paymentmethod === 'Credit Card' ? cardPaymentStatus(fin, financials) : null;
    const notes = [
      fin.comments,
      fin.adjustedon ? `Adjusted from ${formatMoney(Number(fin.originalamount))} on ${new Date(fin.adjustedon).toLocaleDateString()}.` : '',
      card && card.refunded > 0 ? `Refunded ${formatMoney(card.refunded)}.` : '',
      card && card.openDispute > 0 ? `${formatMoney(card.openDispute)} in dispute.` : '',
      card && card.kept < Number(fin.amount) ? `Kept ${formatMoney(card.kept)} of ${formatMoney(Number(fin.amount))}.` : '',
    ].filter(Boolean).join(' ');
    printReceipt({
      clientName: `${client.lastname}, ${client.firstname}`,
      docNumber: idText(client),
      amount: Number(fin.amount),
      // Payments saved before the method was recorded were all cash
      method: (fin.paymentmethod || 'Cash') as PaymentMethod,
      paymentSubtype: fin.paymentsubtype ?? null,
      paymentReference: fin.paymentreference ?? null,
      newBalance: fin.finalbalance === null || fin.finalbalance === undefined ? undefined : Number(fin.finalbalance),
      // A poly fee payment leaves the account balance as it was; any other payment lowered it by its amount
      balanceBefore: fin.finalbalance === null || fin.finalbalance === undefined ? undefined
        : Number(fin.finalbalance) + (fin.feetype === 'Poly Fee' ? 0 : Number(fin.amount)),
      transactionIds: [Number(fin.transactionid)],
      processedBy: fin.createdby || '',
      date: new Date(fin.date).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
      appliedTo: fin.feetype || undefined,
      notes,
      reprint: { currentBalance: Number(client.accountbalance) || 0, asOf: localYmd(fin.date) },
    }, onError);
  };
  const [filters, setFilters] = useState(EMPTY_LEDGER_FILTERS);  // Months (YYYY-MM) the user has collapsed
  const [collapsedMonths, setCollapsedMonths] = useState<Set<string>>(() => new Set());
  // Payment being corrected: a cash adjustment, or a refund or dispute step on a card payment
  const [paymentAction, setPaymentAction] = useState<{ id: number; kind: PaymentActionKind; amount: string; reason: string } | null>(null);
  const [paymentActionError, setPaymentActionError] = useState('');
  const [saving, setSaving] = useState(false);
  // Forgive Debt form (Business Administrators and DEV): owed is the balance it was opened with, sent so the server can
  // refuse if a payment or charge changed it meanwhile
  const [forgive, setForgive] = useState<{ amount: string; reason: string; owed: number } | null>(null);
  const [forgiveError, setForgiveError] = useState('');
  // Charge Fee form (Business Administrators): a one-off custom fee added to what the client owes
  const [charge, setCharge] = useState<{ amount: string; reason: string } | null>(null);
  const [chargeError, setChargeError] = useState('');
  // An adjustment, refund, dispute, forgive debt, or charge fee form is open
  useUnsavedForm(paymentAction !== null || forgive !== null || charge !== null);
  // Shown after a poly fee payment change when the client is already booked into a polygraph with vouchers
  const [scheduledPolyNotice, setScheduledPolyNotice] = useState<{ slotId: number; text: string } | null>(null);

  // Opened to one transaction: clear the filters and open its month so it shows, then scroll to it once it's drawn
  const highlightRow = highlightTransactionId ? financials.find(f => f.transactionid === highlightTransactionId) : undefined;
  const highlightMonth = highlightRow ? localYmd(highlightRow.date).slice(0, 7) : null;
  // Done once per highlighted row, while rendering (the ledger's rows load after the account opens)
  const [revealed, setRevealed] = useState<number | null>(null);
  if (highlightMonth && revealed !== highlightTransactionId) {
    setRevealed(highlightTransactionId ?? null);
    setFilters(f => ({ ...EMPTY_LEDGER_FILTERS, sort: f.sort }));
    setCollapsedMonths(prev => { const next = new Set(prev); next.delete(highlightMonth); return next; });
  }
  useEffect(() => {
    if (!highlightRow) return;
    const timer = window.setTimeout(() => {
      document.getElementById(`ledger-tx-${highlightTransactionId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
    return () => window.clearTimeout(timer);
  }, [highlightTransactionId, highlightRow]);

  const isAdmin = role === 'Business Administrator';
  const search = filters.search.trim().toLowerCase();
  const shown = financials.filter(f => {
    const day = localYmd(f.date);
    // A check-in's payment row also holds its fee, so it counts as a Charge too
    if (filters.type && f.type !== filters.type && !(filters.type === 'Charge' && sessionFeeOf(f) > 0)) return false;
    if (filters.feeType && f.feetype !== filters.feeType) return false;
    if (filters.method && f.paymentmethod !== filters.method) return false;
    if (filters.from && day < filters.from) return false;
    if (filters.to && day > filters.to) return false;
    if (search && ![f.comments, f.feetype, f.type, f.paymentmethod, Number(f.amount).toFixed(2)].some(v => String(v ?? '').toLowerCase().includes(search))) return false;
    return true;
  }).sort((a, b) => {
    if (filters.sort === 'amount-high') return Number(b.amount) - Number(a.amount);
    if (filters.sort === 'amount-low') return Number(a.amount) - Number(b.amount);
    const diff = new Date(a.date).getTime() - new Date(b.date).getTime();
    return filters.sort === 'oldest' ? diff : -diff;
  });

  const handlePaymentAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentAction) return;
    const { id, kind } = paymentAction;
    const reason = paymentAction.reason.trim();
    const amount = Number(paymentAction.amount);
    const needsAmount = kind === 'adjust' || kind === 'forgive-change' || kind === 'refund' || kind === 'dispute';
    // A payment can be adjusted down to $0 (nothing was really paid); the other amounts must be more than $0
    const amountOk = kind === 'adjust' ? paymentAction.amount.trim() !== '' && amount >= 0 : amount > 0;
    if ((needsAmount && !amountOk) || !reason) return;
    const clientid = client.clientid;
    // What the forgiveness row showed when the form opened (the server refuses if it was corrected meanwhile)
    const forgivenBefore = Number(financials.find(f => f.transactionid === id)?.amount ?? 0);
    setSaving(true);
    setPaymentActionError('');
    try {
      const res: Pick<PaymentChangeResult, 'newBalance'> & Partial<PaymentChangeResult> = kind === 'adjust'
        ? await adjustCashPayment(id, { amount, reason, user: userEmail })
        : kind === 'forgive-change' || kind === 'forgive-undo'
          ? await updateForgiveness(id, { amount: kind === 'forgive-undo' ? 0 : amount, reason, expectedAmount: forgivenBefore })
          : await recordCardPaymentAction(id, { action: kind, amount: needsAmount ? amount : undefined, reason, user: userEmail });
      const changes: Record<string, unknown> = { accountbalance: res.newBalance };
      if (res.polyFeePaid !== undefined) changes.polyfeepaid = res.polyFeePaid;
      if (res.polyFeeVoucher !== undefined) changes.polyfeevoucher = res.polyFeeVoucher;
      setPaymentAction(null);
      const what = {
        adjust: `Payment adjusted to ${formatMoney(amount)}.`,
        'forgive-change': `Forgiveness changed from ${formatMoney(forgivenBefore)} to ${formatMoney(amount)}.`,
        'forgive-undo': `Forgiveness of ${formatMoney(forgivenBefore)} undone; the client owes it again.`,
        refund: `Refund of ${formatMoney(amount)} recorded.`,
        dispute: `Dispute of ${formatMoney(amount)} recorded; the amount is owed again until the dispute is won.`,
        'dispute-won': 'Dispute marked won; the payment is applied again.',
        'dispute-lost': 'Dispute marked lost.',
      }[kind];
      onSuccess(`${what} Updated Balance: ${formatBalance(res.newBalance)}.`
        + (res.vouchersRemoved ? ` ${res.vouchersRemoved} poly fee voucher(s) removed.` : '')
        + (res.vouchersAdded ? ' Poly fee paid in full; vouchers filled.' : '')
        + (res.owedOnAccount ? ` ${formatMoney(res.owedOnAccount)} more than was paid on the poly fee is owed on the account.` : '')
        + (res.attendanceUpdated ? ' The check-in it was taken at and the Group Income Report were updated too.' : ''));
      // A disputed card payment usually means no more card payments from this client
      if (kind === 'dispute' && blockWithDispute && !client.cardpaymentsblocked) {
        const disputed = financials.find(f => f.transactionid === id);
        await changeCardBlock(true, `Card payment of ${formatMoney(Number(disputed?.amount ?? amount))}${disputed ? ` on ${new Date(disputed.date).toLocaleDateString()}` : ''} disputed. ${reason}`);
      }
      if (res.scheduledPolygraph) {
        const p = res.scheduledPolygraph;
        setScheduledPolyNotice({
          slotId: p.slotId,
          text: `This client already has a polygraph scheduled ${new Date(`${p.date}T00:00:00`).toLocaleDateString()}${p.time ? ` @ ${formatDisplayTime(p.time)}` : ''}${p.location ? ` (${p.location})` : ''} using poly fee vouchers. Changing the poly fee payment did not cancel it or return the vouchers.`,
        });
      }
      const [attendance, fin, poly] = await Promise.all([getClientAttendance(clientid), getClientFinancials(clientid), fetchPolyFeeOverride(clientid)]);
      onPaymentChanged({ clientId: clientid, changes, attendance, financials: fin, polyOverride: poly.override });
    } catch (err) {
      setPaymentActionError(err instanceof Error && err.message ? err.message : 'Could not save the change.');
    } finally {
      setSaving(false);
    }
  };

  // What the client owes now (stored balance, positive = owes)
  const owed = Math.max(0, Number(client.accountbalance) || 0);
  const handleForgive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forgive) return;
    const amount = Math.round(Number(forgive.amount) * 100) / 100;
    const problem = forgivenessProblem({ amount, reason: forgive.reason, owed: forgive.owed });
    if (problem) { setForgiveError(problem); return; }
    if (!(await askConfirm({ title: `Forgive ${formatMoney(amount)} of ${client.lastname}, ${client.firstname}'s debt?`, message: 'This can\'t be undone from the ledger.', confirmLabel: 'Forgive Debt', danger: true }))) return;
    const clientid = client.clientid;
    setSaving(true);
    setForgiveError('');
    try {
      const res = await forgiveClientDebt(clientid, { amount, reason: forgive.reason.trim(), expectedOwed: forgive.owed });
      setForgive(null);
      onSuccess(`${formatMoney(res.forgiven)} of debt forgiven. Updated Balance: ${formatBalance(res.newBalance)}.`);
      const [attendance, fin, poly] = await Promise.all([getClientAttendance(clientid), getClientFinancials(clientid), fetchPolyFeeOverride(clientid)]);
      onPaymentChanged({ clientId: clientid, changes: { accountbalance: res.newBalance }, attendance, financials: fin, polyOverride: poly.override });
    } catch (err) {
      setForgiveError(err instanceof Error && err.message ? err.message : 'Could not forgive the debt.');
    } finally {
      setSaving(false);
    }
  };

  const handleCharge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!charge) return;
    const amount = Math.round(Number(charge.amount) * 100) / 100;
    const reason = charge.reason.trim();
    if (!(amount > 0) || !reason) return;
    const clientid = client.clientid;
    setSaving(true);
    setChargeError('');
    try {
      const res = await submitCustomCharge({ client: clientid, amount, comments: reason, createdBy: userEmail });
      setCharge(null);
      onSuccess(`Custom fee of ${formatMoney(amount)} charged. Updated Balance: ${formatBalance(res.newBalance)}.`);
      const [attendance, fin, poly] = await Promise.all([getClientAttendance(clientid), getClientFinancials(clientid), fetchPolyFeeOverride(clientid)]);
      onPaymentChanged({ clientId: clientid, changes: { accountbalance: res.newBalance }, attendance, financials: fin, polyOverride: poly.override });
    } catch (err) {
      setChargeError(err instanceof Error && err.message ? err.message : 'Could not charge the fee.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Card payments: everyone sees a block; Business Administrators can set or lift it */}
      {client.cardpaymentsblocked ? (
        <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-3 text-sm text-amber-300 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-semibold"><Ban size={14} className="inline mr-1.5 -mt-0.5" />Credit card payments blocked: cash only</p>
            {client.cardblockreason && <p className="text-xs text-amber-200/80 mt-0.5">{client.cardblockreason}</p>}
            <p className="text-xs text-amber-200/60 mt-0.5">
              {client.cardblockedby ? `Blocked by ${employeeLabel(client.cardblockedby)}` : 'Blocked'}
              {client.cardblockedon ? ` on ${new Date(client.cardblockedon).toLocaleDateString()}` : ''}
            </p>
          </div>
          {isAdmin && (
            <button
              type="button"
              disabled={blockSaving}
              onClick={async () => {
                if (await askConfirm({ title: `Allow ${client.lastname}, ${client.firstname} to pay by credit card again?`, confirmLabel: 'Allow Cards' })) changeCardBlock(false, '');
              }}
              className="shrink-0 text-xs font-semibold px-3 py-1.5 rounded-lg border border-amber-500/40 hover:bg-amber-500/10 disabled:opacity-50"
            >
              Allow Card Payments
            </button>
          )}
        </div>
      ) : isAdmin && blockReason !== null && (
          <form
            onSubmit={e => { e.preventDefault(); if (blockReason.trim()) changeCardBlock(true, blockReason.trim()); }}
            className="bg-slate-950 border border-amber-500/40 rounded-xl p-3 space-y-2"
          >
            <p className="text-xs font-semibold text-amber-300">Block credit card payments</p>
            <p className="text-xs text-slate-400">The client will only be able to pay cash, on every payment screen, until a Business Administrator allows cards again. This is noted on the change log and case notes.</p>
            <input
              type="text"
              value={blockReason}
              onChange={e => setBlockReason(e.target.value)}
              placeholder="Reason, e.g. card payment of $180.00 on 11/4/2026 disputed"
              autoFocus
              required
              className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2 text-white text-sm"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBlockReason(null)} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-xs font-semibold">Cancel</button>
              <button type="submit" disabled={blockSaving || !blockReason.trim()} className="bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold">
                Block Card Payments
              </button>
            </div>
          </form>
      )}
      <CheckBlockPanel
        client={client} isAdmin={isAdmin} formOpen={checkBlockOpen} onFormClose={() => setCheckBlockOpen(false)}
        onChanged={onCardBlockChanged} onSuccess={onSuccess} onError={onError}
      />
      {scheduledPolyNotice && (
        <div className="bg-amber-500/10 border border-amber-500/40 rounded-xl p-3 text-sm text-amber-300 flex items-start justify-between gap-3">
          <p><AlertCircle size={15} className="inline mr-1.5 -mt-0.5" />{scheduledPolyNotice.text}</p>
          <div className="shrink-0 flex items-center gap-3">
            {canViewSlot && (
              <button type="button" onClick={() => onViewSlot(scheduledPolyNotice.slotId)} className="text-xs font-semibold underline hover:text-white">View Slot</button>
            )}
            <button type="button" onClick={() => setScheduledPolyNotice(null)} aria-label="Dismiss" className="hover:text-white"><X size={15} /></button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {/* One of Charge Fee and Forgive Debt is open at a time */}
        {isAdmin && forgive === null && charge === null && (
          <button
            type="button"
            onClick={() => { setCharge({ amount: '', reason: '' }); setChargeError(''); }}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 border bg-slate-800 border-slate-700 text-slate-300 hover:text-white"
          >
            <Plus size={13} /> Charge Fee
          </button>
        )}
        {isAdmin && owed > 0 && forgive === null && charge === null && (
          <button
            type="button"
            onClick={() => { setForgive({ amount: owed.toFixed(2), reason: '', owed }); setForgiveError(''); }}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 border bg-slate-800 border-slate-700 text-slate-300 hover:text-white"
          >
            <HandCoins size={13} /> Forgive Debt
          </button>
        )}
        {/* Open the block forms above; a block, once set, shows as a banner there instead */}
        {isAdmin && !client.cardpaymentsblocked && blockReason === null && (
          <button
            type="button"
            onClick={() => setBlockReason('')}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 border bg-slate-800 border-slate-700 text-slate-300 hover:text-amber-400"
          >
            <Ban size={13} /> Block Card Payments
          </button>
        )}
        {isAdmin && !client.checkpaymentsblocked && !checkBlockOpen && (
          <button
            type="button"
            onClick={() => setCheckBlockOpen(true)}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 border bg-slate-800 border-slate-700 text-slate-300 hover:text-amber-400"
          >
            <Ban size={13} /> Block Check Payments
          </button>
        )}
        <span className="ml-auto text-xs text-slate-500">
          {shown.length === financials.length ? `${financials.length} entries` : `Showing ${shown.length} of ${financials.length}`}
        </span>
      </div>
      {forgive && (() => {
        const amount = Number(forgive.amount) || 0;
        const after = forgive.owed - amount;
        return (
          <form onSubmit={handleForgive} className="bg-slate-950 border border-emerald-500/40 rounded-xl p-3 space-y-2">
            <p className="text-xs font-semibold text-emerald-300">Forgive debt</p>
            <p className="text-xs text-slate-400">
              Lowers what the client owes without recording a payment, so it doesn't count as money received on any report.
              It goes on the ledger, the change log and the system log with your name and the reason.
            </p>
            <div className="flex flex-wrap gap-2 items-start">
              <div className="relative w-36">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">$</span>
                <input
                  type="number" step="0.01" min="0.01" max={forgive.owed.toFixed(2)}
                  aria-label="Amount to forgive"
                  value={forgive.amount}
                  onKeyDown={e => { if (e.key === '-' || e.key === 'e' || e.key === 'E') e.preventDefault(); }}
                  onChange={e => setForgive(f => f && { ...f, amount: e.target.value.replace(/-/g, '') })}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg py-2 pl-7 pr-2 text-white text-sm"
                  required
                />
              </div>
              <input
                type="text"
                value={forgive.reason}
                onChange={e => setForgive(f => f && { ...f, reason: e.target.value })}
                placeholder="Reason, e.g. hardship approved by the director"
                aria-label="Reason"
                autoFocus
                required
                className="flex-1 min-w-48 bg-slate-900 border border-slate-700 rounded-lg p-2 text-white text-sm"
              />
            </div>
            <p className="text-xs text-slate-400">
              Owes {formatMoney(forgive.owed)} now
              {amount > 0 && amount <= forgive.owed + 0.005 && <> · balance after: <span className="font-semibold text-slate-200">{formatBalance(after)}</span></>}
              {amount > 0 && amount < forgive.owed - 0.005 && <> · <button type="button" onClick={() => setForgive(f => f && { ...f, amount: f.owed.toFixed(2) })} className="underline hover:text-white">forgive all</button></>}
            </p>
            {forgiveError && <p className="text-xs text-red-400">{forgiveError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => { setForgive(null); setForgiveError(''); }} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-xs font-semibold">Cancel</button>
              <button type="submit" disabled={saving || !forgive.reason.trim() || !(amount > 0)} className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold">
                Forgive {amount > 0 ? formatMoney(amount) : 'Debt'}
              </button>
            </div>
          </form>
        );
      })()}
      {charge && (() => {
        const amount = Number(charge.amount) || 0;
        const before = Number(client.accountbalance) || 0;
        return (
          <form onSubmit={handleCharge} className="bg-slate-950 border border-red-500/40 rounded-xl p-3 space-y-2">
            <p className="text-xs font-semibold text-red-300">Charge a custom fee</p>
            <p className="text-xs text-slate-400">
              Adds a one-off fee to what the client owes. It goes on the ledger as a Custom Fee with your name and the reason.
            </p>
            <div className="flex flex-wrap gap-2 items-start">
              <div className="relative w-36">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">$</span>
                <input
                  type="number" step="0.01" min="0.01"
                  aria-label="Fee amount"
                  placeholder="0.00"
                  value={charge.amount}
                  onKeyDown={e => { if (e.key === '-' || e.key === 'e' || e.key === 'E') e.preventDefault(); }}
                  onChange={e => setCharge(c => c && { ...c, amount: e.target.value.replace(/-/g, '') })}
                  autoFocus
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg py-2 pl-7 pr-2 text-white text-sm"
                  required
                />
              </div>
              <input
                type="text"
                value={charge.reason}
                onChange={e => setCharge(c => c && { ...c, reason: e.target.value })}
                placeholder="Reason for this fee"
                aria-label="Reason"
                required
                className="flex-1 min-w-48 bg-slate-900 border border-slate-700 rounded-lg p-2 text-white text-sm"
              />
            </div>
            <p className="text-xs text-slate-400">
              Balance now {formatBalance(before)}
              {amount > 0 && <> · balance after: <span className="font-semibold text-slate-200">{formatBalance(before + amount)}</span></>}
            </p>
            {chargeError && <p className="text-xs text-red-400">{chargeError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => { setCharge(null); setChargeError(''); }} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-xs font-semibold">Cancel</button>
              <button type="submit" disabled={saving || !charge.reason.trim() || !(amount > 0)} className="bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold">
                Charge {amount > 0 ? formatMoney(amount) : 'Fee'}
              </button>
            </div>
          </form>
        );
      })()}
      {<RecordFilterBar
        search={filters.search}
        onSearch={v => setFilters(f => ({ ...f, search: v }))}
        searchPlaceholder="Comments, fee type, amount..."
        selects={[
          { label: 'Type', value: filters.type, onChange: v => setFilters(f => ({ ...f, type: v })), allLabel: 'All Types', options: sortedUnique(financials.map(f => f.type)) },
          { label: 'Fee Type', value: filters.feeType, onChange: v => setFilters(f => ({ ...f, feeType: v })), allLabel: 'All Fee Types', options: sortedUnique(financials.map(f => f.feetype)) },
          { label: 'Method', value: filters.method, onChange: v => setFilters(f => ({ ...f, method: v })), allLabel: 'All Methods', options: sortedUnique(financials.map(f => f.paymentmethod)) },
        ]}
        from={filters.from}
        to={filters.to}
        onFrom={v => setFilters(f => ({ ...f, from: v }))}
        onTo={v => setFilters(f => ({ ...f, to: v }))}
        sort={filters.sort}
        onSort={v => setFilters(f => ({ ...f, sort: v }))}
        sortOptions={[
          { value: 'newest', label: 'Newest First' },
          { value: 'oldest', label: 'Oldest First' },
          { value: 'amount-high', label: 'Amount: High to Low' },
          { value: 'amount-low', label: 'Amount: Low to High' },
        ]}
        onClear={() => setFilters(f => ({ ...EMPTY_LEDGER_FILTERS, sort: f.sort }))}
      />}
      {shown.length === 0 && financials.length > 0 && (
        <p className="text-center text-slate-500 text-sm py-4">No ledger entries match these filters.</p>
      )}
      {groupByMonth(shown, filters.sort).map(month => {
        // Includes the fees of check-ins that took a payment (their one row is the payment)
        const charges = feesCharged(month.rows);
        // Net of refunds and disputes
        // Adjustments (a polygraph copay credited back) lower the balance but aren't money paid
        const payments = month.rows.filter(f => f.type !== 'Charge' && f.type !== 'Adjustment')
          .reduce((t, f) => t + (PAYMENT_REVERSAL_TYPES.includes(f.type) ? -1 : 1) * Number(f.amount || 0), 0);
        const collapsed = collapsedMonths.has(month.key);
        return (
          <div key={month.key} className="space-y-2">
            <MonthHeader label={month.label} count={month.rows.length} noun="entry" collapsed={collapsed} onToggle={() => setCollapsedMonths(prev => toggleInSet(prev, month.key))}>
              <span className="text-slate-500">Fees <span className={`font-semibold ${charges > 0 ? 'text-red-400' : 'text-slate-400'}`}>{charges > 0 ? '-' : ''}{signedMoney(charges)}</span></span>
              <span className="text-slate-500">Payments <span className={`font-semibold ${payments > 0 ? 'text-emerald-400' : 'text-slate-400'}`}>{payments > 0 ? '+' : ''}{signedMoney(payments)}</span></span>
            </MonthHeader>
            {!collapsed && month.rows.map(fin => {
              // Charges (fees) are red and refunds/disputes amber, both adding to what's owed; payments are green and take away from it
              const charge = fin.type === 'Charge';
              const reversal = PAYMENT_REVERSAL_TYPES.includes(fin.type);
              const minus = charge || reversal;
              const tone = charge ? LEDGER_TONES.charge : reversal ? LEDGER_TONES.reversal : LEDGER_TONES.payment;
              const forgiven = fin.type === 'Adjustment' && fin.feetype === FORGIVEN_FEE_TYPE;
              const undone = forgiven && Number(fin.amount) === 0;
              const badge = charge ? 'Fee' : fin.type === 'Payment' ? 'Payment' : undone ? 'Undone' : forgiven ? 'Forgiven' : fin.type;
              const isPoly = fin.feetype === 'Poly Fee';
              // Payments saved before the method was recorded were all cash
              // Cash and Other (check, money order, ...) payments are adjusted; card payments are refunded or disputed
              // Rows from the old system are its record, not money taken here: locked, and no receipt to reprint
              const oldSystem = Boolean(fin.imported);
              const canAdjust = isAdmin && !oldSystem && fin.type === 'Payment' && (!fin.paymentmethod || fin.paymentmethod === 'Cash' || fin.paymentmethod === 'Other');
              const card = fin.type === 'Payment' && fin.paymentmethod === 'Credit Card' ? cardPaymentStatus(fin, financials) : null;
              const disputeOpen = fin.disputestatus === 'Open';
              const action = paymentAction?.id === fin.transactionid ? paymentAction : null;
              const startAction = (kind: PaymentActionKind, amount: number) => {
                setPaymentAction({ id: fin.transactionid, kind, amount: amount > 0 ? amount.toFixed(2) : '', reason: '' });
                setPaymentActionError('');
                setBlockWithDispute(true);
              };
              const linkClass = 'inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white';
              const balance = ledgerBalanceChange(fin);
              // The fee charged at the check-in this payment was taken at
              const sessionFee = sessionFeeOf(fin);
              return (
                <div key={fin.transactionid} id={`ledger-tx-${fin.transactionid}`}
                  className={`bg-slate-950 border p-4 rounded-xl text-sm scroll-mt-24 ${fin.transactionid === highlightTransactionId ? 'border-amber-400 ring-2 ring-amber-400/60' : 'border-slate-800'}`}>
                  {fin.transactionid === highlightTransactionId && (
                    <p className="text-[0.625rem] uppercase tracking-wide font-semibold text-amber-400 mb-1">Transaction {fin.transactionid}</p>
                  )}
                  <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2">
                    <div>
                      <p className="font-semibold text-white">
                        {fin.feetype || fin.type}
                        <span className={`ml-2 align-middle text-[0.625rem] uppercase tracking-wide px-2 py-0.5 rounded border ${undone ? 'text-slate-400 bg-slate-800 border-slate-700' : tone.badge}`}>{badge}</span>
                        {oldSystem && (
                          <span className="ml-2 align-middle text-[0.625rem] uppercase tracking-wide bg-slate-800 text-slate-400 px-2 py-0.5 rounded" title="Imported from the previous system, which did not record the payment method. It can't be adjusted.">Old system</span>
                        )}
                        {!charge && fin.paymentmethod && (
                          <span className="ml-2 align-middle text-[0.625rem] uppercase tracking-wide bg-slate-800 text-slate-300 px-2 py-0.5 rounded">{paymentMethodText(fin.paymentmethod, fin.paymentsubtype, fin.paymentreference)}</span>
                        )}
                        {fin.disputestatus && (
                          <span className={`ml-2 align-middle text-[0.625rem] uppercase tracking-wide px-2 py-0.5 rounded border ${disputeOpen ? 'text-amber-400 bg-amber-500/10 border-amber-500/30' : fin.disputestatus === 'Won' ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30' : 'text-red-400 bg-red-500/10 border-red-500/30'}`}>Dispute {fin.disputestatus}</span>
                        )}
                      </p>
                      <p className="text-xs text-slate-400">{new Date(fin.date).toLocaleString()} — {fin.comments}</p>
                      {fin.adjustedon && (
                        <p className="text-xs text-amber-400 mt-1">
                          {undone ? `Undone (was ${formatMoney(Number(fin.originalamount))}) by` : `${forgiven ? 'Forgiven amount changed' : 'Adjusted'} from ${formatMoney(Number(fin.originalamount))} by`} {employeeLabel(fin.adjustedby)} on {new Date(fin.adjustedon).toLocaleDateString()}{fin.adjustmentreason ? `: ${fin.adjustmentreason}` : ''}
                        </p>
                      )}
                      {card && card.kept < Number(fin.amount) && (
                        <p className="text-xs text-amber-400 mt-1">
                          {card.refunded > 0 && <>Refunded {formatMoney(card.refunded)}. </>}
                          {card.openDispute > 0 && <>{formatMoney(card.openDispute)} in dispute. </>}
                          Kept {formatMoney(card.kept)} of {formatMoney(Number(fin.amount))}.
                        </p>
                      )}
                    </div>
                    <div className="sm:text-right sm:shrink-0 sm:pl-4">
                      {sessionFee > 0 && (
                        <p className={`font-bold ${LEDGER_TONES.charge.text}`}>-${sessionFee.toFixed(2)} <span className="text-xs font-normal text-slate-400">fee charged</span></p>
                      )}
                      <p className={`font-bold ${tone.text}`}>{minus ? '-' : '+'}${Number(fin.amount).toFixed(2)}{sessionFee > 0 && <span className="text-xs font-normal text-slate-400"> paid</span>}</p>
                      {balance && (
                        <p className={`text-xs mt-1 ${balance.after < 0 ? 'text-red-400' : 'text-slate-400'}`}>
                          {/* The old system's balances don't always add up entry to entry, so only its balance after is shown */}
                          {oldSystem ? <>Balance after: {signedMoney(balance.after)}</>
                            : balance.changesBalance ? <>Balance {signedMoney(balance.before)} → {signedMoney(balance.after)}</> : <>Balance unchanged: {signedMoney(balance.after)}</>}
                        </p>
                      )}
                      {!action && (
                        <div className="mt-1 flex sm:justify-end gap-3">
                          {fin.type === 'Payment' && !oldSystem && (
                            <button type="button" onClick={() => printPastPayment(fin)} className={linkClass} title="Print a copy of the receipt for this payment">
                              <Printer size={12} /> Print Receipt
                            </button>
                          )}
                          {canAdjust && <button type="button" onClick={() => startAction('adjust', Number(fin.amount))} className={linkClass}><Pencil size={12} /> Adjust</button>}
                          {isAdmin && forgiven && (
                            <>
                              <button type="button" onClick={() => startAction('forgive-change', Number(fin.amount))} className={linkClass} title="Change the amount forgiven">
                                <Pencil size={12} /> {undone ? 'Forgive Again' : 'Change'}
                              </button>
                              {!undone && (
                                <button type="button" onClick={() => startAction('forgive-undo', 0)} className={linkClass} title="Undo, e.g. it was put on the wrong client">
                                  <Undo2 size={12} /> Undo
                                </button>
                              )}
                            </>
                          )}
                          {isAdmin && card && !disputeOpen && card.kept > 0 && (
                            <>
                              <button type="button" onClick={() => startAction('refund', card.kept)} className={linkClass}>Refund</button>
                              <button type="button" onClick={() => startAction('dispute', card.kept)} className={linkClass}>Dispute</button>
                            </>
                          )}
                          {isAdmin && card && disputeOpen && (
                            <>
                              <button type="button" onClick={() => startAction('dispute-won', 0)} className={linkClass}>Dispute Won</button>
                              <button type="button" onClick={() => startAction('dispute-lost', 0)} className={linkClass}>Dispute Lost</button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  {action && (() => {
                    const forgiveAction = isForgiveAction(action.kind);
                    const needsAmount = action.kind === 'adjust' || action.kind === 'forgive-change' || action.kind === 'refund' || action.kind === 'dispute';
                    const entered = Number(action.amount) || 0;
                    // A forgiveness can grow only by what the client still owes (never into credit)
                    const max = action.kind === 'adjust' ? Infinity
                      : action.kind === 'forgive-change' ? Number(fin.amount) + owed
                      : card?.kept ?? 0;
                    // Change to what was paid (or forgiven) on this row: positive means the client owes less
                    const paidChange = action.kind === 'adjust' || action.kind === 'forgive-change' ? entered - Number(fin.amount)
                      : action.kind === 'forgive-undo' ? -Number(fin.amount)
                      : action.kind === 'dispute-won' ? (card?.openDispute ?? 0)
                      : action.kind === 'dispute-lost' ? 0
                      : -entered;
                    const amountOk = !needsAmount || ((action.kind === 'adjust' ? action.amount.trim() !== '' && entered >= 0 : entered > 0) && entered <= max + 0.005
                      && ((action.kind !== 'adjust' && action.kind !== 'forgive-change') || Math.abs(paidChange) >= 0.005));
                    let preview: React.ReactNode = null;
                    if (action.kind === 'dispute-lost') {
                      preview = <>The disputed {formatMoney(card?.openDispute ?? 0)} stays owed{isPoly ? ' on the poly fee' : ''}.</>;
                    } else if (Math.abs(paidChange) >= 0.005 && isPoly) {
                      const fee = Number(client.polyfee || 0);
                      const paidBefore = Number(client.polyfeepaid || 0);
                      // Poly fee paid stops at $0; the rest is owed on the account (the server splits it the same way)
                      const polyChange = paidChange < 0 ? Math.max(paidChange, -Math.max(paidBefore, 0)) : paidChange;
                      const owedOnAccount = Math.round((polyChange - paidChange) * 100) / 100;
                      const paidAfter = paidBefore + polyChange;
                      const wasFull = fee > 0 && paidBefore >= fee;
                      const isFull = fee > 0 && paidAfter >= fee;
                      preview = <>
                        Poly fee paid {formatMoney(paidBefore)} → {formatMoney(paidAfter)} of {formatMoney(fee)}.
                        {wasFull && !isFull && <span className="text-amber-400"> No longer paid in full: the vouchers that paying in full added are removed.</span>}
                        {!wasFull && isFull && <span className="text-emerald-400"> Paid in full: vouchers fill to {polyVoucherMax(client.phase)}.</span>}
                        {owedOnAccount > 0 && (
                          <span className="text-amber-400"> {formatMoney(owedOnAccount)} more than was paid on the poly fee is owed on the account: balance {formatBalance(client.accountbalance)} → {formatBalance(Number(client.accountbalance || 0) + owedOnAccount)}.</span>
                        )}
                      </>;
                    } else if (Math.abs(paidChange) >= 0.005) {
                      const newBalance = Number(client.accountbalance || 0) - paidChange;
                      preview = <>
                        Balance {formatBalance(client.accountbalance)} → {formatBalance(newBalance)}.
                        {action.kind === 'adjust' || forgiveAction ? ' Later ledger and attendance balances move by the same amount.' : ['Group Fee', 'Assessment Fee', 'Individual Fee'].includes(fin.feetype) ? ' The check-in it was taken at and the Group Income Report are updated too.' : ''}
                      </>;
                    }
                    return (
                      <form onSubmit={handlePaymentAction} className="mt-3 pt-3 border-t border-slate-800 space-y-2">
                        <p className="text-xs font-semibold text-slate-300">{ACTION_TITLES[action.kind]}</p>
                        <div className="flex flex-wrap gap-2">
                          {needsAmount && (
                            <div className="relative w-36">
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">$</span>
                              <input
                                type="number"
                                step="0.01"
                                min={action.kind === 'adjust' ? '0' : '0.01'}
                                max={Number.isFinite(max) ? max : undefined}
                                value={action.amount}
                                onKeyDown={(e) => { if (e.key === '-' || e.key === 'e' || e.key === 'E') e.preventDefault(); }}
                                onChange={(e) => setPaymentAction({ ...action, amount: e.target.value.replace(/-/g, '') })}
                                aria-label={action.kind === 'adjust' ? 'Correct payment amount' : action.kind === 'forgive-change' ? 'Correct amount forgiven' : 'Amount'}
                                autoFocus
                                required
                                className="w-full bg-slate-900 border border-slate-700 rounded-lg py-2 pl-7 pr-3 text-white text-sm"
                              />
                            </div>
                          )}
                          <input
                            type="text"
                            value={action.reason}
                            onChange={(e) => setPaymentAction({ ...action, reason: e.target.value })}
                            placeholder="Reason…"
                            autoFocus={!needsAmount}
                            required
                            className="flex-1 min-w-[12rem] bg-slate-900 border border-slate-700 rounded-lg p-2 text-white text-sm"
                          />
                        </div>
                        {needsAmount && Number.isFinite(max) && <p className="text-xs text-slate-500">Up to {formatMoney(max)} ({action.kind === 'forgive-change' ? 'this forgiveness plus what the client still owes' : "what's left of this payment"}).</p>}
                        {action.kind === 'forgive-undo' && <p className="text-xs text-slate-400">Use this if it was the wrong client or shouldn't have been forgiven. If it belongs on another client, forgive it on that client's ledger next.</p>}
                        {preview && <p className="text-xs text-slate-400">{preview}</p>}
                        {/* Booking the polygraph already used the vouchers, so changing this payment can't take them back */}
                        {isPoly && action.kind !== 'dispute-lost' && bookedSlot && (
                          <div className="bg-amber-500/10 border border-amber-500/40 rounded-lg p-2.5 text-xs text-amber-300 flex items-start justify-between gap-3">
                            <p>
                              <AlertCircle size={13} className="inline mr-1 -mt-0.5" />
                              This client already has a polygraph scheduled ({slotSummary(bookedSlot)}) using poly fee vouchers.
                              Changing this payment won't cancel it or return those vouchers.
                            </p>
                            {canViewSlot && (
                              <button type="button" onClick={() => onViewSlot(bookedSlot.slotid)} className="shrink-0 underline hover:text-white">View Slot</button>
                            )}
                          </div>
                        )}
                        {action.kind === 'dispute' && !client.cardpaymentsblocked && (
                          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                            <input type="checkbox" checked={blockWithDispute} onChange={e => setBlockWithDispute(e.target.checked)} className="accent-amber-500" />
                            Also block credit card payments for this client (cash only from now on)
                          </label>
                        )}
                        {paymentActionError && <p className="text-xs text-red-400">{paymentActionError}</p>}
                        <div className="flex justify-end gap-2">
                          <button type="button" onClick={() => { setPaymentAction(null); setPaymentActionError(''); }} className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg text-xs font-semibold">Cancel</button>
                          <button
                            type="submit"
                            disabled={saving || !amountOk || !action.reason.trim()}
                            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold"
                          >
                            {ACTION_SUBMIT_LABELS[action.kind]}
                          </button>
                        </div>
                      </form>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
