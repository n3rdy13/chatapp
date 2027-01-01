import { useEffect, useState } from 'react';

export type LibrarySection = 'characters' | 'scenarios' | 'lorebooks' | 'rulebooks' | 'personas' | 'generators';
const sections: LibrarySection[] = ['characters', 'scenarios', 'lorebooks', 'rulebooks', 'personas', 'generators'];

// Routes live after the # (e.g. #/chats/abc), so the server only ever serves "/".
export type Route =
  | { name: 'chats' }
  | { name: 'chat'; id: string }
  | { name: 'story'; id: string }
  | { name: 'library'; section: LibrarySection }
  | { name: 'create' }
  | { name: 'settings' }
  | { name: 'assistant' }
  | { name: 'assistantThread'; id: string };

function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'chats' && parts[1]) return { name: 'chat', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'stories' && parts[1]) return { name: 'story', id: decodeURIComponent(parts[1]) };
  // #/characters is the old address of the Library tab.
  if (parts[0] === 'characters') return { name: 'library', section: 'characters' };
  if (parts[0] === 'library') {
    const section = sections.find((s) => s === parts[1]) ?? 'characters';
    return { name: 'library', section };
  }
  if (parts[0] === 'create') return { name: 'create' };
  if (parts[0] === 'settings') return { name: 'settings' };
  if (parts[0] === 'assistant' && parts[1]) return { name: 'assistantThread', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'assistant') return { name: 'assistant' };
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
