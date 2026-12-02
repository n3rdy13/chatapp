import { useEffect, useState } from 'react';

// Routes live after the # (e.g. #/chats/abc), so the server only ever serves "/".
export type Route =
  | { name: 'chats' }
  | { name: 'chat'; id: string }
  | { name: 'characters' }
  | { name: 'settings' };

function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'chats' && parts[1]) return { name: 'chat', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'characters') return { name: 'characters' };
  if (parts[0] === 'settings') return { name: 'settings' };
  return { name: 'chats' };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parse(location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return route;
}

export const go = (path: string) => {
  location.hash = path;
};
