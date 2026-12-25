import type { LibrarySection } from '../router';
import { Characters } from './Characters';
import { Scenarios } from './Scenarios';
import { Lorebooks } from './Lorebooks';
import { Rulebooks } from './Rulebooks';
import { Personas } from './Personas';

// The Library tab: characters, scenarios, lorebooks, rulebooks and your personas.
export function Library({ section }: { section: LibrarySection }) {
  if (section === 'scenarios') return <Scenarios />;
  if (section === 'lorebooks') return <Lorebooks />;
  if (section === 'rulebooks') return <Rulebooks />;
  if (section === 'personas') return <Personas />;
  return <Characters />;
}
