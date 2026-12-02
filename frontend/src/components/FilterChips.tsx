import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, X } from 'lucide-react';
import QuickRanges from './reports/QuickRanges';
import { todayLocal } from '../hooks/useGroupCheckIn';
import { RANGE_LABEL, activeRange, type RangeKey } from '../utils/dateRanges';

// One filter in a FilterChips row. "multi" picks any number of values (none picked means All); "single" picks one
// choice, with '' meaning All.
export type ChipFilter =
  | {
    key: string;
    label: string;
    kind: 'multi';
    options: string[];
    selected: string[];
    onChange: (selected: string[]) => void;
    // How an option is shown (the stored value stays the same)
    optionLabel?: (value: string) => string;
  }
  | {
    key: string;
    label: string;
    kind: 'single';
    options: { value: string; label: string }[];
    value: string;
    onChange: (value: string) => void;
  }
  | {
    // A date range; from and to are YYYY-MM-DD, '' for open-ended
    key: string;
    label: string;
    kind: 'dates';
    from: string;
    to: string;
    // One-click ranges offered above the date boxes ("This Month", ...); the chip names the one in use
    quickRanges?: RangeKey[];
    onChange: (from: string, to: string) => void;
  };

interface Props {
  filters: ChipFilter[];
  // Shown when the filters differ from the page's defaults
  canReset: boolean;
  onReset: () => void;
  // Anything else for the row (e.g. a sort picker on phones), placed before the chips
  children?: React.ReactNode;
}

const isActive = (f: ChipFilter) => (f.kind === 'multi' ? f.selected.length > 0 : f.kind === 'dates' ? !!(f.from || f.to) : f.value !== '');
// "2026-11-03" -> "11/3/2026"
const shortDate = (ymd: string) => {
  const [y, m, d] = ymd.split('-');
  return `${Number(m)}/${Number(d)}/${y}`;
};
const summaryOf = (f: ChipFilter) => {
  if (f.kind === 'dates') {
    const quick = f.quickRanges && activeRange(f.quickRanges, f.from, f.to, todayLocal());
    if (quick) return RANGE_LABEL[quick];
    if (f.from && f.to) return f.from === f.to ? shortDate(f.from) : `${shortDate(f.from)} – ${shortDate(f.to)}`;
    if (f.from) return `From ${shortDate(f.from)}`;
    if (f.to) return `Through ${shortDate(f.to)}`;
    return 'Any';
  }
  if (f.kind === 'single') return f.options.find(o => o.value === f.value)?.label ?? 'All';
  const label = f.optionLabel ?? (v => v);
  if (f.selected.length === 0) return 'All';
  if (f.selected.length <= 2) return f.selected.map(label).join(', ');
  return `${label(f.selected[0])} +${f.selected.length - 1}`;
};
const clear = (f: ChipFilter) => (f.kind === 'multi' ? f.onChange([]) : f.kind === 'dates' ? f.onChange('', '') : f.onChange(''));

// Menu panel under a chip or the + Filter button. On phones it sits across the screen instead.
const MENU_CLASS = 'absolute left-0 z-30 mt-1 w-64 max-md:fixed max-md:z-50 max-md:top-16 max-md:inset-x-4 max-md:w-auto max-md:mt-0 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl p-1';
const ROW_CLASS = 'flex items-center gap-2 px-2 py-1.5 max-md:py-2.5 max-md:text-sm rounded text-xs text-slate-200 hover:bg-slate-800 cursor-pointer w-full text-left';

// The choices for one filter
function FilterMenu({ filter, onDone }: { filter: ChipFilter; onDone: () => void }) {
  const [search, setSearch] = useState('');
  if (filter.kind === 'dates') {
    const inputClass = 'block mt-1 w-full h-9 bg-slate-950 border border-slate-700 rounded-lg px-3 text-xs text-slate-200';
    return (
      <div className="p-2 space-y-2">
        {filter.quickRanges && <QuickRanges from={filter.from} to={filter.to} onPick={(f, t) => { filter.onChange(f, t); onDone(); }} ranges={filter.quickRanges} compact />}
        <label className="block text-xs text-slate-400">From
          <input type="date" value={filter.from} max={filter.to || undefined} onChange={(e) => filter.onChange(e.target.value, filter.to)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400">Through
          <input type="date" value={filter.to} min={filter.from || undefined} onChange={(e) => filter.onChange(filter.from, e.target.value)} className={inputClass} />
        </label>
        <button type="button" onClick={onDone} className="w-full bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg py-1.5 text-xs font-semibold">Done</button>
      </div>
    );
  }
  if (filter.kind === 'single') {
    return (
      <div role="listbox" aria-label={filter.label}>
        {[{ value: '', label: 'All' }, ...filter.options].map(o => (
          <button key={o.value} type="button" role="option" aria-selected={filter.value === o.value}
            onClick={() => { filter.onChange(o.value); onDone(); }} className={ROW_CLASS}>
            <Check size={13} className={`shrink-0 ${filter.value === o.value ? 'text-blue-400' : 'invisible'}`} />
            <span className="truncate">{o.label}</span>
          </button>
        ))}
      </div>
    );
  }
  const label = filter.optionLabel ?? (v => v);
  const picked = new Set(filter.selected);
  const toggle = (value: string) => filter.onChange(picked.has(value) ? filter.selected.filter(v => v !== value) : [...filter.selected, value]);
  // Picked values that aren't offered any more (another filter changed) still show, so they can be unticked
  const all = [...filter.options, ...filter.selected.filter(v => !filter.options.includes(v))];
  const term = search.trim().toLowerCase();
  const shown = term ? all.filter(v => label(v).toLowerCase().includes(term)) : all;
  return (
    <>
      {all.length > 12 && (
        <input type="search" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${filter.label.toLowerCase()}...`}
          className="w-full mb-1 bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-xs text-white placeholder-slate-500" />
      )}
      <div role="listbox" aria-multiselectable="true" aria-label={filter.label} className="max-h-72 max-md:max-h-[60dvh] overflow-y-auto">
        {shown.map(value => (
          <label key={value} role="option" aria-selected={picked.has(value)} className={ROW_CLASS}>
            <input type="checkbox" checked={picked.has(value)} onChange={() => toggle(value)} className="accent-blue-500" />
            <span className="truncate">{label(value)}</span>
          </label>
        ))}
        {shown.length === 0 && <p className="px-2 py-2 text-xs text-slate-500">No matches.</p>}
      </div>
    </>
  );
}

// Closes on a click outside the given element or on Escape
function useDismiss(open: boolean, box: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, box, close]);
}

function Chip({ filter, open, onOpen, onClose }: { filter: ChipFilter; open: boolean; onOpen: () => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useDismiss(open, box, onClose);
  const active = isActive(filter);
  return (
    <div ref={box} className="relative">
      <div className={`flex items-center rounded-full border text-xs ${active ? 'bg-blue-500/10 border-blue-500/40 text-blue-200' : 'bg-slate-950 border-slate-700 border-dashed text-slate-300'}`}>
        <button type="button" onClick={open ? onClose : onOpen} aria-haspopup="listbox" aria-expanded={open}
          className="flex items-center gap-1 pl-3 pr-2 py-1 max-w-[18rem]">
          <span className="text-slate-400 whitespace-nowrap">{filter.label}:</span>
          <span className="truncate font-semibold">{summaryOf(filter)}</span>
          <ChevronDown size={12} className="shrink-0 opacity-60" />
        </button>
        <button type="button" onClick={() => { clear(filter); onClose(); }} aria-label={`Remove the ${filter.label} filter`}
          className="pr-2.5 pl-0.5 py-1 opacity-60 hover:opacity-100">
          <X size={12} />
        </button>
      </div>
      {open && <div className={MENU_CLASS}><FilterMenu filter={filter} onDone={onClose} /></div>}
    </div>
  );
}

// A row of filter chips: only filters in use show as chips (each opens its choices; × removes it), "+ Filter" adds
// another, and Reset goes back to the page's defaults.
export default function FilterChips({ filters, canReset, onReset, children }: Props) {
  // The chip whose menu is open, and filters just added from + Filter that have nothing picked yet
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const addBox = useRef<HTMLDivElement>(null);
  const closeAdd = () => setAdding(false);
  useDismiss(adding, addBox, closeAdd);

  const shown = filters.filter(f => isActive(f) || added.includes(f.key));
  // + Filter leaves out a filter with nothing to choose (e.g. no payment methods recorded for this client)
  const available = filters.filter(f => !shown.includes(f) && (f.kind === 'dates' || f.options.length > 0));
  // Closing a chip that still has nothing picked takes it away again
  const closeChip = () => { setOpenKey(null); setAdded([]); };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      {shown.map(f => (
        <Chip key={f.key} filter={f} open={openKey === f.key} onOpen={() => setOpenKey(f.key)} onClose={closeChip} />
      ))}
      {available.length > 0 && (
        <div ref={addBox} className="relative">
          <button type="button" onClick={() => setAdding(a => !a)} aria-haspopup="menu" aria-expanded={adding}
            className="flex items-center gap-1 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white px-3 py-1 text-xs font-semibold">
            <Plus size={12} /> Filter
          </button>
          {adding && (
            <div role="menu" className={MENU_CLASS}>
              {available.map(f => (
                <button key={f.key} type="button" role="menuitem" className={ROW_CLASS}
                  onClick={() => { setAdding(false); setAdded([f.key]); setOpenKey(f.key); }}>
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {canReset && (
        <button type="button" onClick={() => { setOpenKey(null); setAdded([]); onReset(); }}
          className="ml-auto text-xs text-slate-400 hover:text-white underline-offset-2 hover:underline whitespace-nowrap">
          Reset filters
        </button>
      )}
    </div>
  );
}
