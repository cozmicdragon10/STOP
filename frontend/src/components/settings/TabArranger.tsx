import { useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Lock, RotateCcw } from 'lucide-react';
import type { NavItem } from '../BarTabs';
import { ALWAYS_SHOWN_TABS, DEFAULT_NAV_LAYOUT, isDefaultNavLayout, moveTab, toggleTab } from '../../utils/navLayout';
import type { NavLayout } from '../../utils/navLayout';

interface Props {
  // Every tab the account can open, in its current order, including removed ones
  items: NavItem[];
  layout: NavLayout;
  onChange: (layout: NavLayout) => void;
}

// Settings > My Tabs (Business Administrators and DEV): tick main tabs on or off the bar, and drag or use the arrows to
// reorder them. Changes show on the bar right away.
export default function TabArranger({ items, layout, onChange }: Props) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const move = (from: number, to: number) => onChange(moveTab(layout, items.map(i => i.tab), from, to));
  const endDrag = () => { setDragIndex(null); setOverIndex(null); };
  const arrow = 'p-1.5 rounded text-slate-400 hover:text-white hover:bg-slate-700 disabled:opacity-30 disabled:pointer-events-none';

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 md:p-6 shadow-xl space-y-4 self-start">
      <div className="border-b border-slate-800 pb-3 flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-white">My Tabs</h2>
        <button
          type="button"
          onClick={() => onChange(DEFAULT_NAV_LAYOUT)}
          disabled={isDefaultNavLayout(layout)}
          className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-white disabled:opacity-40 disabled:pointer-events-none"
        >
          <RotateCcw size={12} /> Reset Tabs
        </button>
      </div>
      <p className="text-xs text-slate-400">Untick a tab to remove it from the main tab bar. Drag or use the arrows to change the order.</p>
      <ul className="space-y-1">
        {items.map((item, i) => {
          const fixed = ALWAYS_SHOWN_TABS.includes(item.tab);
          const shown = !layout.hidden.includes(item.tab);
          return (
            <li
              key={item.tab}
              draggable
              onDragStart={(e) => { setDragIndex(i); e.dataTransfer.effectAllowed = 'move'; }}
              onDragOver={(e) => { if (dragIndex === null) return; e.preventDefault(); setOverIndex(i); }}
              onDrop={(e) => { e.preventDefault(); if (dragIndex !== null) move(dragIndex, i); endDrag(); }}
              onDragEnd={endDrag}
              className={`flex items-center gap-2 px-2 py-1 rounded border text-sm ${dragIndex === i ? 'opacity-40' : ''} ${overIndex === i && dragIndex !== null && dragIndex !== i ? 'bg-blue-500/15 border-blue-500/40' : 'bg-slate-950 border-slate-800'}`}
            >
              <GripVertical size={14} className="shrink-0 text-slate-500 cursor-grab" />
              <label className={`flex-1 flex items-center gap-2 min-w-0 ${shown ? 'text-slate-200' : 'text-slate-500'} ${fixed ? '' : 'cursor-pointer'}`}>
                <input type="checkbox" checked={shown} disabled={fixed} onChange={() => onChange(toggleTab(layout, item.tab))} className="accent-blue-500" />
                <item.icon size={16} />
                <span className="truncate">{item.label}</span>
                {fixed && <Lock size={12} className="shrink-0 text-slate-500" aria-label="Can't be removed" />}
              </label>
              <button type="button" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move ${item.label} earlier`} title="Move earlier" className={arrow}><ArrowUp size={14} /></button>
              <button type="button" onClick={() => move(i, i + 1)} disabled={i === items.length - 1} aria-label={`Move ${item.label} later`} title="Move later" className={arrow}><ArrowDown size={14} /></button>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-slate-400">Removed tabs can still be opened from Sections on the Home page. This changes only your own tabs, and is remembered on this computer.</p>
    </div>
  );
}
