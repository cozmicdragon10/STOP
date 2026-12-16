import { describe, expect, it } from 'vitest';
import { DEFAULT_NAV_LAYOUT, canArrangeTabs, moveTab, orderTabs, parseNavLayout, toggleTab } from './navLayout';

const items = ['home', 'clients', 'groups', 'settings'].map(tab => ({ tab }));
const tabs = (list: { tab: string }[]) => list.map(i => i.tab);

describe('navLayout', () => {
  it('is for Business Administrators (a DEV account signs in as one) only', () => {
    expect(canArrangeTabs('Business Administrator')).toBe(true);
    for (const role of ['Office Admin', 'Counselor', 'Polygrapher', undefined]) expect(canArrangeTabs(role)).toBe(false);
  });

  it('keeps the standard order until something is moved', () => {
    expect(tabs(orderTabs(items, DEFAULT_NAV_LAYOUT))).toEqual(['home', 'clients', 'groups', 'settings']);
  });

  it('moves a tab either way and ignores moves off the ends', () => {
    const moved = moveTab(DEFAULT_NAV_LAYOUT, tabs(items), 2, 0);
    expect(tabs(orderTabs(items, moved))).toEqual(['groups', 'home', 'clients', 'settings']);
    expect(moveTab(DEFAULT_NAV_LAYOUT, tabs(items), 0, 3).order).toEqual(['clients', 'groups', 'settings', 'home']);
    expect(moveTab(moved, tabs(items), 0, -1)).toBe(moved);
    expect(moveTab(moved, tabs(items), 3, 4)).toBe(moved);
  });

  it('removes a tab and puts it back, but never Home or Settings', () => {
    const removed = toggleTab(DEFAULT_NAV_LAYOUT, 'groups');
    expect(removed.hidden).toEqual(['groups']);
    expect(toggleTab(removed, 'groups').hidden).toEqual([]);
    expect(toggleTab(DEFAULT_NAV_LAYOUT, 'settings').hidden).toEqual([]);
    expect(parseNavLayout('{"hidden":["home","settings","groups"]}').hidden).toEqual(['groups']);
  });

  it('puts tabs added to the app later at the end, and skips ones that are gone', () => {
    const layout = { order: ['old', 'settings', 'clients', 'home'], hidden: ['old'] };
    expect(tabs(orderTabs(items, layout))).toEqual(['settings', 'clients', 'home', 'groups']);
  });

  it('falls back to the standard tabs when the saved layout is unreadable', () => {
    for (const bad of [null, '', 'nope', 'null', '[]', '{"order":5,"hidden":[1]}']) {
      expect(parseNavLayout(bad)).toEqual({ order: [], hidden: [] });
    }
  });
});
