import { useEffect, useState } from 'react';

export type Route = { kind: 'overview' } | { kind: 'admins' } | { kind: 'search'; list: 'users' | 'groups' } | { kind: 'user'; id: string } | { kind: 'group'; name: string };

export function isAuditPath(path: string): boolean {
  return /^\/audit\/?$/.test(path);
}

export function routeOf(path: string): Route {
  if (/^\/users\/?$/.test(path)) return { kind: 'search', list: 'users' };
  if (/^\/groups\/?$/.test(path)) return { kind: 'search', list: 'groups' };
  if (/^\/admins\/?$/.test(path)) return { kind: 'admins' };
  const m = /^\/users\/([0-9a-f-]{36})\/?$/i.exec(path);
  if (m) return { kind: 'user', id: m[1].toLowerCase() };
  const g = /^\/groups\/([^/]+)\/?$/.exec(path);
  if (g) {
    try {
      return { kind: 'group', name: decodeURIComponent(g[1]).toLowerCase() };
    } catch {
      return { kind: 'overview' };
    }
  }
  return { kind: 'overview' };
}

const EVENT = 'admin:navigate';

export function go(path: string): void {
  if (window.location.pathname === path) return;
  window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(EVENT));
  window.scrollTo(0, 0);
}

export function userPath(id: string): string {
  return `/users/${id}`;
}

export function groupPath(name: string): string {
  return `/groups/${encodeURIComponent(name)}`;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => routeOf(window.location.pathname));
  useEffect(() => {
    const sync = () => setRoute(routeOf(window.location.pathname));
    window.addEventListener('popstate', sync);
    window.addEventListener(EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(EVENT, sync);
    };
  }, []);
  return route;
}

export function linkClick(path: string) {
  return (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(path);
  };
}
