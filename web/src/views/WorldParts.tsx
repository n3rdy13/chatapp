import { useEffect, useState } from 'react';
import { api, errorText } from '../api';
import type { Chat, ChatGenerator, Generator, LoreCheck, Lorebook } from '../types';
import { AdultBadge, Sheet } from '../ui';

// World building pieces used in more than one place: the lorebook tester, trying macros, and
// a chat's own lorebooks, generators and variables (in Chat options).

const PLACE: Record<string, string> = { before: 'before the characters', after: 'after the characters', depth: 'in among the messages' };

export function LoreTesterSheet({ lorebookIds, chatId, onClose }: { lorebookIds?: string[]; chatId?: string; onClose: () => void }) {
  const [text, setText] = useState('');
  const [checks, setChecks] = useState<LoreCheck[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setChecks((await api.testLore({ text, lorebook_ids: lorebookIds, chat_id: chatId })).checks);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  // A chat's own messages can be tested straight away.
  useEffect(() => {
    if (chatId) void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const used = checks?.filter((c) => c.used) ?? [];
  const unused = checks?.filter((c) => !c.used) ?? [];
  return (
    <Sheet title="Test lore notes" onClose={onClose}>
      <div className="form">
        <label className="field">
          <span>Sample text</span>
          <textarea
            rows={4}
            value={text}
            placeholder={chatId ? 'Leave empty to test the newest messages in this chat' : 'Type something the story might say, e.g. "We sail into Ash City at dusk."'}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button type="button" className="secondary" disabled={busy || (!text.trim() && !chatId)} onClick={() => void run()}>
          {busy ? 'Testing…' : 'Test'}
        </button>
        {error && <p className="form-error">{error}</p>}
        {checks && !checks.length && <p className="hint">There are no notes to test.</p>}
        {checks && checks.length > 0 && (
          <>
            <h3 className="sheet-subhead">
              Would be used ({used.length})
            </h3>
            {!used.length && <p className="hint">None.</p>}
            <ul className="lore-checks">
              {used.map((c) => (
                <li key={c.entry_id} className="used">
                  <strong>✓ {c.title}</strong> <span className="muted">· {c.book}</span>
                  <div className="hint">
                    {c.why} Goes {PLACE[c.position] ?? PLACE.after}.
                  </div>
                </li>
              ))}
            </ul>
            <h3 className="sheet-subhead">Not used ({unused.length})</h3>
            <ul className="lore-checks">
              {unused.map((c) => (
                <li key={c.entry_id}>
                  <strong>{c.title}</strong> <span className="muted">· {c.book}</span>
                  <div className="hint">{c.why}</div>
                </li>
              ))}
            </ul>
            <p className="hint">Notes with a chance below 100% are rolled each time, so testing again can give a different answer.</p>
          </>
        )}
      </div>
    </Sheet>
  );
}

export const MACRO_HELP: [string, string][] = [
  ['{{char}} {{user}}', 'the character’s name and yours'],
  ['{{date}} {{time}} {{weekday}}', 'today, now (also {{isodate}} {{isotime}})'],
  ['{{random::a::b::c}}', 'one at random, each time'],
  ['{{pick::a::b::c}}', 'one at random, but always the same one in this chat'],
  ['{{roll:2d6+1}}', 'dice, rolled by the app'],
  ['{{gen::Weather}}', 'a roll of one of your generators'],
  ['{{setvar::hp::10}} {{getvar::hp}}', 'a value kept in this chat (also addvar, incvar, decvar)'],
  ['{{setglobalvar::x::1}} {{getglobalvar::x}}', 'a value of yours, kept in every chat'],
  ['{{if::{{getvar::hp}} < 5}}…{{else}}…{{/if}}', 'compare with == != > < >= <= contains'],
  ['{{lastMessage}} {{newline}} {{// note}}', 'the newest message, a line break, a note that disappears'],
];

export function MacroTesterSheet({ chatId, onClose }: { chatId?: string; onClose: () => void }) {
  const [text, setText] = useState('{{char}} rolls {{roll:1d20}}. {{random::Rain::Sun::Snow}} today, {{weekday}}.');
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.testMacros>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setError(null);
    try {
      setResult(await api.testMacros(text, chatId));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const vars = result ? { ...result.chat } : {};
  return (
    <Sheet title="Try macros" onClose={onClose}>
      <div className="form">
        <p className="hint">
          Macros work in characters, scenarios, lore notes, instructions, quick replies and your own messages. Trying them here doesn't change any
          variables.
        </p>
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} aria-label="Text with macros" />
        <button type="button" className="secondary" onClick={() => void run()}>
          Try it
        </button>
        {error && <p className="form-error">{error}</p>}
        {result && (
          <div className="card">
            <div className="card-row macro-result">{result.text || '(nothing)'}</div>
            {result.rolled.length > 0 && <div className="card-row hint">Generators: {result.rolled.map((r) => `${r.name} → ${r.result}`).join(', ')}</div>}
            {chatId && Object.keys(vars).length > 0 && (
              <div className="card-row hint">Variables afterwards: {Object.entries(vars).map(([k, v]) => `${k} = ${v}`).join(', ')}</div>
            )}
          </div>
        )}
        <h3 className="sheet-subhead">What you can use</h3>
        <ul className="macro-help">
          {MACRO_HELP.map(([code, what]) => (
            <li key={code}>
              <button type="button" className="text-btn small mono" onClick={() => setText((t) => `${t}${t && !t.endsWith(' ') ? ' ' : ''}${code}`)}>
                {code}
              </button>{' '}
              <span className="muted">{what}</span>
            </li>
          ))}
        </ul>
      </div>
    </Sheet>
  );
}

// Chat options › World: lorebooks just for this chat, generators, variables, and the testers.
export function WorldOptions({ chat }: { chat: Chat }) {
  const [books, setBooks] = useState<Lorebook[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [gens, setGens] = useState<Generator[] | null>(null);
  const [chatGens, setChatGens] = useState<ChatGenerator[]>([]);
  const [vars, setVars] = useState<Record<string, string>>({});
  const [pickBooks, setPickBooks] = useState(false);
  const [tool, setTool] = useState<'lore' | 'macros' | null>(null);
  const [newVar, setNewVar] = useState({ name: '', value: '' });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([api.lorebooks(), api.chatLorebooks(chat.id), api.generators(), api.chatGenerators(chat.id), api.chatVariables(chat.id)])
      .then(([all, mine, g, cg, v]) => {
        setBooks(all);
        setChosen(mine.ids);
        setGens(g);
        setChatGens(cg);
        setVars(v.chat);
      })
      .catch((e) => setError(errorText(e)));
  }, [chat.id]);

  const toggleBook = async (id: string) => {
    const next = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
    setError(null);
    try {
      setChosen((await api.setChatLorebooks(chat.id, next)).ids);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const genSetting = (id: string) => chatGens.find((g) => g.generator_id === id) ?? { generator_id: id, name: '', each_turn: false, ai_can_roll: false };
  const setGen = async (id: string, patch: Partial<ChatGenerator>) => {
    const list = [...chatGens.filter((g) => g.generator_id !== id), { ...genSetting(id), ...patch }];
    setError(null);
    try {
      setChatGens(await api.setChatGenerators(chat.id, list.map(({ generator_id, each_turn, ai_can_roll }) => ({ generator_id, each_turn, ai_can_roll }))));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const setVar = async (name: string, value: string | null) => {
    setError(null);
    try {
      setVars(await api.setChatVariable(chat.id, name, value));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const usable = (books ?? []).filter((b) => chat.adult || !b.adult);
  const chosenBooks = usable.filter((b) => chosen.includes(b.id));
  const usableGens = (gens ?? []).filter((g) => chat.adult || !g.adult);
  return (
    <>
      <h3 className="sheet-subhead">World</h3>
      <div className="card">
        <button type="button" className="card-row link" onClick={() => setPickBooks((v) => !v)} aria-expanded={pickBooks}>
          📖 Lorebooks just for this chat{chosenBooks.length ? `: ${chosenBooks.map((b) => b.name).join(', ')}` : ''}
        </button>
        {pickBooks && (
          <div className="card-row stack">
            {!usable.length && <span className="hint">No lorebooks yet (Library › Lorebooks).</span>}
            {usable.map((b) => (
              <label key={b.id} className="toggle">
                <input type="checkbox" checked={chosen.includes(b.id)} onChange={() => void toggleBook(b.id)} />
                <span>
                  {b.name} {b.adult && <AdultBadge />}
                  {b.global && <span className="muted"> · already in all your chats</span>}
                </span>
              </label>
            ))}
          </div>
        )}
        <button type="button" className="card-row link" onClick={() => setTool('lore')}>
          🔎 Test which lore notes come up
        </button>
      </div>
      <p className="hint">The characters’ and scenario’s lorebooks are used too, and any you’ve set to “all my chats”.</p>

      <h3 className="sheet-subhead">Generators</h3>
      {gens && !usableGens.length && <p className="hint">Make generators (weighted random lists) in Library › Generators.</p>}
      {usableGens.length > 0 && (
        <div className="card">
          {usableGens.map((g) => {
            const s = genSetting(g.id);
            return (
              <div key={g.id} className="card-row stack">
                <strong>
                  {g.name} {g.adult && <AdultBadge />}
                </strong>
                <label className="toggle">
                  <input type="checkbox" checked={s.each_turn} onChange={(e) => void setGen(g.id, { each_turn: e.target.checked })} />
                  <span>Roll it for every reply</span>
                </label>
                <label className="toggle">
                  <input type="checkbox" checked={s.ai_can_roll} onChange={(e) => void setGen(g.id, { ai_can_roll: e.target.checked })} />
                  <span>The AI may roll it</span>
                </label>
              </div>
            );
          })}
        </div>
      )}

      <h3 className="sheet-subhead">Variables in this chat</h3>
      <div className="card">
        {Object.entries(vars).map(([name, value]) => (
          <div key={name} className="card-row var-row">
            <span className="mono">{name}</span>
            <input defaultValue={value} aria-label={`Value of ${name}`} onBlur={(e) => e.target.value !== value && void setVar(name, e.target.value)} />
            <button type="button" className="text-btn small danger-text" onClick={() => void setVar(name, null)}>
              Remove
            </button>
          </div>
        ))}
        <div className="card-row var-row">
          <input placeholder="name" value={newVar.name} onChange={(e) => setNewVar((v) => ({ ...v, name: e.target.value }))} aria-label="New variable name" />
          <input placeholder="value" value={newVar.value} onChange={(e) => setNewVar((v) => ({ ...v, value: e.target.value }))} aria-label="New variable value" />
          <button
            type="button"
            className="text-btn small"
            disabled={!newVar.name.trim()}
            onClick={() => {
              void setVar(newVar.name.trim(), newVar.value);
              setNewVar({ name: '', value: '' });
            }}
          >
            Add
          </button>
        </div>
        <button type="button" className="card-row link" onClick={() => setTool('macros')}>
          🧪 Try macros
        </button>
      </div>
      <p className="hint">Macros like {'{{setvar::mood::happy}}'} in your messages change these; {'{{getvar::mood}}'} reads them.</p>
      {error && <p className="form-error">{error}</p>}
      {tool === 'lore' && <LoreTesterSheet chatId={chat.id} onClose={() => setTool(null)} />}
      {tool === 'macros' && <MacroTesterSheet chatId={chat.id} onClose={() => setTool(null)} />}
    </>
  );
}
