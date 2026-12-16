// A Business Administrator's or DEV account's own arrangement of the main tabs (Settings > My Tabs): their order, and the
// ones taken off the bar. It only changes what the bar and the phone Menu show, not what the account can open: Home's
// Sections list still has every tab. Remembered in this browser for each account, so it never changes anyone else's tabs.

export interface NavLayout {
  order: string[];
  hidden: string[];
}

export const DEFAULT_NAV_LAYOUT: NavLayout = { order: [], hidden: [] };

// Can be moved but not removed: Home lists the removed tabs, and Settings is where they're put back
export const ALWAYS_SHOWN_TABS: readonly string[] = ['home', 'settings'];

export const canArrangeTabs = (role: string | undefined): boolean => role === 'Business Administrator';

const storageKey = (email: string) => `navLayout:${email.toLowerCase()}`;

const strings = (value: unknown): string[] =>
  [...new Set((Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string'))];

export const parseNavLayout = (json: string | null): NavLayout => {
  try {
    const saved = JSON.parse(json || '{}');
    return { order: strings(saved?.order), hidden: strings(saved?.hidden).filter(t => !ALWAYS_SHOWN_TABS.includes(t)) };
  } catch {
    return DEFAULT_NAV_LAYOUT;
  }
};

export const readNavLayout = (email: string): NavLayout => {
  try {
    return parseNavLayout(localStorage.getItem(storageKey(email)));
  } catch {
    return DEFAULT_NAV_LAYOUT; // storage unavailable
  }
};

export const writeNavLayout = (email: string, layout: NavLayout): void => {
  try {
    if (isDefaultNavLayout(layout)) localStorage.removeItem(storageKey(email));
    else localStorage.setItem(storageKey(email), JSON.stringify(layout));
  } catch {
    // storage unavailable: the arrangement lasts until the page is reloaded
  }
};

export const isDefaultNavLayout = (layout: NavLayout): boolean => layout.order.length === 0 && layout.hidden.length === 0;

// The items in the saved order. Tabs the layout doesn't know (added to the app since) follow at the end, showing.
export const orderTabs = <T extends { tab: string }>(items: T[], layout: NavLayout): T[] => {
  const place = (item: T) => {
    const i = layout.order.indexOf(item.tab);
    return i === -1 ? layout.order.length : i;
  };
  return [...items].sort((a, b) => place(a) - place(b));
};

// Moves the tab at index from to index to. tabs: every tab the account has, as now ordered.
export const moveTab = (layout: NavLayout, tabs: string[], from: number, to: number): NavLayout => {
  if (from === to || from < 0 || to < 0 || from >= tabs.length || to >= tabs.length) return layout;
  const order = [...tabs];
  const [tab] = order.splice(from, 1);
  order.splice(to, 0, tab);
  return { ...layout, order };
};

// Takes a tab off the bar, or puts it back where it was
export const toggleTab = (layout: NavLayout, tab: string): NavLayout => {
  if (ALWAYS_SHOWN_TABS.includes(tab)) return layout;
  const hidden = layout.hidden.includes(tab) ? layout.hidden.filter(t => t !== tab) : [...layout.hidden, tab];
  return { ...layout, hidden };
};
