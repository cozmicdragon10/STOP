import { useEffect, useRef, useState } from 'react';
import GroupPicker from './GroupPicker';
import { Check, Undo2, X } from 'lucide-react';
import { clientFee, todayLocal, useGroupCheckIn } from '../../hooks/useGroupCheckIn';
import type { ClientRecord, GroupRecord } from '../../hooks/useGroupCheckIn';
import { getSessionTypes } from '../../api';
import type { ClosedGroupSession, OpenGroupSession, SessionType } from '../../api';
import { individualPriceFrom, individualSessionFee, isIndividualGroup } from '../../utils/clients';
import CheckInStep from './CheckInStep';
import ReviewStep from './ReviewStep';
import ClientSearchModal from './ClientSearchModal';
import CheckInOptionsDialog from './CheckInOptionsDialog';
import RemovePaidClientDialog from './RemovePaidClientDialog';
import ScrollLock from '../ScrollLock';

interface Props {
  groups: GroupRecord[];
  clients: ClientRecord[];
  createdBy: string;
  // Office Admins and Business Administrators can name a covering counselor when checking a group in
  canPickCover: boolean;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
  onSaved: () => void;
  // Saved check-ins that have not been closed yet
  openGroups: OpenGroupSession[];
  onOpenGroupsChanged: () => void;
  // Open group picked from the Open Groups panel; cleared with onResumeHandled once loaded
  resumeRequest: OpenGroupSession | null;
  onResumeHandled: () => void;
  // Closed session picked from the Closed Groups panel for missed check-ins (Business Administrators); cleared once loaded
  missedCheckInRequest: ClosedGroupSession | null;
  onMissedCheckInHandled: () => void;
  // Opens a client's account from the group's roster (the check-in in progress is kept)
  onOpenClient: (clientId: number) => void;
}

const STEPS = ['Select Group', 'Check In Clients', 'Review & Save'];

// A session date (YYYY-MM-DD) as e.g. "Monday, 10/26/2026"
const formatSessionDay = (ymd: string) =>
  new Date(`${ymd}T00:00:00`).toLocaleDateString([], { weekday: 'long', month: 'numeric', day: 'numeric', year: 'numeric' });

function StepIndicator({ current }: { current: number }) {
  return (
    <ol className="flex items-center gap-2 text-xs font-semibold" aria-label="Attendance progress">
      {STEPS.map((label, i) => {
        const step = i + 1;
        const done = step < current;
        const active = step === current;
        return (
          <li key={label} className="flex items-center gap-2 min-w-0">
            <span
              className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 border ${
                done ? 'bg-emerald-600 border-emerald-500 text-white'
                  : active ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-slate-900 border-slate-700 text-slate-500'
              }`}
            >
              {done ? <Check size={12} /> : step}
            </span>
            <span className={`truncate ${active ? 'text-white' : `max-sm:hidden ${done ? 'text-emerald-400' : 'text-slate-500'}`}`}>{label}</span>
            {i < STEPS.length - 1 && <span className="w-6 h-px bg-slate-700 shrink-0" />}
          </li>
        );
      })}
    </ol>
  );
}

function filterSearchableClients(clients: ClientRecord[], groupType: string | null | undefined, currentGroupName: string | null | undefined): ClientRecord[] {
  // Groups store 'SO' / 'FED SO'; clients store 'State SO' / 'Federal SO' / 'Voluntary SO'
  const normalizedGroupType = (groupType || '').trim().toUpperCase();
  const isSOGroup = ['SO', 'FED SO'].includes(normalizedGroupType);
  const isBIPGroup = normalizedGroupType === 'BIP';
  const isDrugTestGroup = normalizedGroupType === 'DRUG TEST';
  const isChaperonGroup = ['CHAPERON', 'FED CHAPERON'].includes(normalizedGroupType);

  return clients.filter(c => {
    // Only show active clients
    if (c.programstatus !== 'Active') return false;

    // Don't show clients already in the current group
    if (c.groupname === currentGroupName) return false;

    // If it's an SO group, only show State SO/Federal SO/Voluntary SO clients
    if (isSOGroup) {
      const clientType = (c.programtype || '').trim();
      return ['State SO', 'Federal SO', 'Voluntary SO'].includes(clientType);
    }

    // If it's a BIP group, only show BIP clients
    if (isBIPGroup) {
      const clientType = (c.programtype || '').trim();
      return clientType === 'BIP';
    }

    // If it's a DRUG TEST group, only show Fed Drug Test clients
    if (isDrugTestGroup) {
      return (c.programtype || '').trim() === 'Fed Drug Test';
    }

    // If it's a CHAPERON or FED CHAPERON group, only show Chaperon clients
    if (isChaperonGroup) {
      return (c.programtype || '').trim() === 'Chaperon';
    }

    // A counselor's individual group takes any client except BIP clients, who don't have individual sessions
    if (normalizedGroupType === 'INDIVIDUAL') {
      return (c.programtype || '').trim() !== 'BIP';
    }
    // For other group types, show all active clients
    return true;
  });
}

export default function GroupCheckInWorkflow({ groups, clients, createdBy, canPickCover, onSuccess, onError, onSaved, openGroups, onOpenGroupsChanged, resumeRequest, onResumeHandled, missedCheckInRequest, onMissedCheckInHandled, onOpenClient }: Props) {
  const wf = useGroupCheckIn(createdBy, { onSuccess, onError, onSaved, onOpenGroupsChanged }, openGroups);
  const [searchOpen, setSearchOpen] = useState(false);

  const group = groups.find(g => g.groupid === wf.groupId) ?? null;

  // The Admin price list, for the Individual price a counselor's individual group charges
  const [sessionTypes, setSessionTypes] = useState<SessionType[] | null>(null);
  useEffect(() => {
    getSessionTypes().then(setSessionTypes).catch(() => setSessionTypes([]));
  }, []);
  const individualGroup = isIndividualGroup(group?.programtype);
  const { setIndividualFee } = wf;
  useEffect(() => {
    setIndividualFee(individualGroup && sessionTypes ? individualPriceFrom(sessionTypes) : null);
  }, [individualGroup, sessionTypes, setIndividualFee]);
  const { setGroupProgram } = wf;
  useEffect(() => {
    setGroupProgram(group?.programtype ?? null);
  }, [group?.programtype, setGroupProgram]);
  const currentStep = wf.groupId === null ? 1 : wf.view === 'review' ? 3 : 2;
  // Moving on to Check In or Review scrolls that step to the top of the screen: picking a group otherwise leaves the
  // roster below the fold, and Finish Check-In (at the bottom of a long roster) would leave you partway down Review
  const stepPanelRef = useRef<HTMLDivElement>(null);
  const shownStep = useRef(currentStep);
  useEffect(() => {
    if (currentStep === shownStep.current) return;
    shownStep.current = currentStep;
    if (currentStep > 1) stepPanelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [currentStep]);
  const searchableClients = group ? filterSearchableClients(clients, group.programtype, group.groupname) : [];

  // Saved entries keep the client details from when they were checked in; swap in current balances where we have them.
  // The fee is worked out again from the current account the way a fresh check-in does (it always comes from the account,
  // never typed in): a sheet saved days ago may hold a fee from before another check-in that month was added or deleted,
  // and the server charges by the current account when the group closes.
  const resume = (open: OpenGroupSession) => {
    const openGroup = groups.find(g => g.groupid === open.groupid);
    const individualPrice = isIndividualGroup(openGroup?.programtype) ? (sessionTypes ? individualPriceFrom(sessionTypes) : null) : undefined;
    wf.resumeOpenGroup({
      ...open,
      entries: open.entries.map(e => {
        const current = clients.find(c => c.clientid === e.client.clientid);
        const client = current ?? e.client;
        const fee = !current || individualPrice === null ? e.fee
          : individualPrice !== undefined ? individualSessionFee(current, individualPrice) : clientFee(current);
        return { ...e, client, fee, balance: Number(client.accountbalance || 0), cardPaid: e.cardPaid ?? 0 };
      }),
    });
  };

  useEffect(() => {
    if (!resumeRequest) return;
    resume(resumeRequest);
    onResumeHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeRequest]);

  useEffect(() => {
    if (!missedCheckInRequest) return;
    const { groupid, groupname, sessiondate, sessionnumber } = missedCheckInRequest;
    // Only active groups can be checked in
    if (groups.some(g => g.groupid === groupid)) wf.openClosedSession(groupid, groupname, sessiondate, sessionnumber ?? 1);
    else onError(`${groupname} is inactive, so clients can't be checked in to it.`);
    onMissedCheckInHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missedCheckInRequest]);

  // "Group took place on a different date": the session date for the next group picked, instead of today
  const [useCustomDate, setUseCustomDate] = useState(false);
  const [customDate, setCustomDate] = useState(todayLocal);
  const pickedDate = useCustomDate && customDate ? customDate : todayLocal();

  // Follow the sheet's date when it's set elsewhere (an open group resumed, a closed session picked); once a sheet is
  // saved or cleared, the next group is for today again
  const [shownSessionDate, setShownSessionDate] = useState(wf.sessionDate);
  if (!wf.sessionChoice && wf.sessionDate !== shownSessionDate) {
    setShownSessionDate(wf.sessionDate);
    if (wf.sessionDate) {
      setUseCustomDate(true);
      setCustomDate(wf.sessionDate);
    } else if (wf.groupId === null) {
      setUseCustomDate(false);
      setCustomDate(todayLocal());
    }
  }

  // Picking a group that already has an open check-in on the date picks up that sheet (its latest session) instead of starting over
  const pickGroup = (id: number | null, date = pickedDate) => {
    const open = id === null ? undefined : openGroups
      .filter(o => o.groupid === id && o.sessiondate === date)
      .sort((a, b) => (b.sessionnumber ?? 1) - (a.sessionnumber ?? 1))[0];
    if (open) resume(open);
    else wf.selectGroup(id, date);
  };

  // A new date for the group already picked loads it again for that day
  const changeDate = (enabled: boolean, date: string) => {
    if (enabled && date > todayLocal()) {
      onError('The group date can\'t be in the future.');
      return;
    }
    setUseCustomDate(enabled);
    setCustomDate(date);
    if (wf.groupId !== null && date) pickGroup(wf.groupId, enabled ? date : todayLocal());
  };

  return (
    <div className="space-y-6">
      <StepIndicator current={currentStep} />

      {/* Step 1: group selection */}
      <section className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-xl space-y-3">
        <label htmlFor="attendance-group" className="text-xs text-slate-400 uppercase font-semibold tracking-wide">
          1. Group{wf.view === 'review' && <span className="ml-2 normal-case text-slate-500">(locked during review)</span>}
        </label>
        <GroupPicker
          id="attendance-group"
          groups={groups}
          value={wf.groupId}
          onChange={id => { if (id !== wf.groupId) pickGroup(id); }}
          disabled={wf.submitting || wf.view === 'review'}
          className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2.5 text-white text-sm disabled:opacity-60"
        />
        <div className="flex flex-wrap items-center gap-3 min-h-9">
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={useCustomDate}
              onChange={e => changeDate(e.target.checked, e.target.checked ? customDate : todayLocal())}
              disabled={wf.submitting || wf.view === 'review'}
              className="rounded accent-blue-500"
            />
            Group took place on a different date
          </label>
          {useCustomDate && (
            <input
              type="date"
              aria-label="Date the group took place"
              value={customDate}
              max={todayLocal()}
              onChange={e => changeDate(true, e.target.value)}
              disabled={wf.submitting || wf.view === 'review'}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-white text-xs"
            />
          )}
        </div>
        {wf.sessionDate && wf.sessionDate !== todayLocal() && !wf.sessionChoice && (
          <p className="text-xs text-amber-400">
            Check-in for the session held {formatSessionDay(wf.sessionDate)}. Attendance will be saved for that date.
          </p>
        )}
        {group && wf.addingToClosed && (
          <p className="text-xs text-amber-400">Adding to the closed session. Clients who already attended it can't be checked in again.</p>
        )}
        {group && !wf.sessionChoice && wf.sessionNumber > 1 && (
          <p className="text-xs text-blue-400">Session {wf.sessionNumber} of {group.groupname} {wf.sessionDate && wf.sessionDate !== todayLocal() ? `on ${formatSessionDay(wf.sessionDate)}` : 'today'}.</p>
        )}
      </section>

      {/* The group was already opened and closed that week: a new session on the picked date, or more clients for the closed one */}
      {group && wf.sessionChoice && (() => {
        const closed = wf.sessionChoice.latestClosed;
        const closedToday = closed.date === todayLocal();
        const closedWhen = closedToday ? 'today' : `on ${formatSessionDay(closed.date)}`;
        const newDay = wf.sessionChoice.date === todayLocal() ? 'today' : `on ${formatSessionDay(wf.sessionChoice.date)}`;
        return (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <ScrollLock />
          <div role="dialog" aria-modal="true" aria-labelledby="session-choice-title" className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-full max-w-md max-h-full overflow-y-auto p-6 space-y-4">
            <h3 id="session-choice-title" className="text-lg font-bold text-white">
              {group.groupname} was already held {closed.date === wf.sessionChoice.date ? (closedToday ? 'today' : 'that day') : wf.sessionChoice.date === todayLocal() ? 'this week' : 'that week'}
            </h3>
            <p className="text-sm text-slate-300">
              {closed.sessionNumber > 1 ? `Session ${closed.sessionNumber}` : 'A session'} of this group was
              closed {closedWhen} with {closed.clients.length} client(s). Is this a new group session, or are you adding clients to the one that was closed?
            </p>
            <div className="space-y-2">
              <button type="button" onClick={() => wf.chooseSession('new')} className="w-full text-left bg-blue-600 hover:bg-blue-500 text-white rounded-lg p-3">
                <p className="font-semibold text-sm">New Group Session</p>
                <p className="text-xs text-blue-100 mt-0.5">
                  {wf.sessionChoice.nextNumber > 1 ? `Starts session ${wf.sessionChoice.nextNumber} ${newDay}.` : `Starts a new session ${newDay}.`} Clients from the earlier session can be checked in again.
                </p>
              </button>
              <button type="button" onClick={() => wf.chooseSession('existing')} className="w-full text-left bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 rounded-lg p-3">
                <p className="font-semibold text-sm">Add to Closed Session</p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Adds clients to the session closed {closedWhen}{closedToday ? '' : ', saved for that date'}. Clients who attended it can't be checked in again.
                </p>
              </button>
              <button type="button" onClick={() => pickGroup(null)} className="w-full text-center text-xs text-slate-400 hover:text-slate-200 py-2">Cancel</button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Finish Check-In or Close Group on a day that isn't the group's regular day: move this week's meeting here (a Group
          Reschedule note on each client's account), or carry on without notes */}
      {wf.offDayPrompt && (() => {
        const { off, date, then } = wf.offDayPrompt;
        const closing = then === 'close';
        const clients = off.clients == null ? "each active client's account"
          : off.clients === 1 ? "the 1 active client's account" : `the ${off.clients} active clients' accounts`;
        return (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <ScrollLock />
          <div role="dialog" aria-modal="true" aria-labelledby="off-day-title" className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-full max-w-md max-h-full overflow-y-auto p-6 space-y-4">
            <h3 id="off-day-title" className="text-lg font-bold text-white">
              {off.groupName} isn't usually held on this day
            </h3>
            <p className="text-sm text-slate-300">
              {off.groupName} normally meets on {off.scheduleDay}s (this week: {formatSessionDay(off.scheduledDate!)}),
              but this check-in is for {formatSessionDay(date)}. Add a Group Reschedule note to {clients}, moving
              this week's meeting to {formatSessionDay(date)}?
            </p>
            <div className="space-y-2">
              <button type="button" onClick={() => wf.answerOffDay('add')} className="w-full text-left bg-blue-600 hover:bg-blue-500 text-white rounded-lg p-3">
                <p className="font-semibold text-sm">Add Reschedule Notes</p>
                <p className="text-xs text-blue-100 mt-0.5">Moves this week's meeting to {formatSessionDay(date)}, adds the note to each client's case notes, then {closing ? 'closes the group' : 'finishes the check-in'}.</p>
              </button>
              <button type="button" onClick={() => wf.answerOffDay('skip')} className="w-full text-left bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 rounded-lg p-3">
                <p className="font-semibold text-sm">No Notes</p>
                <p className="text-xs text-slate-400 mt-0.5">{closing ? 'Closes the group' : 'Finishes the check-in'} without notes. The calendar still shows the day it was held.</p>
              </button>
              <button type="button" onClick={() => wf.answerOffDay('cancel')} className="w-full text-center text-xs text-slate-400 hover:text-slate-200 py-2">{closing ? 'Back to Review' : 'Back to Check-In'}</button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Steps 2 and 3 stay hidden until a group is chosen */}
      {group && (
        <div ref={stepPanelRef} className="space-y-3">
          {/* Clients removed from the sheet this session; Undo puts them back as they were */}
          {(() => {
            const undoable = wf.removedEntries.filter(r => !wf.checkedInIds.has(r.entry.client.clientid));
            if (undoable.length === 0) return null;
            return (
              <div role="status" className="bg-amber-500/10 border border-amber-500/40 rounded-lg p-3 text-sm space-y-2">
                <div className="flex justify-between items-center gap-3">
                  <p className="text-amber-200 font-semibold">Removed from the sheet ({undoable.length})</p>
                  <button type="button" onClick={wf.dismissRemoved} className="text-slate-400 hover:text-slate-200 p-1 rounded" aria-label="Dismiss removed clients">
                    <X size={14} />
                  </button>
                </div>
                <ul className="space-y-1">
                  {undoable.map(({ entry }) => (
                    <li key={entry.client.clientid} className="flex justify-between items-center gap-3">
                      <span className="text-slate-200 truncate">{entry.client.lastname}, {entry.client.firstname}</span>
                      <button
                        type="button"
                        onClick={() => wf.undoRemoval(entry.client.clientid)}
                        disabled={wf.submitting}
                        className="bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 px-3 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40"
                        aria-label={`Undo removing ${entry.client.lastname}, ${entry.client.firstname}`}
                      >
                        <Undo2 size={12} /> Undo
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}
          {wf.view === 'checkin' ? (
            <CheckInStep group={group} wf={wf} onOpenSearch={() => setSearchOpen(true)} onOpenClient={onOpenClient} />
          ) : (
            <ReviewStep group={group} wf={wf} createdBy={createdBy} canPickCover={canPickCover} onSuccess={onSuccess} onError={onError} onSaved={onSaved} />
          )}
        </div>
      )}

      {searchOpen && (
        <ClientSearchModal
          clients={searchableClients}
          checkedInIds={wf.checkedInIds}
          attendedIds={wf.attendedIds}
          onAdd={wf.addExternalClients}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {wf.pendingCheckIn && (
        <CheckInOptionsDialog
          clients={wf.pendingCheckIn.clients}
          createdBy={createdBy}
          onConfirm={wf.confirmCheckIn}
          onCancel={wf.cancelCheckIn}
          onSuccess={onSuccess}
          onError={onError}
          // The payment is already on the account, so the roster must show it even if this check-in is canceled
          onProcessed={() => { onSaved(); wf.reloadRoster(); }}
          individualFee={wf.individualFee}
        />
      )}

      {wf.pendingRemoval && (
        <RemovePaidClientDialog
          entry={wf.pendingRemoval}
          clients={clients}
          saving={wf.submitting}
          onConfirm={wf.resolveRemoval}
          onCancel={wf.cancelRemoval}
        />
      )}
    </div>
  );
}
