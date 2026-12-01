import FilterChips from '../FilterChips';
import type { ChipFilter } from '../FilterChips';
import type { RangeKey } from '../../utils/dateRanges';

// A client's history runs for years, so months and years rather than days and weeks
const CLIENT_RECORD_RANGES: RangeKey[] = ['thisMonth', 'lastMonth', 'thisYear', 'lastYear'];

export interface RecordFilterSelect {
  label: string;
  value: string;
  onChange: (value: string) => void;
  // Kept for callers; a chip with nothing picked simply isn't shown, so All needs no label of its own
  allLabel: string;
  options: string[];
}

interface Props {
  search: string;
  onSearch: (value: string) => void;
  searchPlaceholder: string;
  selects: RecordFilterSelect[];
  // YYYY-MM-DD, inclusive; '' means open-ended
  from: string;
  to: string;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
  sort: string;
  onSort: (value: string) => void;
  sortOptions: { value: string; label: string }[];
  onClear: () => void;
}

// Search, filter chips (the dropdown filters and a date range with quick picks) and sort for a client's record lists
// (attendance, case notes, financial ledger). Each tab shows its own "Showing x of y" count.
export default function RecordFilterBar({ search, onSearch, searchPlaceholder, selects, from, to, onFrom, onTo, sort, onSort, sortOptions, onClear }: Props) {
  const active = !!(search.trim() || from || to || selects.some(s => s.value));
  const chips: ChipFilter[] = [
    ...selects.map((s): ChipFilter => ({
      key: s.label, label: s.label, kind: 'single', value: s.value, onChange: s.onChange,
      options: s.options.map(o => ({ value: o, label: o })),
    })),
    {
      key: 'dates', label: 'Dates', kind: 'dates', from, to, quickRanges: CLIENT_RECORD_RANGES,
      onChange: (f, t) => { onFrom(f); onTo(t); },
    },
  ];

  return (
    <div className="space-y-2">
      <input
        type="search"
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        placeholder={`Search: ${searchPlaceholder}`}
        aria-label="Search"
        className="w-full h-8 bg-slate-950 border border-slate-700 rounded-lg px-2.5 text-xs text-slate-200 placeholder-slate-500"
      />
      <FilterChips filters={chips} canReset={active} onReset={onClear}>
        <label className="flex items-center gap-1 rounded-full border border-slate-700 bg-slate-950 pl-3 pr-1 text-xs text-slate-400">
          Sort:
          <select value={sort} onChange={(e) => onSort(e.target.value)} className="bg-transparent py-1 pr-1 text-xs font-semibold text-slate-200 focus:outline-none">
            {sortOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
      </FilterChips>
    </div>
  );
}
