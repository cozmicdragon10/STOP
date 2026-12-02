import { Fragment, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Settings, X } from 'lucide-react';
import { EditConflictError, getFederalUnitCodes, updateClient } from '../../api';
import type { ClientNote, FederalUnitCode, SupervisingAgent } from '../../api';
import BusPassDialog from './BusPassDialog';
import AgentPicker from '../agents/AgentPicker';
import { todayLocal } from '../../hooks/useGroupCheckIn';
import {
  BUS_PASS_MAX, CHAPERON_PHASES, CLIENT_FIELD_OPTIONS, EDITABLE_PROGRAM_STATUSES, FEDERAL_PROGRAM_TYPES, GROUP_TYPES_BY_PROGRAM, POLY_PROGRAM_TYPES, PRETRIAL_PROGRAM_TYPES, SO_ATTENDANCE_LIMIT_MONTHS, SO_PROGRAM_TYPES,
  STATE_FEE_PROGRAM_TYPES, copayFieldsFor, copayText, formatPhase, phaseLabel, isAttendanceOverdue, isIndividualGroup, isWholeNumber, idText, ID_TYPES, REFERRAL_TYPES, referredByText } from '../../utils/clients';
import { SO_PHASES, SO_TREATMENT_FEES, standardTreatmentFee } from '../../utils/soPhases';
import { balanceColor, formatBalanceLabeled, toDisplayBalance } from '../../utils/balance';
import { ageFromBirthDate, toLocalDay } from '../../utils/dates';
import { polyVoucherMax, takesPolygraphs } from '../../utils/polygraph';
import { UNIT_FIELDS, editPayload, rebaseOrigins, recordOrigins, sameFieldValue } from '../../utils/clientEdits';
import { joinGroupFee } from '../../utils/groupAssignment';
import ScrollLock from '../ScrollLock';

/* eslint-disable @typescript-eslint/no-explicit-any -- client and group rows are untyped throughout App */
interface Props {
  client: any;
  // A discharged client's program status is locked; only the Activate button changes it
  discharged: boolean;
  groups: any[];
  directoryAgents: SupervisingAgent[];
  // Active counselors' display names, for the Assessor choice
  counselors: string[];
  // The poly fee total belongs to an active poly fee override and is changed there
  polyOverrideActive: boolean;
  userEmail: string;
  // An error from loading the account (shown with this form's own errors)
  loadError: string;
  onDismissLoadError: () => void;
  // Where the Edit Info, Cancel, and Save Changes buttons go: the account header, with Make Payment and Discharge
  actionsSlot: HTMLElement | null;
  // Tells App whether there are unsaved changes, so it can ask before leaving the form
  onDirtyChange: (dirty: boolean) => void;
  // App wants to leave; shows the save or discard prompt. onLeaveResolved(true) goes ahead, false stays here.
  leaveRequested: boolean;
  onLeaveResolved: (leave: boolean) => void;
  // Saved; previousProgramType lets App ask about a BIP intake when the client was just moved to BIP
  onSaved: (saved: any, previousProgramType: string | null) => void;
  // A save was refused because someone else changed the client: their current row, to show in place of the old one
  onRefreshed: (current: any) => void;
  // Only Business Administrators change the balance, fees, vouchers and poly fee here (the server enforces it). Others
  // see them read-only; the treatment fee still follows the price list when they change the program or phase.
  canEditMoney: boolean;
  // A Polygrapher's view: read-only, without the money and billing fields
  limited: boolean;
  // A bus pass was granted: the client's new count and the Bus Pass note it added
  onBusPassGranted: (busPasses: number, note: ClientNote) => void;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const PERSONAL_FIELDS = [
  { label: 'First Name', field: 'firstname' },
  { label: 'Last Name', field: 'lastname' },
  { label: 'Middle Name', field: 'middlename' },
  { label: 'ID #', field: 'docnumber' },
  { label: 'Date of Birth', field: 'dateofbirth' },
  { label: 'Sex', field: 'sex' },
  { label: 'Race', field: 'race' },
  { label: 'Supervising Agent', field: 'supervisingagent' },
  { label: 'Referred By', field: 'referredby' },
  { label: 'Program Status', field: 'programstatus' },
  { label: 'Program Start Date', field: 'programstartdate' },
  { label: 'Last Date Attended', field: 'lastdateattended' },
];
const CONTACT_FIELDS = [
  { label: 'Address', field: 'address' },
  { label: 'City', field: 'city' },
  { label: 'County', field: 'county' },
  { label: 'State', field: 'state' },
  { label: 'Zip', field: 'zip' },
  { label: 'Main Phone', field: 'mainphone' },
  { label: 'Alt Phone', field: 'altphone' },
  { label: 'Emergency Contact', field: 'emergencycontact' },
  { label: 'Emergency Contact Phone', field: 'emergencycontactphone' },
];
const ACCOUNT_FIELDS: { label: string; field: string; prefix: string; step?: string; min?: number; max?: number }[] = [
  { label: 'Treatment Fee', field: 'treatmentfee', prefix: '$' },
  { label: 'Account Balance', field: 'accountbalance', prefix: '$' },
  { label: 'Vouchers', field: 'vouchers', prefix: '' },
  // max is the client's full set for their phase (polyVoucherMax), filled in where the field is shown
  { label: 'Poly Fee Voucher', field: 'polyfeevoucher', prefix: '', step: '1', min: 0 },
];
const isDateField = (field: string) => field.includes('date') || field.includes('Date');
const inputClass = 'w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-sm';

// The Information tab's details: Personal, Contact, and Program & Account sections, shown read-only until Edit Info.
// While editing, only the changed fields are kept, laid over the current client, so a status change made meanwhile
// (Discharge / Activate) still shows and is saved.
export default function ClientInfoForm({ client, discharged, groups, directoryAgents, counselors, polyOverrideActive, userEmail, loadError, onDismissLoadError, actionsSlot, onDirtyChange, leaveRequested, onLeaveResolved, onSaved, onRefreshed, canEditMoney, limited, onBusPassGranted }: Props) {
  const [busPassOpen, setBusPassOpen] = useState(false);
  // Federal billing codes (Admin > Billing Federal Units); each client program shows the codes it tracks
  const [unitCodes, setUnitCodes] = useState<FederalUnitCode[]>([]);
  useEffect(() => {
    getFederalUnitCodes().then(setUnitCodes).catch(() => setUnitCodes([]));
  }, []);
  // null while not editing; otherwise the fields changed so far. Federal units hold only the codes that were changed.
  const [edits, setEdits] = useState<Record<string, any> | null>(null); // eslint-disable-line @typescript-eslint/no-explicit-any
  // Each changed field's value before this edit touched it; sent with the save so a change someone else made to the
  // same field meanwhile is caught instead of replaced (utils/clientEdits.ts)
  const [origins, setOrigins] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const editing = edits !== null;
  const startEditing = () => { setOrigins({}); setEdits({}); };
  const form = {
    ...client, ...(edits ?? {}),
    // Units not changed in this edit show their current count
    ...Object.fromEntries(UNIT_FIELDS.filter(f => edits?.[f]).map(f => [f, { ...(client[f] ?? {}), ...edits![f] }])),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const update = (changes: (f: any) => Record<string, any>) => {
    setOrigins(o => recordOrigins(o, client, Object.keys(changes(form))));
    setEdits(prev => ({ ...(prev ?? {}), ...changes({ ...client, ...(prev ?? {}) }) }));
  };
  const setField = (field: string, value: unknown) => update(() => ({ [field]: value }));

  // A field typed back to what it was doesn't count as a change
  const dirty = Object.entries(edits ?? {}).some(([field, value]) => !sameFieldValue(field, value, client[field]));
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  // The prompt is waiting and the changes are gone, either saved or discarded: carry on leaving
  useEffect(() => {
    if (leaveRequested && !dirty) onLeaveResolved(true);
  }, [leaveRequested, dirty, onLeaveResolved]);

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      // Only the changed fields are sent, so a payment or check-in made while this was open isn't undone
      const { changes, expected } = editPayload(edits ?? {}, origins);
      const res = await updateClient(client.clientid, { ...changes, expected, updatedBy: userEmail });
      // Prefer the row the server returned (includes joined group name); fall back to the form values
      onSaved({ ...form, ...(res.client ?? {}) }, client.programtype ?? null);
      setEdits(null);
    } catch (err) {
      // Someone else changed a field this edit changes: show the client as it is now, keeping what was typed. Saving
      // again (after reading the message) replaces their change on purpose.
      if (err instanceof EditConflictError) {
        const { client: current, conflicts } = err.current as { client: Record<string, unknown>; conflicts: string[] };
        onRefreshed(current);
        setOrigins(o => rebaseOrigins(o, current, conflicts));
      }
      // Stay in edit mode so nothing typed is lost
      setError(err instanceof Error ? err.message : 'Failed to save client information.');
    } finally {
      setSaving(false);
    }
  };

  const shownError = error || loadError;
  const programType = form.programtype;
  const programUnitCodes = unitCodes.filter(c => c.programs.includes(programType || ''));
  const unitsOf = (source: { federalunits?: Record<string, unknown> | null }, code: string) => {
    const v = source.federalunits?.[code];
    return v === null || v === undefined || v === '' ? '' : String(Number(v));
  };
  const setUnits = (code: string, value: string) => update(() => ({ federalunits: { ...(edits?.federalunits ?? {}), [code]: value } }));
  // Monthly refill (6022 / 6012): on the 1st the units are set to this, replacing what's left; blank = no refill
  const refillOf = (source: { federalunitrefills?: Record<string, unknown> | null }, code: string) => {
    const v = source.federalunitrefills?.[code];
    return v === null || v === undefined || v === '' ? '' : String(Number(v));
  };
  const setRefill = (code: string, value: string) => update(() => ({ federalunitrefills: { ...(edits?.federalunitrefills ?? {}), [code]: value } }));

  return (
    <>
      {busPassOpen && (
        <BusPassDialog
          clientId={client.clientid}
          clientName={`${client.lastname}, ${client.firstname}`}
          busPasses={Number(client.buspasses ?? 0)}
          userEmail={userEmail}
          onGranted={(busPasses, note) => { setBusPassOpen(false); onBusPassGranted(busPasses, note); }}
          onClose={() => setBusPassOpen(false)}
        />
      )}
      {shownError && (
        <div className="bg-red-500/10 border border-red-500 text-red-400 p-3 rounded-lg text-sm flex justify-between items-center gap-3">
          <span>{shownError}</span>
          <button onClick={() => { setError(''); onDismissLoadError(); }} className="text-red-400 hover:text-red-200"><X size={14} /></button>
        </div>
      )}

      {leaveRequested && (
        // mb-0! because the parent's space-y spacing would otherwise stop the backdrop short of the bottom of the screen
        <div className="fixed inset-0 mb-0! bg-black/60 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="unsaved-changes-title">
          <ScrollLock />
          <div className="bg-slate-900 border border-amber-500/40 rounded-xl p-6 w-full max-w-md max-h-full overflow-y-auto space-y-4 text-sm">
            <div>
              <h3 id="unsaved-changes-title" className="font-semibold text-white">Save your changes?</h3>
              <p className="text-xs text-slate-400 mt-1">You changed {client.lastname}, {client.firstname}'s information and haven't saved it.</p>
            </div>
            {error && <p role="alert" className="text-xs text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg p-3">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" disabled={saving} onClick={() => { setError(''); onLeaveResolved(false); }} className="bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 px-3 py-1.5 rounded-lg text-xs font-semibold">Keep Editing</button>
              <button type="button" disabled={saving} onClick={() => { setEdits(null); setError(''); }} className="bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold">Discard Changes</button>
              <button type="button" disabled={saving} onClick={handleSave} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1">
                <CheckCircle2 size={14} /> {saving ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit / Save toolbar */}
      {actionsSlot && !limited && createPortal(!editing ? (
        <button
          onClick={startEditing}
          className="bg-slate-700 hover:bg-slate-600 text-white px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1"
        >
          <Settings size={14} /> Edit Info
        </button>
      ) : (
        <>
          <button
            onClick={() => { setEdits(null); setError(''); }}
            className="bg-slate-700 hover:bg-slate-600 text-white px-3 py-1.5 rounded-lg text-xs font-semibold"
          >Cancel</button>
          <button
            disabled={saving}
            onClick={handleSave}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1"
          >
            <CheckCircle2 size={14} /> Save Changes
          </button>
        </>
      ), actionsSlot)}

      {/* Section 1 – Personal Info */}
      <div className="bg-slate-950 border border-slate-800 rounded-xl p-5">
        <h3 className="text-xs font-bold uppercase text-blue-400 mb-4 tracking-wider">Personal Information</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          {PERSONAL_FIELDS.map(({ label, field }) => (
            <div key={field}>
              <p className="text-xs text-slate-500 mb-0.5">{label}</p>
              {editing && field === 'programstatus' && discharged ? (
                // Locked while discharged; the Activate button is the only way out
                <div>
                  <p className="w-full bg-slate-900/50 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-400 text-sm cursor-not-allowed">{client.programstatus}</p>
                  <p className="text-xs text-slate-500 mt-1">Locked while discharged. Use Activate to change it.</p>
                </div>
              ) : editing && field === 'programstatus' ? (
                <select value={form.programstatus || ''} onChange={e => setField('programstatus', e.target.value)} className={inputClass}>
                  <option value="">-- Select status --</option>
                  {EDITABLE_PROGRAM_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              ) : editing && CLIENT_FIELD_OPTIONS[field] ? (
                <select value={form[field] || ''} onChange={e => setField(field, e.target.value)} className={inputClass}>
                  <option value="">-- Select {label.toLowerCase()} --</option>
                  {CLIENT_FIELD_OPTIONS[field].map(o => <option key={o} value={o}>{o}</option>)}
                </select>
              ) : editing && field === 'docnumber' ? (
                // What kind of number it is (DOC, PACTS, ...), then the number
                <div className="flex gap-2">
                  <select value={form.doctype || ''} onChange={e => setField('doctype', e.target.value)} aria-label="ID # type" className={`${inputClass.replace('w-full ', '')} w-28 shrink-0`}>
                    <option value="">Type</option>
                    {ID_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <input type="text" value={form.docnumber || ''} onChange={e => setField('docnumber', e.target.value)} aria-label="ID # number" className={`${inputClass} flex-1 min-w-0`} />
                </div>
              ) : editing && field === 'referredby' ? (
                // Who referred them (Criminal Court, DHS, ...), then the details typed by hand
                <div className="flex gap-2">
                  <select value={form.referredbytype || ''} onChange={e => setField('referredbytype', e.target.value)} aria-label="Referred by" className={`${inputClass.replace('w-full ', '')} w-36 shrink-0`}>
                    <option value="">Type</option>
                    {REFERRAL_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <input type="text" value={form.referredby || ''} onChange={e => setField('referredby', e.target.value)} aria-label="Referred by details" className={`${inputClass} flex-1 min-w-0`} />
                </div>
              ) : editing && field === 'supervisingagent' ? (
                <AgentPicker value={form.supervisingagent || ''} onChange={v => setField('supervisingagent', v)} agents={directoryAgents} className={inputClass} />
              ) : editing ? (
                <div className="flex items-center gap-3">
                  <input
                    type={isDateField(field) ? 'date' : 'text'}
                    value={form[field] ? (isDateField(field) ? String(form[field]).split('T')[0] : form[field]) : ''}
                    max={field === 'dateofbirth' ? todayLocal() : undefined}
                    onChange={e => setField(field, e.target.value)}
                    className={inputClass}
                  />
                  {field === 'dateofbirth' && ageFromBirthDate(form.dateofbirth) !== null && (
                    <span className="text-xs text-slate-400 whitespace-nowrap">Age {ageFromBirthDate(form.dateofbirth)}</span>
                  )}
                </div>
              ) : (
                <p
                  className={field === 'lastdateattended' && isAttendanceOverdue(client) ? 'text-red-400 font-semibold' : 'text-white font-medium'}
                  title={field === 'lastdateattended' && isAttendanceOverdue(client)
                    ? `Overdue: more than ${SO_ATTENDANCE_LIMIT_MONTHS[client.phase]} month${SO_ATTENDANCE_LIMIT_MONTHS[client.phase] === 1 ? '' : 's'} since last attended for ${phaseLabel(client.phase)}`
                    : undefined}
                >
                  {field === 'dateofbirth'
                    ? (client.dateofbirth
                        ? <>{toLocalDay(client.dateofbirth).toLocaleDateString()} <span className="text-slate-400 font-normal">(Age {ageFromBirthDate(client.dateofbirth)})</span></>
                        : '—')
                    : field === 'docnumber'
                    ? (idText(client) || '—')
                    : field === 'referredby'
                    ? (referredByText(client) || '—')
                    : isDateField(field)
                    ? (client[field] ? new Date(client[field]).toLocaleDateString() : '—')
                    : (client[field] || '—')}
                </p>
              )}
            </div>
          ))}
          {/* Derived from polygraph results, so shown read-only and only for the SO and Poly Only programs */}
          {POLY_PROGRAM_TYPES.includes(programType || '') && (
            <div>
              <p className="text-xs text-slate-500 mb-0.5">Last Polygraph</p>
              <p className="text-white font-medium">{client.lastpoly ? new Date(client.lastpoly).toLocaleDateString() : '—'}</p>
            </div>
          )}
          {!limited && (
            <div className="sm:col-span-2">
              <p className="text-xs text-slate-500 mb-0.5">Comments</p>
              {editing ? (
                <textarea rows={3} value={form.comments || ''} onChange={e => setField('comments', e.target.value)} className={inputClass} />
              ) : (
                <p className="text-white font-medium">{client.comments || '—'}</p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Section 2 – Contact Info */}
      <div className="bg-slate-950 border border-slate-800 rounded-xl p-5">
        <h3 className="text-xs font-bold uppercase text-blue-400 mb-4 tracking-wider">Contact Information</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          {CONTACT_FIELDS.map(({ label, field }) => (
            <div key={field}>
              <p className="text-xs text-slate-500 mb-0.5">{label}</p>
              {editing ? (
                <input type="text" value={form[field] || ''} onChange={e => setField(field, e.target.value)} className={inputClass} />
              ) : (
                <p className="text-white font-medium">{client[field] || '—'}</p>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Section 3 – Program & Account Info */}
      <div className="bg-slate-950 border border-slate-800 rounded-xl p-5">
        <h3 className="text-xs font-bold uppercase text-blue-400 mb-4 tracking-wider">{limited ? 'Program Info' : <>Program &amp; Account Info</>}</h3>
        {editing && !canEditMoney && (
          <p className="text-xs text-slate-500 -mt-2 mb-4">The balance, fees, vouchers and poly fee are changed by a Business Administrator. The treatment fee follows the price list for the program and phase.</p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <p className="text-xs text-slate-500 mb-0.5">Program Type</p>
            {editing ? (
              <select
                value={form.programtype || ''}
                onChange={e => {
                  const newType = e.target.value;
                  update(f => {
                    // Switching programs resets the phase/week to one that fits the new program
                    const phase = SO_PROGRAM_TYPES.includes(newType) && !SO_PHASES.includes(f.phase) ? 'Phase 1 - Weekly'
                      : newType === 'BIP' && !isWholeNumber(f.phase) ? '0'
                      : newType === 'Chaperon' && !CHAPERON_PHASES.includes(f.phase) ? 'Chaperon'
                      : f.phase;
                    // BIP takes the Admin BIP price; Federal SO has no treatment fee; State and Voluntary SO take the Admin price for the phase
                    const treatmentfee = standardTreatmentFee(newType, phase) ?? f.treatmentfee;
                    return { programtype: newType, phase, treatmentfee };
                  });
                }}
                className={inputClass}
              >
                <option value="">-- Select --</option>
                <option value="State SO">State SO</option>
                <option value="Federal SO">Federal SO</option>
                <option value="BIP">BIP</option>
                <option value="Voluntary SO">Voluntary SO</option>
                <option value="Poly Only">Poly Only</option>
                <option value="Fed Drug Test">Fed Drug Test</option>
                <option value="Chaperon">Chaperon</option>
              </select>
            ) : (
              <p className="text-white font-medium">{client.programtype || '—'}</p>
            )}
            {/* Federal SO and Fed Drug Test clients can be pretrial; changed with Edit Info */}
            {PRETRIAL_PROGRAM_TYPES.includes(programType || '') && (
              <label className={`mt-2 flex items-center gap-1.5 text-slate-200 text-sm whitespace-nowrap ${editing ? 'cursor-pointer' : 'cursor-default'}`}>
                <input
                  type="checkbox"
                  checked={!!form.pretrial}
                  disabled={!editing}
                  onChange={e => setField('pretrial', e.target.checked)}
                  className="accent-blue-500 disabled:opacity-60"
                />
                Pretrial
              </label>
            )}
          </div>
          {/* SO programs pick a phase (which sets the treatment fee); BIP clients store a whole-number week */}
          <div>
            <p className="text-xs text-slate-500 mb-0.5">{programType === 'BIP' ? 'Week' : 'Phase'}</p>
            {editing && SO_PROGRAM_TYPES.includes(form.programtype || '') ? (
              <select
                value={form.phase || ''}
                onChange={e => {
                  const phase = e.target.value;
                  update(f => ({
                    phase,
                    // Federal SO has no treatment fee, so its phase doesn't set one
                    ...(STATE_FEE_PROGRAM_TYPES.includes(f.programtype) && SO_TREATMENT_FEES[phase] !== undefined ? { treatmentfee: SO_TREATMENT_FEES[phase] } : {}),
                    // The server trims vouchers over the new phase's full set; show that here too
                    ...(Number(f.polyfeevoucher ?? 0) > polyVoucherMax(phase) ? { polyfeevoucher: polyVoucherMax(phase) } : {}),
                  }));
                }}
                className={inputClass}
              >
                <option value="">-- Select phase --</option>
                {SO_PHASES.map(p => <option key={p} value={p}>{phaseLabel(p)}</option>)}
                {form.phase && !SO_PHASES.includes(form.phase) && (
                  <option value={form.phase}>{form.phase} (current)</option>
                )}
              </select>
            ) : editing && form.programtype === 'BIP' ? (
              <input type="number" min={0} step={1} value={form.phase ?? ''} onChange={e => setField('phase', e.target.value)} className={inputClass} />
            ) : editing ? (
              <input type="text" value={form.phase || ''} onChange={e => setField('phase', e.target.value)} className={inputClass} />
            ) : (
              <p className="text-white font-medium">{formatPhase(client.programtype, client.phase) || '—'}</p>
            )}
          </div>
          <div>
            <p className="text-xs text-slate-500 mb-0.5">Group</p>
            {editing ? (
              <select value={form.groupid || ''} onChange={e => {
                const groupid = e.target.value;
                // Joining a group (e.g. after an assessment) sets the treatment fee to the price list's group fee for the
                // program; an assessment's price comes from its assessment type, not this fee
                update(f => {
                  const fee = joinGroupFee(f.groupid, groupid, f.programtype, f.phase);
                  return { groupid, ...(fee !== null ? { treatmentfee: fee } : {}) };
                });
              }} className={inputClass}>
                <option value="">-- None --</option>
                {groups.filter(g => (g.active !== false || g.groupid === form.groupid)
                  && (!GROUP_TYPES_BY_PROGRAM[form.programtype || '']
                    || GROUP_TYPES_BY_PROGRAM[form.programtype || ''].includes((g.programtype || '').trim().toUpperCase())
                    || g.groupid === form.groupid)
                ).map(g => <option key={g.groupid} value={g.groupid}>{g.groupname}{g.active === false ? ' (inactive)' : ''}</option>)}
              </select>
            ) : (
              <p className="text-white font-medium">{groups.find(g => g.groupid === client.groupid)?.groupname || client.groupid || '—'}</p>
            )}
          </div>
          {/* SO clients can also be in a counselor's individual group, alongside (or instead of) their regular group */}
          {SO_PROGRAM_TYPES.includes((editing ? form.programtype : client.programtype) || '') && (
            <div>
              <p className="text-xs text-slate-500 mb-0.5">Individual Group</p>
              {editing ? (
                <select value={form.individualgroupid || ''} onChange={e => setField('individualgroupid', e.target.value ? Number(e.target.value) : null)} className={inputClass}>
                  <option value="">-- None --</option>
                  {groups.filter(g => isIndividualGroup(g.programtype) && (g.active !== false || g.groupid === form.individualgroupid))
                    .map(g => <option key={g.groupid} value={g.groupid}>{g.groupname}{g.active === false ? ' (inactive)' : ''}</option>)}
                </select>
              ) : (
                <p className="text-white font-medium">{groups.find(g => g.groupid === client.individualgroupid)?.groupname || '—'}</p>
              )}
            </div>
          )}
          {/* The counselor the client is waiting to be assessed by; closing an assessment clears it */}
          <div>
            <p className="text-xs text-slate-500 mb-0.5">Waiting for Assessment With</p>
            {editing ? (
              <select value={form.assessor || ''} onChange={e => setField('assessor', e.target.value)} className={inputClass}>
                <option value="">-- Not waiting --</option>
                {[...new Set([...(form.assessor ? [form.assessor] : []), ...counselors])].map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            ) : (
              <p className="text-white font-medium">{client.assessor || '—'}</p>
            )}
          </div>
          {/* Federal clients only: what they pay instead of the regular fee for each service (blank or $0.00 = nothing).
              The polygraph copay is charged to the account when a polygraph is scheduled. */}
          {!limited && copayFieldsFor(programType).map(({ field, label, hint }) => (
            <div key={field}>
              <p className="text-xs text-slate-500 mb-0.5">{label} <span className="text-slate-600">({hint})</span></p>
              {editing ? (
                <input type="number" min={0} step="0.01" value={form[field] ?? ''} onChange={e => setField(field, e.target.value)} placeholder="None" className={inputClass} aria-label={label} />
              ) : (
                <p className="text-white font-medium">{copayText(client[field])}</p>
              )}
            </div>
          ))}
          {/* Federal clients only: how many bus passes they can still be granted (0 to 2); granting one adds a Bus Pass note */}
          {!limited && FEDERAL_PROGRAM_TYPES.includes(programType || '') && (
            <div>
              <p className="text-xs text-slate-500 mb-0.5">Bus Passes</p>
              {editing ? (
                <div className="space-y-2">
                  <input type="number" min={0} max={BUS_PASS_MAX} step={1} value={form.buspasses ?? 0} onChange={e => setField('buspasses', e.target.value)} className={inputClass} aria-label="Bus passes" />
                  {/* At the start of each calendar month the count is set to this, replacing what's left */}
                  <label className="flex items-center gap-2 text-xs text-slate-400">
                    Monthly refill
                    <select value={String(form.buspassrefill ?? 0)} onChange={e => setField('buspassrefill', e.target.value)} className={`${inputClass} w-auto`}>
                      <option value="0">None</option>
                      {Array.from({ length: BUS_PASS_MAX }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n} on the 1st of each month</option>)}
                    </select>
                  </label>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-3">
                    <p className="text-white font-medium">{Number(client.buspasses ?? 0)}</p>
                    {Number(client.buspasses ?? 0) > 0 && (
                      <button type="button" onClick={() => setBusPassOpen(true)} className="bg-blue-600 hover:bg-blue-500 text-white px-2.5 py-1 rounded-lg text-xs font-semibold">Grant Bus Pass</button>
                    )}
                  </div>
                  {Number(client.buspassrefill ?? 0) > 0 && (
                    <p className="text-xs text-slate-500 mt-0.5">Refills to {Number(client.buspassrefill)} on the 1st of each month</p>
                  )}
                </>
              )}
            </div>
          )}
          {/* Federal billing units for the codes this client's program tracks (Federal SO, Fed Drug Test); blank until entered */}
          {!limited && programUnitCodes.length > 0 && (
            <div className="sm:col-span-2">
              <p className="text-xs text-slate-500 mb-1">Federal Units</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {programUnitCodes.map(c => (
                  <div key={c.code} className="bg-slate-950/50 border border-slate-800 rounded-lg px-2.5 py-1.5">
                    <p className="text-[0.6875rem] text-slate-400 truncate" title={`${c.code} ${c.label}`}><span className="text-blue-400 font-semibold">{c.code}</span> {c.label}</p>
                    {editing ? (
                      <input type="number" min={0} step="any" value={unitsOf(form, c.code)} onChange={e => setUnits(c.code, e.target.value)} className={`${inputClass} mt-1`} aria-label={`${c.code} ${c.label}`} />
                    ) : (
                      <p className="text-white font-medium">{unitsOf(client, c.code) || '—'}</p>
                    )}
                    {c.refillable && (editing ? (
                      <label className="flex items-center gap-1.5 text-[0.6875rem] text-slate-400 mt-1">
                        Monthly refill
                        <input type="number" min={0} step="any" value={refillOf(form, c.code)} onChange={e => setRefill(c.code, e.target.value)} placeholder="None" className={`${inputClass} py-0.5`} aria-label={`${c.code} ${c.label} monthly refill`} />
                      </label>
                    ) : refillOf(client, c.code) && (
                      <p className="text-[0.6875rem] text-slate-500">Refills to {refillOf(client, c.code)} on the 1st</p>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
          {/* BIP, Fed Drug Test and Chaperon clients don't take polygraphs, so their poly fee and vouchers aren't shown */}
          {!limited && ACCOUNT_FIELDS.filter(({ field }) => !(!takesPolygraphs(programType) && field === 'polyfeevoucher')).map(({ label, field, prefix, step = '0.01', min, max }) => (
            <div key={field}>
              <p className="text-xs text-slate-500 mb-0.5">{label}</p>
              {editing && canEditMoney ? (
                <input
                  type="number"
                  step={step}
                  min={min}
                  max={field === 'polyfeevoucher' ? polyVoucherMax(form.phase) : max}
                  value={field === 'accountbalance' && form[field] !== '' && form[field] != null ? toDisplayBalance(form[field]) : (form[field] ?? '')}
                  onChange={e => setField(field, field === 'accountbalance' && e.target.value !== '' ? toDisplayBalance(e.target.value) : e.target.value)}
                  className={inputClass}
                />
              ) : field === 'accountbalance' ? (
                <p className={`font-medium ${balanceColor(client[field])}`}>{formatBalanceLabeled(client[field])}</p>
              ) : field === 'polyfeevoucher' ? (
                <p className="font-medium text-white">{Number(form[field] ?? 0)}/{polyVoucherMax(form.phase)}</p>
              ) : (
                // While editing, the treatment fee shown is the one the new program or phase gives
                <p className="font-medium text-white">
                  {prefix}{form[field] != null && form[field] !== '' ? Number(form[field]).toFixed(2) : '—'}
                </p>
              )}
            </div>
          ))}
          {/* Poly fee progress: amount paid so far out of the total poly fee */}
          {!limited && takesPolygraphs(programType) && <div>
            <p className="text-xs text-slate-500 mb-0.5">Poly Fee (Paid / Total)</p>
            {editing && canEditMoney ? (
              <div className="flex items-center gap-2">
                {(['polyfeepaid', 'polyfee'] as const).map((field, i) => (
                  <Fragment key={field}>
                    {i === 1 && <span className="text-slate-500">/</span>}
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      aria-label={field === 'polyfeepaid' ? 'Poly fee paid' : 'Poly fee total'}
                      value={form[field] ?? ''}
                      onChange={e => setField(field, e.target.value)}
                      // The total belongs to an active poly fee override; change it there
                      disabled={field === 'polyfee' && polyOverrideActive}
                      title={field === 'polyfee' && polyOverrideActive ? 'Set by the Temporary Poly Fee Override' : undefined}
                      className="w-full min-w-0 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-sm disabled:opacity-50"
                    />
                  </Fragment>
                ))}
              </div>
            ) : (() => {
              const paid = Number(client.polyfeepaid ?? 0);
              const total = Number(client.polyfee ?? 250);
              const status = paid >= total ? { text: 'Paid in full', color: 'text-emerald-400' }
                : paid > 0 ? { text: `$${(total - paid).toFixed(2)} remaining`, color: 'text-amber-400' }
                : { text: 'Not paid', color: 'text-slate-500' };
              return (
                <p className="font-medium text-white">
                  ${paid.toFixed(2)} / ${total.toFixed(2)}
                  <span className={`ml-2 text-xs font-normal ${status.color}`}>{status.text}</span>
                </p>
              );
            })()}
          </div>}
        </div>
      </div>
    </>
  );
}
