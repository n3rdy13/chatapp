import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import type { CardHit, CardSort, ImportedCard } from '../types';
import { AdultBadge, Sheet } from '../ui';

// Library › Characters › Find characters online: search Chub, or paste a link to a card
// (Chub, JannyAI, RisuRealm, or any PNG/JSON card file). The card then opens in the editor.

const SORTS: { id: CardSort; label: string }[] = [
  { id: 'download_count', label: 'Popular' },
  { id: 'trending_downloads', label: 'Trending' },
  { id: 'star_count', label: 'Top rated' },
  { id: 'last_activity_at', label: 'Newest' },
];

const short = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

export function CardSearchSheet({ onPick, onClose }: { onPick: (card: ImportedCard) => void; onClose: () => void }) {
  const { adultUnlocked } = useApp();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<CardSort>('download_count');
  const [hits, setHits] = useState<CardHit[] | null>(null);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [searching, setSearching] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  // Why a character couldn't be brought in, shown right under it.
  const [failed, setFailed] = useState<{ url: string; error: string } | null>(null);
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);

  const search = useCallback(
    async (q: string, s: CardSort, p: number) => {
      const n = ++asked.current;
      setSearching(true);
      setError(null);
      try {
        const r = await api.searchCards(q, p, s);
        if (n !== asked.current) return;
        setHits((old) => (p === 1 ? r.hits : [...(old ?? []), ...r.hits.filter((h) => !old?.some((o) => o.url === h.url))]));
        setMore(r.more);
        setPage(p);
      } catch (e) {
        if (n === asked.current) setError(errorText(e));
      }
      if (n === asked.current) setSearching(false);
    },
    [],
  );

  // Popular cards straight away; again whenever the order or Adult mode changes.
  useEffect(() => {
    void search(query, sort, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort, adultUnlocked, search]);

  const open = async (url: string) => {
    if (opening) return;
    setOpening(url);
    setFailed(null);
    setError(null);
    try {
      const card = await api.importCardUrl(url);
      setOpening(null);
      onPick(card);
    } catch (e) {
      setOpening(null);
      setFailed({ url, error: errorText(e) || "Couldn't bring in that character." });
      // Make sure the message is seen, wherever it is in the list.
      requestAnimationFrame(() => document.querySelector('.card-open-error')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    }
  };

  return (
    <Sheet title="Find characters online" onClose={onClose}>
      <div className="form">
        <form
          className="inline card-search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            void search(query, sort, 1);
          }}
        >
          <input
            className="grow"
            type="search"
            value={query}
            placeholder="e.g. knight, vampire, pilot"
            aria-label="Search for characters"
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="submit" className="secondary" disabled={searching}>
            Search
          </button>
        </form>
        <div className="segments in-sheet" role="radiogroup" aria-label="Order">
          {SORTS.map((s) => (
            <button key={s.id} type="button" role="radio" aria-checked={sort === s.id} className={sort === s.id ? 'current' : ''} onClick={() => setSort(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
        {error && <p className="form-error">{error}</p>}

        {hits && hits.length === 0 && !searching && <p className="hint">No characters found. Try other words.</p>}
        <ul className="card-hits">
          {hits?.map((h) => (
            <li key={h.url}>
              <button
                type="button"
                className={`card-hit${opening === h.url ? ' opening' : ''}`}
                disabled={!!opening && opening !== h.url}
                aria-busy={opening === h.url}
                onClick={() => void open(h.url)}
              >
                {h.picture ? (
                  <img src={h.picture} alt="" loading="lazy" referrerPolicy="no-referrer" />
                ) : (
                  <span className="card-hit-blank" aria-hidden="true">
                    {h.name.charAt(0).toUpperCase()}
                  </span>
                )}
                <span className="grow">
                  <span className="row-title">
                    {h.name} {h.adult && <AdultBadge />}
                  </span>
                  {h.tagline && <span className="row-sub clamp">{h.tagline}</span>}
                  <span className="card-hit-meta">
                    by {h.creator}
                    {h.stars > 0 && ` · ★ ${short(h.stars)}`}
                    {h.tokens > 0 && ` · ${short(h.tokens)} tokens`}
                    {h.tags.length > 0 && ` · ${h.tags.slice(0, 4).join(', ')}`}
                  </span>
                </span>
              </button>
              {opening === h.url && (
                <p className="card-opening" role="status">
                  Bringing in {h.name}… this can take a few seconds.
                </p>
              )}
              {failed?.url === h.url && (
                <p className="form-error card-open-error" role="alert">
                  {failed.error}
                </p>
              )}
            </li>
          ))}
        </ul>
        {searching && <p className="hint">Searching…</p>}
        {more && !searching && (
          <button type="button" className="secondary" onClick={() => void search(query, sort, page + 1)}>
            Show more
          </button>
        )}

        <label className="field">
          <span>Or paste a link to a character</span>
          <div className="inline">
            <input
              className="grow"
              type="url"
              inputMode="url"
              value={link}
              placeholder="https://…"
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && link.trim()) {
                  e.preventDefault();
                  void open(link.trim());
                }
              }}
            />
            <button type="button" className="secondary" disabled={!link.trim() || !!opening} onClick={() => void open(link.trim())}>
              {opening && opening === link.trim() ? 'Opening…' : 'Open'}
            </button>
          </div>
          {failed && failed.url === link.trim() && !hits?.some((h) => h.url === failed.url) && (
            <span className="form-error card-open-error" role="alert">
              {failed.error}
            </span>
          )}
        </label>
        <p className="hint">
          Links from Chub, JannyAI (or JanitorAI), RisuRealm, or a link straight to a PNG or JSON card file. JannyAI sometimes
          blocks servers: then download the card on its site and use "Import card file". CrushOn doesn't offer its characters as
          cards. {adultUnlocked ? '' : 'Characters for adults only show while Adult mode is on.'} The card opens in the editor so you
          can check it before saving. Cards are made by other people: read them before you chat.
        </p>
      </div>
    </Sheet>
  );
}
