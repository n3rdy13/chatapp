import type { LibrarySection } from '../router';
import { Characters } from './Characters';
import { Scenarios } from './Scenarios';
import { Lorebooks } from './Lorebooks';
import { Rulebooks } from './Rulebooks';

// The Library tab: characters, scenarios, lorebooks and rulebooks.
export function Library({ section }: { section: LibrarySection }) {
  if (section === 'scenarios') return <Scenarios />;
  if (section === 'lorebooks') return <Lorebooks />;
  if (section === 'rulebooks') return <Rulebooks />;
  return <Characters />;
}
