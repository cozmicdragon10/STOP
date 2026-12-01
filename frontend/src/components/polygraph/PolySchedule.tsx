import { useRef, useState } from 'react';
import { CalendarClock, CalendarDays, List, RotateCcw, Search, Trash2 } from 'lucide-react';
import ClientPicker from '../ClientPicker';
import { formatDisplayTime, getLocalDateString, localYmd } from '../../utils/dates';
import { cancelReservationHint, cancelReservationLabel } from '../../utils/polygraph';
import { matchesAllWords } from '../../utils/search';
import { TONE_CHIP } from '../../utils/calendar';
import { CalendarLegend } from '../calendar/CalendarKey';
import MonthCalendar from '../calendar/MonthCalendar';
import { revealPanel } from '../../utils/layout';

export interface ScheduleSlot {
  slotid: number;
  status?: string | null;
  location?: string | null;
  address?: string | null;
  date: string;
  time?: string;
  polygrapher?: string | null;
  type?: string | null;
  assignedClientName?: string | null;
}

interface PickerClient {
  clientid: number;
  firstname: string;
  lastname: string;
  docnumber?: string | null;
  doctype?: string | null;
}

// The client, poly type, and comment picked on each open slot's card (kept by App, since scheduling from a
// client's account fills the same choices)
export interface SlotChoices {
  clientOf: (slotId: number) => string;
  typeOf: (slotId: number) => string;
  commentOf: (slotId: number) => string;
  setClient: (slotId: number, clientId: string) => void;
  setType: (slotId: number, type: string) => void;
  setComment: (slotId: number, comment: string) => void;
}

interface Props {
  // Slots that pass the Polygraph tab's filters, in the chosen order
  slots: ScheduleSlot[];
  // The list starts from today, with a switch to show earlier days; null when a From date already picks the range.
  // The calendar always shows every day, since it already shows one month at a time.
  earlierDays: { showing: boolean; onToggle: () => void } | null;
  filtersActive: boolean;
  role: string;
  // Clients who can be booked: one scheduled polygraph per client, so those already booked are left out
  assignableClients: PickerClient[];
  // Slot opened from a client's account, outlined for a few seconds
  highlightedSlotId: number | null;
  examinerName: (email: string) => string;
  choices: SlotChoices;
  onAssign: (slotId: number) => void;
  onCancelReservation: (slotId: number) => void;
  onReschedule: (slotId: number) => void;
  onDelete: (slotId: number) => void;
}

const POLY_TYPES: [string, string][] = [
  ['Instant', 'Instant Poly'],
  ['Maintenance', 'Maintenance'],
  ['Sexual History', 'Sexual History'],
  ['Specific', 'Specific Issue'],
  ['Monitoring', 'Monitoring'],
];

type View = 'list' | 'calendar';
// Remembered per browser; the list is the default when storage is unavailable
const VIEW_KEY = 'stop.polySchedule.view';


// Poly Schedule: every slot as a card, listed by day or picked from a month calendar. Business Administrators assign
// clients to open slots and delete open or closed ones; any assigned reservation can be cancelled. Business
// Administrators and Polygraphers can reschedule open and assigned slots.
export default function PolySchedule({ slots: allSlots, earlierDays, filtersActive, role, assignableClients, highlightedSlotId, examinerName, choices, onAssign, onCancelReservation, onReschedule, onDelete }: Props) {
  const [view, setViewState] = useState<View>(() => {
    try { return localStorage.getItem(VIEW_KEY) === 'calendar' ? 'calendar' : 'list'; } catch { return 'list'; }
  });
  const setView = (next: View) => {
    setViewState(next);
    try { localStorage.setItem(VIEW_KEY, next); } catch { /* the choice just isn't remembered */ }
  };
  // Month shown ('YYYY-MM') and day picked ('YYYY-MM-DD') in the calendar; null until someone picks one
  const [month, setMonth] = useState<string | null>(null);
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  // The picked day's slots show under the calendar, often below the bottom of the screen; picking a day scrolls to them
  const dayDetailsRef = useRef<HTMLDivElement>(null);
  const pickDay = (day: string) => {
    setPickedDay(day);
    requestAnimationFrame(() => revealPanel(dayDetailsRef.current));
  };
  const [search, setSearch] = useState('');
  const searching = search.trim() !== '';
  // Every word typed must match the slot's location, address, date, time, examiner, status, client, or poly type
  const slots = allSlots.filter(slot => matchesAllWords(search, [
    slot.location,
    slot.address,
    new Date(slot.date).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
    new Date(slot.date).toLocaleDateString(),
    formatDisplayTime(slot.time),
    examinerName(slot.polygrapher || ''),
    slot.status === 'Assigned' || slot.status === 'Closed' ? slot.status : 'Open',
    slot.status === 'Assigned' ? slot.assignedClientName : null,
    slot.status === 'Assigned' ? slot.type : null,
  ]));
  // Says why nothing is shown: the search, the Filters panel, or both
  const noMatchReason = searching ? `match "${search.trim()}"${filtersActive ? ' and these filters' : ''}` : filtersActive ? 'match these filters' : '';

  const canReschedule = role === 'Business Administrator' || role === 'Polygrapher';
  const rescheduleButton = (slotId: number) => canReschedule && (
    <button
      onClick={() => onReschedule(slotId)}
      className="bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-600/40 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition">
      <CalendarClock size={13} /> Reschedule
    </button>
  );

  // A slot opened from a client's account: in the calendar, go to its day so its card is on screen to scroll to.
  // Done while rendering (not in an effect) so the card exists by the time App scrolls to it.
  const [seenHighlight, setSeenHighlight] = useState<number | null>(null);
  if (highlightedSlotId !== seenHighlight) {
    setSeenHighlight(highlightedSlotId);
    const target = highlightedSlotId === null ? undefined : allSlots.find(s => s.slotid === highlightedSlotId);
    // Clear the search so the opened slot isn't hidden by it
    if (target) setSearch('');
    if (target && view === 'calendar') {
      const day = localYmd(target.date);
      setMonth(day.slice(0, 7));
      setPickedDay(day);
    }
  }

  // Slots arrive in date order, so each day's are already next to each other
  const groupByDay = (list: ScheduleSlot[]) => {
    const grouped: { day: string; label: string; slots: ScheduleSlot[] }[] = [];
    for (const slot of list) {
      const day = localYmd(slot.date);
      if (grouped[grouped.length - 1]?.day === day) grouped[grouped.length - 1].slots.push(slot);
      else grouped.push({ day, label: new Date(slot.date).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), slots: [slot] });
    }
    return grouped;
  };
  const today = getLocalDateString();
  const isPast = (slot: ScheduleSlot) => localYmd(slot.date) < today;
  // The list leaves out earlier days unless asked; the calendar keeps them
  const hidePastInList = !!earlierDays && !earlierDays.showing;
  const pastCount = earlierDays ? allSlots.filter(isPast).length : 0;
  const listDays = groupByDay(hidePastInList ? slots.filter(s => !isPast(s)) : slots);
  const days = groupByDay(slots);
  const byDay = new Map(days.map(d => [d.day, d]));

  const renderSlot = (slot: ScheduleSlot) => (
    <div key={slot.slotid} id={`poly-slot-${slot.slotid}`} className={`bg-slate-950 border ${slot.status === 'Assigned' ? 'border-blue-500/40 bg-blue-950/10' : 'border-slate-800'} ${highlightedSlotId === slot.slotid ? 'ring-2 ring-blue-500' : ''} px-4 py-3 rounded-xl text-sm space-y-2 transition`}>
      <div className="flex justify-between items-start gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-white">{slot.location}</p>
          <p className="text-xs text-slate-400 mt-0.5">
            {formatDisplayTime(slot.time)}
            <span className="text-slate-600"> · </span>{slot.address || 'Address not set'}
            <span className="text-slate-600"> · </span>Examiner: {examinerName(slot.polygrapher || '')}
          </p>
        </div>
        <span className={`shrink-0 text-xs px-2 py-0.5 rounded border ${slot.status === 'Assigned' ? TONE_CHIP.booked : slot.status === 'Closed' ? TONE_CHIP.closed : TONE_CHIP.available}`}>
          {slot.status === 'Assigned' ? 'Assigned' : slot.status === 'Closed' ? 'Closed' : '1 Open Slot'}
        </span>
      </div>

      {slot.status === 'Assigned' ? (
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-slate-300 font-medium">Assigned Client: <strong className="text-blue-300">{slot.assignedClientName}</strong></span>
            <span className="bg-slate-800 text-slate-300 px-2 py-0.5 rounded">{slot.type}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {rescheduleButton(slot.slotid)}
            {/* Counselors see the schedule only; cancelling a reservation reopens the slot, which the server refuses them */}
            {role !== 'Counselor' && (
              <button
                onClick={() => onCancelReservation(slot.slotid)}
                title={cancelReservationHint(slot)}
                className="bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-600/40 px-3 py-1.5 rounded-lg font-semibold flex items-center justify-center gap-1.5 transition">
                <RotateCcw size={13} /> {cancelReservationLabel(slot)}
              </button>
            )}
          </div>
        </div>
      ) : slot.status === 'Closed' ? (
        <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-2">
          <p className="text-xs text-slate-400 italic">Reservation cancelled after the appointment time. This slot was not reopened.</p>
          {role === 'Business Administrator' && (
            <button
              onClick={() => onDelete(slot.slotid)}
              title="Delete closed slot"
              className="bg-rose-950/40 hover:bg-rose-900/60 text-rose-300 border border-rose-800/60 px-3 py-2 rounded text-xs font-semibold flex items-center justify-center gap-1 transition">
              <Trash2 size={13} /> Delete
            </button>
          )}
        </div>
      ) : role === 'Business Administrator' ? (
        <div className="pt-2 border-t border-slate-800 space-y-2">
          {/* Wraps by width rather than at a window size, so larger text moves fields to a new line instead of squeezing them */}
          <div className="flex flex-wrap gap-2">
            <div className="grow basis-44 min-w-0">
              <label className="block text-xs text-slate-400 uppercase mb-1">Assign Client</label>
              <ClientPicker
                clients={assignableClients}
                value={choices.clientOf(slot.slotid)}
                onChange={(id) => choices.setClient(slot.slotid, id)}
                className="w-full bg-slate-900 border border-slate-700 rounded p-2 text-white text-xs placeholder-slate-500"
              />
            </div>
            <div className="grow basis-40 min-w-0">
              <label className="block text-xs text-slate-400 uppercase mb-1">Poly Type</label>
              <select
                value={choices.typeOf(slot.slotid)}
                onChange={(e) => choices.setType(slot.slotid, e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded p-2 text-white text-xs">
                {POLY_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <div className="grow-[2] basis-72 min-w-0">
              <label className="block text-xs text-slate-400 uppercase mb-1">Comment <span className="normal-case text-slate-500">(optional)</span></label>
              <input
                type="text"
                value={choices.commentOf(slot.slotid)}
                onChange={(e) => choices.setComment(slot.slotid, e.target.value)}
                placeholder="Added to the case note..."
                className="w-full bg-slate-900 border border-slate-700 rounded p-2 text-white text-xs" />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              onClick={() => onAssign(slot.slotid)}
              className="bg-blue-600 hover:bg-blue-500 text-white px-4 py-1.5 rounded text-xs font-semibold">
              Confirm & Assign Slot
            </button>
            {rescheduleButton(slot.slotid)}
            <button
              onClick={() => onDelete(slot.slotid)}
              title="Delete open slot"
              className="bg-rose-950/40 hover:bg-rose-900/60 text-rose-300 border border-rose-800/60 px-3 py-1.5 rounded text-xs font-semibold flex items-center justify-center gap-1 transition">
              <Trash2 size={13} /> Delete
            </button>
          </div>
        </div>
      ) : (
        <div className="pt-3 flex items-center justify-between gap-2">
          <p className="text-xs text-slate-400 italic">Only Business Administrators can assign polygraph slots to clients.</p>
          {rescheduleButton(slot.slotid)}
        </div>
      )}
    </div>
  );

  const daySection = ({ day, label, slots: daySlots }: { day: string; label: string; slots: ScheduleSlot[] }) => (
    <section key={day} aria-label={label}>
      <div className="flex items-baseline justify-between gap-2 border-b border-slate-800 pb-1.5 mb-3">
        <h4 className="text-sm font-semibold text-white">{label}</h4>
        <span className="text-xs text-slate-500">{daySlots.length} {daySlots.length === 1 ? 'slot' : 'slots'}</span>
      </div>
      <div className="flex flex-col gap-3">
        {daySlots.map(renderSlot)}
      </div>
    </section>
  );

  // Calendar: the picked month, else the month of the first slot the list starts with, else this month
  const shownMonth = month ?? listDays[0]?.day.slice(0, 7) ?? today.slice(0, 7);
  const [year, monthNumber] = shownMonth.split('-').map(Number);
  const daysInMonth = new Date(year, monthNumber, 0).getDate();
  const monthDays = Array.from({ length: daysInMonth }, (_, i) => `${shownMonth}-${String(i + 1).padStart(2, '0')}`);
  // The picked day when it is in this month, else this month's first day with slots
  const shownDay = pickedDay?.startsWith(shownMonth) ? pickedDay : monthDays.find(d => byDay.has(d)) ?? null;
  const shownDayEntry = shownDay ? byDay.get(shownDay) : undefined;
  const monthSlotCount = monthDays.reduce((n, d) => n + (byDay.get(d)?.slots.length ?? 0), 0);
  const goToMonth = (ym: string) => { setMonth(ym); setPickedDay(null); };
  // A day's slots by status, for its box on the calendar
  const slotCounts = (day: string) => {
    const slotsOn = byDay.get(day)?.slots ?? [];
    const assigned = slotsOn.filter(s => s.status === 'Assigned').length;
    const closed = slotsOn.filter(s => s.status === 'Closed').length;
    return { total: slotsOn.length, open: slotsOn.length - assigned - closed, assigned, closed };
  };

  const toggleButton = (value: View, label: string, Icon: typeof List) => (
    <button
      type="button"
      onClick={() => setView(value)}
      aria-pressed={view === value}
      className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition ${view === value ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}`}>
      <Icon size={13} /> {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-blue-400">Available Polygraph Slots & Client Assignment</h3>
        <div role="group" aria-label="Schedule view" className="flex bg-slate-900 border border-slate-700 rounded-lg p-0.5">
          {toggleButton('list', 'List', List)}
          {toggleButton('calendar', 'Calendar', CalendarDays)}
        </div>
      </div>
      {allSlots.length > 0 && (
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search slots..."
            title="Search by location, date, examiner, client, or status (open, assigned, closed)"
            aria-label="Search polygraph slots"
            className="w-full bg-slate-950 border border-slate-700 rounded p-2.5 pl-9 text-white text-xs placeholder-slate-500"
          />
        </div>
      )}
      {view === 'list' ? (
        <>
          {earlierDays && pastCount > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
              <span>{earlierDays.showing ? `Showing ${pastCount} slot${pastCount === 1 ? '' : 's'} from earlier days.` : `Starting from today. ${pastCount} slot${pastCount === 1 ? '' : 's'} from earlier days hidden.`}</span>
              <button type="button" onClick={earlierDays.onToggle} className="text-blue-400 hover:text-blue-300 font-medium">
                {earlierDays.showing ? 'Hide earlier days' : 'Show earlier days'}
              </button>
            </div>
          )}
          {listDays.length === 0 ? (
            <p className="text-xs text-slate-500 italic">{noMatchReason ? `No slots ${noMatchReason}.` : 'No available slots scheduled.'}</p>
          ) : (
            <div className="space-y-6">
              {listDays.map(daySection)}
            </div>
          )}
        </>
      ) : (
        <div className="space-y-4">
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 sm:p-4">
            <MonthCalendar
              month={shownMonth}
              today={today}
              onMonth={goToMonth}
              onToday={() => { setMonth(today.slice(0, 7)); setPickedDay(today); }}
              summary={monthSlotCount === 0 ? (noMatchReason ? `No slots ${noMatchReason} this month` : 'No slots this month') : `${monthSlotCount} ${monthSlotCount === 1 ? 'slot' : 'slots'} this month`}
              pickedDay={shownDay}
              onPickDay={pickDay}
              dayLabel={day => {
                const c = slotCounts(day);
                const summary = c.total ? [c.open && `${c.open} open`, c.assigned && `${c.assigned} assigned`, c.closed && `${c.closed} closed`].filter(Boolean).join(', ') : 'no slots';
                return `${new Date(year, monthNumber - 1, Number(day.slice(8))).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}: ${summary}`;
              }}
              renderDay={day => {
                const { open, assigned, closed } = slotCounts(day);
                return (
                  <>
                    {open > 0 && <span className={`text-[10px] sm:text-[11px] leading-tight rounded border px-1 truncate ${TONE_CHIP.available}`}>{open}<span className="hidden sm:inline"> open</span></span>}
                    {assigned > 0 && <span className={`text-[10px] sm:text-[11px] leading-tight rounded border px-1 truncate ${TONE_CHIP.booked}`}>{assigned}<span className="hidden sm:inline"> assigned</span></span>}
                    {closed > 0 && <span className={`text-[10px] sm:text-[11px] leading-tight rounded border px-1 truncate ${TONE_CHIP.closed}`}>{closed}<span className="hidden sm:inline"> closed</span></span>}
                  </>
                );
              }}
              legend={<CalendarLegend tones={['available', 'booked', 'closed']} labels={{ available: 'Open slot', booked: 'Client assigned', closed: 'Closed, not used' }} />}
            />
          </div>
          <div ref={dayDetailsRef}>
            {shownDayEntry ? daySection(shownDayEntry) : shownDay ? (
              <p className="text-xs text-slate-500 italic">No slots on {new Date(year, monthNumber - 1, Number(shownDay.slice(8))).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}{noMatchReason ? ` that ${noMatchReason}` : ''}.</p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
