import { useState, type ReactNode } from 'react';
import { useApp } from '../state';
import type { LibrarySection } from '../router';
import { AdultBadge, AdultLockButton, Header, Icon, IconButton } from '../ui';

const sectionNames: Record<LibrarySection, string> = {
  characters: 'Characters',
  scenarios: 'Scenarios',
  lorebooks: 'Lorebooks',
  rulebooks: 'Rulebooks',
};

export interface AddAction {
  label: string;
  icon: 'edit' | 'upload';
  onClick: () => void;
}

// The Library header: title, lock, a + button (or menu), and the section switcher under it.
export function LibraryHeader({ section, add }: { section: LibrarySection; add: AddAction[] }) {
  const [menu, setMenu] = useState(false);
  const right =
    add.length === 1 ? (
      <IconButton icon="plus" label={add[0].label} onClick={add[0].onClick} />
    ) : (
      <div className="menu-wrap">
        <IconButton icon="plus" label={`Add to ${sectionNames[section]}`} onClick={() => setMenu((m) => !m)} />
        {menu && (
          <div className="menu" onMouseLeave={() => setMenu(false)}>
            {add.map((a) => (
              <button
                key={a.label}
                type="button"
                onClick={() => {
                  setMenu(false);
                  a.onClick();
                }}
              >
                <Icon name={a.icon} size={18} /> {a.label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  return (
    <>
      <Header title="Library" left={<AdultLockButton />} right={right} />
      <nav className="segments" aria-label="Library sections">
        {(Object.keys(sectionNames) as LibrarySection[]).map((s) => (
          <a key={s} href={`#/library/${s}`} className={s === section ? 'current' : ''} aria-current={s === section ? 'page' : undefined}>
            {sectionNames[s]}
          </a>
        ))}
      </nav>
    </>
  );
}

// A checklist for choosing several things. With `numbered`, the order you tick them is kept
// and shown (used for a scenario's cast).
export function MultiPick({
  items,
  value,
  onChange,
  numbered,
  empty,
}: {
  items: { id: string; name: string; adult?: boolean; sub?: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
  numbered?: boolean;
  empty: ReactNode;
}) {
  if (!items.length) return <p className="hint">{empty}</p>;
  return (
    <ul className="checklist">
      {items.map((it) => {
        const pos = value.indexOf(it.id);
        return (
          <li key={it.id}>
            <label>
              <input
                type="checkbox"
                checked={pos >= 0}
                onChange={(e) => onChange(e.target.checked ? [...value, it.id] : value.filter((v) => v !== it.id))}
              />
              <span className="grow">
                {it.name} {it.adult && <AdultBadge />}
                {it.sub && <span className="checklist-sub">{it.sub}</span>}
              </span>
              {numbered && pos >= 0 && <span className="order">{pos + 1}</span>}
            </label>
          </li>
        );
      })}
    </ul>
  );
}

export function AdultToggle({ checked, onChange, what }: { checked: boolean; onChange: (v: boolean) => void; what: string }) {
  const { adultUnlocked } = useApp();
  return (
    <>
      <label className={`toggle${adultUnlocked ? '' : ' disabled'}`}>
        <input type="checkbox" checked={checked} disabled={!adultUnlocked} onChange={(e) => onChange(e.target.checked)} />
        <span>Adult (18+) {what}</span>
      </label>
      <p className="hint">
        {adultUnlocked
          ? `Adult ${what}s stay hidden whenever the adult profile is locked.`
          : `Unlock the adult profile (lock icon at the top) to make an adult ${what}.`}
      </p>
    </>
  );
}
