import { useMemo, useState } from 'react';
import { DEFAULT_NAV_LAYOUT, canArrangeTabs, readNavLayout, writeNavLayout } from '../utils/navLayout';
import type { NavLayout } from '../utils/navLayout';

// The signed-in account's arrangement of the main tabs (utils/navLayout.ts). Roles that can't arrange them, and nobody
// signed in, get the standard tabs.
export function useNavLayout(user: { employeeemail: string; role: string } | null) {
  const email = user && canArrangeTabs(user.role) ? user.employeeemail : null;
  const stored = useMemo(() => (email ? readNavLayout(email) : DEFAULT_NAV_LAYOUT), [email]);
  // Changes made since sign-in, with whose they are: someone else signing in on this page gets their own
  const [changed, setChanged] = useState<{ email: string; layout: NavLayout } | null>(null);
  const layout = email && changed?.email === email ? changed.layout : stored;
  const setLayout = (next: NavLayout) => {
    if (!email) return;
    setChanged({ email, layout: next });
    writeNavLayout(email, next);
  };
  return { layout, setLayout };
}
