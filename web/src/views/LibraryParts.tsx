import { useEffect, useState, type ReactNode } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import type { LibrarySection } from '../router';
import type { LibraryKind, Owned } from '../types';
import { AdultBadge, Header, Icon, IconButton } from '../ui';

const sectionNames: Record<LibrarySection, string> = {
  characters: 'Characters',
  scenarios: 'Scenarios',
  lorebooks: 'Lorebooks',
  rulebooks: 'Rulebooks',
  personas: 'Personas',
  generators: 'Generators',
};

export interface AddAction {
  label: string;
  icon: 'edit' | 'upload' | 'search' | 'copy';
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
      <Header title="Library" right={right} />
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
          ? `Adult ${what}s stay hidden whenever Adult mode is off.`
          : `Turn on Adult mode in Settings to make an adult ${what}.`}
      </p>
    </>
  );
}

// Next to a name in a list: "Shared" on your things the other person can use, or whose it is.
export function OwnerTag({ item }: { item: Owned }) {
  if (item.mine === false) return <span className="owner-tag from">From {item.owner_name ?? 'the other person'}</span>;
  if (item.shared) return <span className="owner-tag">Shared</span>;
  return null;
}

// Is this something shared with you (so you can use it but not change it)?
export const readOnly = (item: Owned | null | undefined) => item?.mine === false;

// The other person's name (for "Share with Stacey"), or null when you're the only one.
let otherCache: { me: string; name: Promise<string | null> } | null = null;
function useOtherPerson() {
  const { me } = useApp();
  const [name, setName] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!me) return;
    if (otherCache?.me !== me.id) {
      otherCache = { me: me.id, name: api.users().then((users) => users.find((u) => u.id !== me.id)?.name ?? null, () => null) };
    }
    void otherCache.name.then(setName);
  }, [me]);
  return name;
}

// In an editor: share your thing with the other person, or (when it was shared with you)
// say whose it is and offer your own copy.
const KIND_WORD: Record<LibraryKind, string> = {
  characters: 'character',
  scenarios: 'scenario',
  lorebooks: 'lorebook',
  rulebooks: 'rulebook',
  generators: 'generator',
};
const SHARES_TOO: Partial<Record<LibraryKind, string>> = {
  scenarios: ' Its characters, lorebooks and rulebook are shared too, so they can play it.',
  characters: ' Its lorebooks are shared too.',
};

export function Sharing<T>({
  kind,
  item,
  onCopied,
}: {
  kind: LibraryKind;
  item: Owned & { id: string; name: string };
  onCopied: (copy: T) => void;
}) {
  const other = useOtherPerson();
  const [shared, setShared] = useState(!!item.shared);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const word = KIND_WORD[kind];

  if (readOnly(item)) {
    const copy = async () => {
      setBusy(true);
      setError(null);
      try {
        onCopied(await api.copyItem<T>(kind, item.id));
      } catch (e) {
        setError(errorText(e));
        setBusy(false);
      }
    };
    return (
      <div className="shared-note">
        <p>
          <strong>{item.owner_name ?? 'The other person'}</strong> shared this {word} with you. You can use it, but only they can
          change it. Make a copy to change your own version.
        </p>
        <button type="button" className="secondary" disabled={busy} onClick={() => void copy()}>
          {busy ? 'Copying…' : 'Make a copy'}
        </button>
        {error && <p className="form-error">{error}</p>}
      </div>
    );
  }

  const toggle = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setShared((await api.setSharing(kind, item.id, on)).shared);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  if (other === undefined) return null;
  return (
    <div className="field">
      <label className={`toggle${other ? '' : ' disabled'}`}>
        <input type="checkbox" checked={shared} disabled={!other || busy} onChange={(e) => void toggle(e.target.checked)} />
        <span>{other ? `Share with ${other}` : 'Share'}</span>
      </label>
      <p className="hint">
        {other
          ? shared
            ? `${other} can see this ${word} and play with it, but can't change it.${SHARES_TOO[kind] ?? ''}`
            : `Only you can see this ${word}. Share it to let ${other} play with it too (they can't change it).${SHARES_TOO[kind] ?? ''}`
          : `Only you can see this ${word}. When someone else has an account, you can share it with them.`}
      </p>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
