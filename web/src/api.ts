import type { Edits } from './edits';
import { entryDefaults } from './types';
import type {
  Backups,
  Framing,
  AssistantMessage,
  AssistantThread,
  CharacterDraft,
  Chat,
  ChatDetail,
  ImportedCard,
  CardHit,
  CardSort,
  CharacterRef,
  PictureRef,
  ImageModels,
  Picture,
  PictureShape,
  PictureLook,
  Video,
  Comic,
  ComicLine,
  ComicScript,
  ComicScriptPanel,
  VideoModels,
  VideoQuote,
  LoreEntry,
  LoreCheck,
  LoreFileFormat,
  Generator,
  GeneratorDraft,
  ChatGenerator,
  Variables,
  Lorebook,
  LorebookDraft,
  LibraryKind,
  Rulebook,
  RulebookDraft,
  Scenario,
  ScenarioDraft,
  StoryOptions,
  Me,
  AppSettings,
  Memory,
  Message,
  ModelInfo,
  OnlineVoices,
  SettingsUpdate,
  StoryCharacter,
  DeviceUse,
  CardFormat,
  CharacterVersion,
  Duplicates,
  ImportCheck,
  SearchResults,
  Tag,
  TagMode,
  QuickReply,
  TurnMode,
  GroupMember,
  Persona,
  PersonaDraft,
} from './types';

// A request that gets no answer for this long is given up on. Without this, a connection
// the phone silently dropped (after the app sat in the background) leaves screens loading
// forever, and only closing the app brought them back.
const TIMEOUT_MS = { read: 15_000, write: 45_000 };

// Where a video is made: in a chat, or on the Create tab.
const madeIn = (chatId: string | null) => (chatId ? `/chats/${chatId}` : '/studio');

// fetch() with a time limit. `signal` (if any) still cancels it from outside.
async function fetchWithin(input: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const outer = init.signal;
  const onOuter = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, ms);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (timedOut) throw new ApiError('The server is not answering. Check your connection.', 0);
    throw e;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
  }
}

// If the page stops reaching the server while the phone is online (the iPhone's web view can get
// stuck this way, and only reopening the app used to fix it), check the server once more on a
// fresh request and, if that fails too, reload the page. At most once every 3 minutes.
const RELOAD_KEY = 'stories.lastRecoverReload';
let recovering = false;
async function recoverIfStuck() {
  if (recovering || typeof window === 'undefined') return;
  if (!navigator.onLine || document.visibilityState !== 'visible') return;
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  if (Date.now() - last < 3 * 60_000) return;
  recovering = true;
  try {
    const res = await fetchWithin(`/health?t=${Date.now()}`, { cache: 'no-store' }, 8_000);
    if (res.ok) return;
  } catch {
    // the server can't be reached on a fresh request either
  } finally {
    recovering = false;
  }
  if (!navigator.onLine) return;
  sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  location.reload();
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// The connection to the server dropped partway (the app went to the background, the network
// changed, or the line went quiet). The server may still be working on the request.
export class DroppedError extends ApiError {
  constructor(message = 'The connection to the server dropped.') {
    super(message, 0);
  }
}

// The server sends a keep-alive every 15 seconds on every stream. Hearing nothing for this
// long means the connection died without saying so (common on phones), so give up on it.
const SILENCE_MS = 45_000;

// An abort controller that also aborts when `outer` does, and when `touch()` isn't called
// for SILENCE_MS. `quiet` says whether the silence was the reason.
function watched(outer?: AbortSignal | null) {
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const w = {
    signal: ctrl.signal,
    quiet: false,
    touch() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        w.quiet = true;
        ctrl.abort();
      }, SILENCE_MS);
    },
    done() {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
    },
  };
  w.touch();
  return w;
}

// Reads server-sent events from a response, calling onData with each `data:` payload.
// Returns at the end of the stream; a dropped or silent connection throws DroppedError.
async function readEvents(
  res: Response,
  w: ReturnType<typeof watched>,
  outer: AbortSignal | undefined | null,
  onData: (data: any) => boolean | void,
): Promise<boolean> {
  if (!res.body) return false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (e) {
      if (outer?.aborted) throw e;
      throw new DroppedError();
    }
    if (chunk.done) return false;
    w.touch();
    buffer += decoder.decode(chunk.value, { stream: true });
    let gap: number;
    while ((gap = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, gap);
      buffer = buffer.slice(gap + 2);
      for (const line of block.split('\n')) {
        // Lines starting with ":" are keep-alives; they only reset the silence timer.
        if (!line.startsWith('data: ')) continue;
        if (onData(JSON.parse(line.slice(6))) === true) {
          reader.cancel().catch(() => {});
          return true;
        }
      }
    }
  }
}

export interface ReplyProgress {
  replying: boolean;
  parentId: string | null;
  text: string;
}

// The API is served from the same address as this page.
// Identifies this open copy of the app, so the server doesn't echo your own changes back.
const CLIENT_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

export interface LiveEvent {
  type: 'hello' | 'changed' | 'streaming' | 'typing' | 'presence' | 'deleted' | 'left';
  text?: string;
  parentId?: string;
  name?: string;
  userId?: string;
  by?: string;
  users?: { id: string; name: string }[];
}

class Api {
  token: string | null = null;
  // True only while the adult profile is unlocked; sent as a header on every request.
  adultUnlocked = false;
  // Called when the server no longer accepts our login.
  onUnauthorized: () => void = () => {};

  private headers(json: boolean): HeadersInit {
    const h: Record<string, string> = {};
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    if (this.adultUnlocked) h['X-Adult-Unlocked'] = '1';
    h['X-Client-Id'] = CLIENT_ID;
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  private async fail(res: Response): Promise<never> {
    let message = `Server error ${res.status}.`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // not JSON
    }
    if (res.status === 401 && this.token && message === 'unauthorized') this.onUnauthorized();
    throw new ApiError(message, res.status);
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const init = () => ({
      method,
      headers: this.headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const reading = method === 'GET';
    let res: Response | undefined;
    // Reading is safe to repeat: if the first try hangs or fails, try once more on a fresh connection.
    for (let attempt = 0; !res; attempt++) {
      try {
        res = await fetchWithin(path, init(), reading ? TIMEOUT_MS.read : TIMEOUT_MS.write);
      } catch (e) {
        if (reading && attempt === 0) continue;
        if (reading && (e as Error).name !== 'AbortError') void recoverIfStuck();
        if (e instanceof ApiError) throw e;
        throw new ApiError("Can't reach the server. Check your connection.", 0);
      }
    }
    if (!res.ok) await this.fail(res);
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  // ---- accounts ----
  login = (name: string, password: string) =>
    this.json<{ token: string; userId: string }>('POST', '/auth/login', { name, password });
  setup = (name: string, password: string, setupKey: string) =>
    this.json<{ id: string; name: string }>('POST', '/auth/setup', { name, password, setupKey });
  me = () => this.json<Me>('GET', '/me');
  setAppearance = (appearance: string) => this.json<{ appearance: string }>('PUT', '/me/appearance', { appearance });
  verifyPassword = (password: string) => this.json<{ ok: true }>('POST', '/auth/verify', { password });
  // Brings back the login from the server's long-lived cookie, if the phone forgot it.
  restore = () => this.json<{ token: string }>('POST', '/auth/restore', {});
  logout = () => this.json<void>('POST', '/auth/logout', {});

  // ---- characters ----
  characters = () => this.json<StoryCharacter[]>('GET', '/characters');
  character = (id: string) => this.json<StoryCharacter>('GET', `/characters/${id}`);
  createCharacter = (d: CharacterDraft) => this.json<StoryCharacter>('POST', '/characters', d);
  updateCharacter = (id: string, d: CharacterDraft) => this.json<StoryCharacter>('PUT', `/characters/${id}`, d);
  deleteCharacter = (id: string) => this.json<void>('DELETE', `/characters/${id}`);
  importCard = (fileBase64: string, fileName?: string) => this.json<ImportedCard>('POST', '/characters/import', { fileBase64, fileName });
  importCheck = (fileBase64: string, fileName: string) => this.json<ImportCheck>('POST', '/characters/import-check', { fileBase64, fileName });
  importSave = (body: {
    fileBase64: string;
    fileName: string;
    replaceId?: string;
    tagMode: TagMode;
    keepTags?: string[];
    keepLorebook: boolean;
    folder?: string;
  }) => this.json<{ character: StoryCharacter; picture?: string; replaced: boolean }>('POST', '/characters/import-save', body);
  exportLink = (ids: string[], format: CardFormat, lorebooks = false) =>
    this.json<{ url: string }>('POST', '/characters/export-link', { ids, format, lorebooks });
  setFavorite = (id: string, on: boolean) => this.json<{ favorite: boolean }>('PUT', `/characters/${id}/favorite`, { on });
  bulkCharacters = (body: { ids: string[]; folder?: string; add_tags?: string[]; remove_tags?: string[]; favorite?: boolean }) =>
    this.json<{ changed: number; skipped: number }>('POST', '/characters/bulk', body);
  characterVersions = (id: string) => this.json<CharacterVersion[]>('GET', `/characters/${id}/versions`);
  restoreVersion = (id: string, versionId: string) =>
    this.json<StoryCharacter>('POST', `/characters/${id}/versions/${versionId}/restore`, {});
  duplicates = () => this.json<Duplicates>('GET', '/characters/duplicates');
  search = (q: string) => this.json<SearchResults>('GET', `/search?q=${encodeURIComponent(q)}`);
  tags = () => this.json<Tag[]>('GET', '/tags');
  updateTag = (id: string, body: { name?: string; color?: string | null }) => this.json<Tag[]>('PUT', `/tags/${id}`, body);
  deleteTag = (id: string) => this.json<Tag[]>('DELETE', `/tags/${id}`);
  mergeTags = (ids: string[], into: string) => this.json<Tag[]>('POST', '/tags/merge', { ids, into });
  normalizeTags = (style: 'lower' | 'title' | 'first') => this.json<Tag[]>('POST', '/tags/normalize', { style });
  similarTags = () => this.json<Tag[][]>('GET', '/tags/similar');
  replaceInTags = (find: string, replace: string, dry: boolean) =>
    this.json<{ changes: { id: string; from: string; to: string }[]; tags?: Tag[] }>('POST', '/tags/replace', { find, replace, dry });
  searchCards = (q: string, page: number, sort: CardSort) =>
    this.json<{ hits: CardHit[]; more: boolean }>('GET', `/cards/search?${new URLSearchParams({ q, page: String(page), sort })}`);
  importCardUrl = (url: string) => this.json<ImportedCard>('POST', '/cards/import-url', { url });

  // ---- chats ----
  chats = () => this.json<Chat[]>('GET', '/chats');
  createChat = (characterId: string, together = false) => this.json<Chat>('POST', '/chats', { characterId, together });
  startScenario = (scenarioId: string, together = false) => this.json<Chat>('POST', '/chats', { scenarioId, together });
  users = () => this.json<{ id: string; name: string }[]>('GET', '/users');

  // ---- stories (story writer mode) ----
  createStory = (d: { title: string; characterIds: string[]; scenarioId?: string; adult?: boolean; story: Partial<StoryOptions> }) =>
    this.json<Chat>('POST', '/stories', d);
  updateStory = (chatId: string, d: { title?: string; characterIds?: string[]; story?: Partial<StoryOptions> }) =>
    this.json<{ chat: Chat; story: StoryOptions }>('PUT', `/chats/${chatId}/story`, d);
  planStory = (chatId: string, chapters?: number) => this.json<{ chat: Chat; story: StoryOptions }>('POST', `/chats/${chatId}/outline`, { chapters });
  writeChapters = (chatId: string, chapters: number) => this.json<{ writing: ChatDetail['writing'] }>('POST', `/chats/${chatId}/write`, { chapters });
  stopWriting = (chatId: string) => this.json<{ writing: ChatDetail['writing'] }>('POST', `/chats/${chatId}/write/stop`);
  setTogether = (chatId: string, on: boolean) => this.json<Chat>('PUT', `/chats/${chatId}/together`, { on });
  deleteChat = (chatId: string) => this.json<void>('DELETE', `/chats/${chatId}`);
  // Adds your message without asking the AI to reply yet.
  sendWithoutReply = (chatId: string, content: string) =>
    this.json<Message>('POST', `/chats/${chatId}/messages`, { content, reply: false, stream: false });
  typing = (chatId: string) => this.json<void>('POST', `/chats/${chatId}/typing`);

  // ---- notifications ----
  pushKey = () => this.json<{ publicKey: string }>('GET', '/push/key');
  pushStatus = (endpoint: string) =>
    this.json<{ on: boolean; together?: boolean; videos?: boolean; stories?: boolean }>('POST', '/push/status', { endpoint });
  savePush = (subscription: PushSubscriptionJSON, prefs: { together: boolean; videos: boolean; stories: boolean }) =>
    this.json<{ on: true; together: boolean; videos: boolean; stories: boolean }>('PUT', '/push/subscription', { subscription, ...prefs });
  deletePush = (endpoint: string) => this.json<void>('DELETE', '/push/subscription', { endpoint });
  testPush = (endpoint: string) => this.json<{ ok: true }>('POST', '/push/test', { endpoint });

  // ---- backups ----
  backups = () => this.json<Backups>('GET', '/backups');
  startBackup = () => this.json<{ running: boolean }>('POST', '/backups');
  backupLink = (name: string) => this.json<{ url: string }>('POST', `/backups/${encodeURIComponent(name)}/link`);
  deleteBackup = (name: string) => this.json<void>('DELETE', `/backups/${encodeURIComponent(name)}`);
  restoreBackup = (name: string, password: string) =>
    this.json<{ ok: true; safety: string; media: boolean }>('POST', `/backups/${encodeURIComponent(name)}/restore`, { password });

  // Listens to a chat until `signal` aborts. Resolves when the server ends the stream; a dropped
  // or silent connection throws DroppedError (the caller reconnects).
  async live(chatId: string, onEvent: (e: LiveEvent) => void, signal: AbortSignal): Promise<void> {
    const w = watched(signal);
    try {
      let res: Response;
      try {
        res = await fetch(`/chats/${chatId}/live`, { headers: this.headers(false), signal: w.signal });
      } catch (e) {
        if (signal.aborted) throw e;
        throw new DroppedError("Can't reach the server. Check your connection.");
      }
      if (!res.ok) await this.fail(res);
      await readEvents(res, w, signal, (e) => onEvent(e as LiveEvent));
    } finally {
      w.done();
    }
  }

  // How far a reply being written on the server has got (to catch up after a dropped connection).
  replyProgress = (chatId: string) => this.json<ReplyProgress>('GET', `/chats/${chatId}/reply`);

  // ---- lorebooks ----
  lorebooks = () => this.json<Lorebook[]>('GET', '/lorebooks');
  lorebook = (id: string) => this.json<Lorebook>('GET', `/lorebooks/${id}`);
  createLorebook = (d: LorebookDraft) => this.json<Lorebook>('POST', '/lorebooks', d);
  updateLorebook = (id: string, d: Omit<LorebookDraft, 'entries'>) => {
    const { name, description, scan_depth, budget, adult } = d;
    return this.json<Lorebook>('PUT', `/lorebooks/${id}`, { name, description, scan_depth, budget, adult });
  };
  deleteLorebook = (id: string) => this.json<void>('DELETE', `/lorebooks/${id}`);
  addEntry = (bookId: string, e: LoreEntry) => this.json<LoreEntry>('POST', `/lorebooks/${bookId}/entries`, stripId(e));
  updateEntry = (id: string, e: LoreEntry) => this.json<LoreEntry>('PUT', `/lore-entries/${id}`, stripId(e));
  deleteEntry = (id: string) => this.json<void>('DELETE', `/lore-entries/${id}`);
  importLorebook = (fileBase64: string, fileName: string) =>
    this.json<LorebookDraft>('POST', '/lorebooks/import', { fileBase64, fileName });
  setLorebookGlobal = (id: string, on: boolean) => this.json<{ global: boolean }>('PUT', `/lorebooks/${id}/global`, { on });
  lorebookExportLink = (id: string, format: LoreFileFormat) => this.json<{ url: string }>('POST', `/lorebooks/${id}/export-link`, { format });
  testLore = (body: { text?: string; lorebook_ids?: string[]; chat_id?: string }) =>
    this.json<{ used: number; checks: LoreCheck[] }>('POST', '/lorebooks/test', body);
  chatLorebooks = (chatId: string) => this.json<{ ids: string[]; books: Lorebook[] }>('GET', `/chats/${chatId}/lorebooks`);
  setChatLorebooks = (chatId: string, ids: string[]) => this.json<{ ids: string[]; books: Lorebook[] }>('PUT', `/chats/${chatId}/lorebooks`, { ids });

  // ---- generators, macros and variables ----
  generators = () => this.json<Generator[]>('GET', '/generators');
  createGenerator = (d: GeneratorDraft) => this.json<Generator>('POST', '/generators', d);
  updateGenerator = (id: string, d: GeneratorDraft) => this.json<Generator>('PUT', `/generators/${id}`, d);
  deleteGenerator = (id: string) => this.json<void>('DELETE', `/generators/${id}`);
  rollGenerator = (id: string, times = 5) => this.json<{ results: string[] }>('POST', `/generators/${id}/roll`, { times });
  chatGenerators = (chatId: string) => this.json<ChatGenerator[]>('GET', `/chats/${chatId}/generators`);
  setChatGenerators = (chatId: string, items: Omit<ChatGenerator, 'name'>[]) => this.json<ChatGenerator[]>('PUT', `/chats/${chatId}/generators`, { items });
  chatVariables = (chatId: string) => this.json<Variables>('GET', `/chats/${chatId}/variables`);
  setChatVariable = (chatId: string, name: string, value: string | null) => this.json<Record<string, string>>('PUT', `/chats/${chatId}/variables`, { name, value });
  myVariables = () => this.json<Record<string, string>>('GET', '/variables');
  setMyVariable = (name: string, value: string | null) => this.json<Record<string, string>>('PUT', '/variables', { name, value });
  testMacros = (text: string, chatId?: string) =>
    this.json<{ text: string; chat: Record<string, string>; mine: Record<string, string>; rolled: { name: string; result: string }[] }>('POST', '/macros/test', { text, chat_id: chatId });

  // ---- rulebooks ----
  rulebooks = () => this.json<Rulebook[]>('GET', '/rulebooks');
  rulebook = (id: string) => this.json<Rulebook>('GET', `/rulebooks/${id}`);
  createRulebook = (d: RulebookDraft) => this.json<Rulebook>('POST', '/rulebooks', d);
  updateRulebook = (id: string, d: RulebookDraft) => this.json<Rulebook>('PUT', `/rulebooks/${id}`, d);
  deleteRulebook = (id: string) => this.json<void>('DELETE', `/rulebooks/${id}`);

  // ---- sharing: anything in the library is private until you share it ----
  setSharing = (kind: LibraryKind, id: string, shared: boolean) =>
    this.json<{ shared: boolean }>('PUT', `/${kind}/${id}/sharing`, { shared });
  // Your own copy of something (usually something shared with you), to change as you like.
  copyItem = <T,>(kind: LibraryKind, id: string) => this.json<T>('POST', `/${kind}/${id}/copy`);

  // ---- scenarios ----
  scenarios = () => this.json<Scenario[]>('GET', '/scenarios');
  scenario = (id: string) => this.json<Scenario>('GET', `/scenarios/${id}`);
  createScenario = (d: ScenarioDraft) => this.json<Scenario>('POST', '/scenarios', d);
  updateScenario = (id: string, d: ScenarioDraft) => this.json<Scenario>('PUT', `/scenarios/${id}`, d);
  deleteScenario = (id: string) => this.json<void>('DELETE', `/scenarios/${id}`);
  chatDetail = (id: string) => this.json<ChatDetail>('GET', `/chats/${id}`);
  setChatInstructions = (chatId: string, systemPrompt: string) =>
    this.json<Chat>('PUT', `/chats/${chatId}/instructions`, { system_prompt: systemPrompt });
  // "This reply is nonsense": stop using the host that wrote it (for that model).
  badHost = (messageId: string) =>
    this.json<{ model: string; host: string | null; blocked: string[] }>('POST', `/messages/${messageId}/bad-host`);
  editMessage = (id: string, content: string) => this.json<Message>('PUT', `/messages/${id}`, { content });
  siblings = (messageId: string) => this.json<Message[]>('GET', `/messages/${messageId}/siblings`);
  setBranch = (chatId: string, messageId: string) =>
    this.json<{ active_leaf: string }>('PUT', `/chats/${chatId}/branch`, { messageId });
  createGroup = (characterIds: string[], together = false, turnMode: TurnMode = 'addressed') =>
    this.json<Chat>('POST', '/groups', { characterIds, together, turnMode });
  setMembers = (chatId: string, members: { character_id: string; sees_all: boolean; model: string | null; instructions: string; muted: boolean }[]) =>
    this.json<GroupMember[]>('PUT', `/chats/${chatId}/members`, { members });
  setTurnMode = (chatId: string, mode: TurnMode) => this.json<Chat>('PUT', `/chats/${chatId}/turns`, { mode });
  personas = () => this.json<Persona[]>('GET', '/personas');
  createPersona = (d: PersonaDraft) => this.json<Persona>('POST', '/personas', d);
  updatePersona = (id: string, d: PersonaDraft) => this.json<Persona>('PUT', `/personas/${id}`, d);
  deletePersona = (id: string) => this.json<void>('DELETE', `/personas/${id}`);
  keepPersona = (id: string) => this.json<Persona>('POST', `/personas/${id}/keep`, {});
  chatPersona = (chatId: string) => this.json<{ persona: Persona | null; temporary: Persona[] }>('GET', `/chats/${chatId}/persona`);
  setChatPersona = (chatId: string, personaId: string | null) =>
    this.json<{ persona: Persona | null; temporary: Persona[] }>('PUT', `/chats/${chatId}/persona`, { persona_id: personaId });
  deleteMessage = (id: string) => this.json<{ deleted: number; active_leaf: string | null }>('DELETE', `/messages/${id}`);
  impersonate = (chatId: string, hint = '') => this.json<{ text: string }>('POST', `/chats/${chatId}/impersonate`, { hint });
  courseCheck = (chatId: string) => this.json<{ note: string }>('POST', `/chats/${chatId}/course-check`, {});
  setCourse = (chatId: string, body: { every?: number; note?: string }) => this.json<Chat>('PUT', `/chats/${chatId}/course`, body);
  quickReplies = () => this.json<QuickReply[]>('GET', '/quick-replies');
  saveQuickReplies = (list: QuickReply[]) =>
    this.json<QuickReply[]>('PUT', '/quick-replies', list.map(({ label, text }) => ({ label, text })));
  chatExportLink = (chatId: string, format: 'md' | 'txt' | 'jsonl') =>
    this.json<{ url: string }>('POST', `/chats/${chatId}/export-link`, { format });
  importChat = (fileBase64: string, fileName: string, characterId: string) =>
    this.json<Chat & { imported: number }>('POST', '/chats/import', { fileBase64, fileName, characterId });

  // ---- settings ----
  settings = () => this.json<AppSettings>('GET', '/settings');
  saveSettings = (update: SettingsUpdate) => this.json<AppSettings>('PUT', '/settings', update);
  models = () => this.json<ModelInfo[]>('GET', '/models');

  // ---- online voices ----
  voices = () => this.json<OnlineVoices>('GET', '/voices');
  // Returns an address the audio player can load by itself (a short-lived signed link), so the
  // iPhone's web view streams the audio instead of holding it in memory. Older servers send the
  // audio itself; then it becomes a blob: URL that the caller must revoke.
  async tts(voice: string, text: string, signal?: AbortSignal): Promise<string> {
    let res: Response;
    try {
      res = await fetchWithin(
        '/tts',
        { method: 'POST', headers: this.headers(true), body: JSON.stringify({ voice, text, link: true }), signal },
        40_000,
      );
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if ((e as Error).name === 'AbortError') throw e;
      throw new ApiError("Can't reach the server. Check your connection.", 0);
    }
    if (!res.ok) await this.fail(res);
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      const { url } = (await res.json()) as { url: string };
      return url;
    }
    return URL.createObjectURL(await res.blob());
  }

  // ---- Story Assistant ----
  assistantThreads = () => this.json<AssistantThread[]>('GET', '/assistant/threads');
  createThread = (adult: boolean) => this.json<AssistantThread>('POST', '/assistant/threads', { adult });
  assistantThread = (id: string) =>
    this.json<{ thread: AssistantThread; messages: AssistantMessage[] }>('GET', `/assistant/threads/${id}`);
  deleteThread = (id: string) => this.json<void>('DELETE', `/assistant/threads/${id}`);
  markDraftSaved = (messageId: string, index: number, savedId: string) =>
    this.json<AssistantMessage>('PUT', `/assistant/messages/${messageId}/drafts/${index}`, { saved_id: savedId });

  // ---- pictures ----
  imageModels = () => this.json<ImageModels>('GET', '/image-models');
  picturePrompt = (chatId: string, messageId?: string, framing: Framing = 'auto', look: PictureLook = {}) =>
    this.json<{ prompt: string }>('POST', `/chats/${chatId}/picture-prompt`, { messageId, framing, look });
  savePictureEdits = (pictureId: string, edits: Edits | null) => this.json<unknown>('PUT', `/pictures/${pictureId}/edits`, { edits });
  makePicture = (chatId: string, body: { messageId?: string; prompt?: string; shape?: PictureShape; refs?: PictureRef[] }) =>
    this.json<Picture>('POST', `/chats/${chatId}/pictures`, body);
  // ---- the Create tab: pictures outside any chat ----
  studioPictures = () => this.json<Picture[]>('GET', '/studio/pictures');
  studioPicturePrompt = (body: { idea: string; adult: boolean; framing: Framing; look: PictureLook; characterIds?: string[] }) =>
    this.json<{ prompt: string }>('POST', '/studio/picture-prompt', body);
  makeStudioPicture = (body: { prompt: string; adult: boolean; shape: PictureShape; characterIds?: string[]; refs?: PictureRef[] }) =>
    this.json<Picture>('POST', '/studio/pictures', body);
  setAutoPicture = (chatId: string, on: boolean) => this.json<Chat>('PUT', `/chats/${chatId}/auto-picture`, { on });
  // Let the AI use the remote device (Pulse Remote) in this chat.
  setDevice = (chatId: string, on: boolean) => this.json<Chat>('PUT', `/chats/${chatId}/device`, { on });
  setDeviceUse = (chatId: string, use: DeviceUse) => this.json<Chat>('PUT', `/chats/${chatId}/device`, { use });
  deletePicture = (id: string) => this.json<void>('DELETE', `/pictures/${id}`);
  async pictureBlob(id: string): Promise<Blob> {
    return (await this.request('GET', `/pictures/${id}/file`)).blob();
  }
  // ---- comics ----
  comicScript = (chatId: string, body: { messageId?: string; panels: number }) =>
    this.json<ComicScript>('POST', `/chats/${chatId}/comic-script`, body);
  makeComic = (chatId: string, body: { messageId?: string; title: string; style: string; shape: PictureShape; panels: ComicScriptPanel[] }) =>
    this.json<Comic>('POST', `/chats/${chatId}/comics`, body);
  comic = (id: string) => this.json<Comic>('GET', `/comics/${id}`);
  updateComic = (id: string, body: { title?: string; panel?: { index: number; caption: string; lines: ComicLine[] } }) =>
    this.json<Comic>('PUT', `/comics/${id}`, body);
  redrawPanel = (id: string, index: number, scene?: string) => this.json<Comic>('POST', `/comics/${id}/panels/${index}/redraw`, { scene });
  deleteComic = (id: string) => this.json<void>('DELETE', `/comics/${id}`);
  // ---- videos ----
  videoModels = () => this.json<VideoModels>('GET', '/video-models');
  // Without a chat (null), these are for the Create tab: the description is written from `idea`.
  videoPrompt = (chatId: string | null, body: { messageId?: string; pictureId?: string; framing?: Framing; idea?: string; adult?: boolean; characterIds?: string[] }) =>
    this.json<{ prompt: string }>('POST', `${madeIn(chatId)}/video-prompt`, body);
  videoQuote = (
    chatId: string | null,
    body: { pictureId?: string; prompt?: string; duration: number; shape: PictureShape; audio: boolean; adult?: boolean; characterIds?: string[]; refs?: PictureRef[] },
  ) => this.json<VideoQuote>('POST', `${madeIn(chatId)}/video-quote`, body);
  makeVideo = (
    chatId: string | null,
    body: {
      messageId?: string;
      pictureId?: string;
      prompt: string;
      duration: number;
      shape: PictureShape;
      audio: boolean;
      adult?: boolean;
      characterIds?: string[];
      refs?: PictureRef[];
    },
  ) => this.json<Video>('POST', `${madeIn(chatId)}/videos`, body);
  studioVideos = () => this.json<Video[]>('GET', '/studio/videos');
  video = (id: string) => this.json<Video>('GET', `/videos/${id}`);
  deleteVideo = (id: string) => this.json<void>('DELETE', `/videos/${id}`);
  // A short-lived signed address the video player can load and seek by itself.
  videoLink = (id: string) => this.json<{ url: string }>('GET', `/videos/${id}/link`);
  portraitPrompt = (characterId: string) => this.json<{ prompt: string }>('POST', `/characters/${characterId}/portrait-prompt`, {});
  makePortrait = (characterId: string, prompt?: string) =>
    this.json<{ portrait_id: string }>('POST', `/characters/${characterId}/portrait`, { prompt });
  uploadPortrait = (characterId: string, fileBase64: string) =>
    this.json<{ portrait_id: string }>('POST', `/characters/${characterId}/portrait/upload`, { fileBase64 });
  deletePortrait = (characterId: string) => this.json<void>('DELETE', `/characters/${characterId}/portrait`);
  characterRefs = (characterId: string) => this.json<CharacterRef[]>('GET', `/characters/${characterId}/refs`);
  addCharacterRef = (characterId: string, fileBase64: string, label: string) =>
    this.json<CharacterRef>('POST', `/characters/${characterId}/refs`, { fileBase64, label });
  labelCharacterRef = (characterId: string, pictureId: string, label: string) =>
    this.json<CharacterRef>('PUT', `/characters/${characterId}/refs/${pictureId}`, { label });
  deleteCharacterRef = (characterId: string, pictureId: string) =>
    this.json<void>('DELETE', `/characters/${characterId}/refs/${pictureId}`);
  uploadPhoto = (fileBase64: string) => this.json<{ photo_id: string; photo_made: boolean }>('POST', '/me/photo/upload', { fileBase64 });
  makePhoto = () => this.json<{ photo_id: string; photo_made: boolean }>('POST', '/me/photo');
  deletePhoto = () => this.json<void>('DELETE', '/me/photo');

  // ---- memory ----
  memories = (chatId: string) => this.json<Memory[]>('GET', `/chats/${chatId}/memories`);
  addMemory = (chatId: string, fact: string, pinned = false) =>
    this.json<Memory>('POST', `/chats/${chatId}/memories`, { fact, pinned });
  updateMemory = (id: string, fact: string, pinned: boolean) =>
    this.json<Memory>('PUT', `/memories/${id}`, { fact, pinned });
  deleteMemory = (id: string) => this.json<void>('DELETE', `/memories/${id}`);

  // Streams the assistant's reply (server-sent events), calling onDelta with each piece.
  // Resolves with the saved reply. If the connection drops partway, throws DroppedError: the
  // server carries on writing the reply, and the chat screens catch up with replyProgress.
  async stream<T = Message>(
    path: string,
    body: object,
    onDelta: (piece: string) => void,
    signal?: AbortSignal,
    // The assistant says when it starts and stops writing a draft.
    onDrafting?: (drafting: boolean) => void,
  ): Promise<T> {
    const w = watched(signal);
    try {
      let res: Response;
      try {
        res = await fetch(path, {
          method: 'POST',
          headers: this.headers(true),
          body: JSON.stringify({ ...body, stream: true }),
          signal: w.signal,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new DroppedError("Can't reach the server. Check your connection.");
      }
      if (!res.ok) await this.fail(res);

      let saved: T | undefined;
      await readEvents(res, w, signal, (event) => {
        if (event.error) throw new ApiError(event.error, 502);
        if (event.delta) onDelta(event.delta);
        if (typeof event.drafting === 'boolean') onDrafting?.(event.drafting);
        if (event.done && event.message) {
          saved = event.message as T;
          return true;
        }
      });
      if (saved !== undefined) return saved;
      throw new DroppedError('The reply ended early.');
    } finally {
      w.done();
    }
  }
}

const stripId = ({ id: _id, ...e }: LoreEntry) => ({ ...entryDefaults, ...e });

export const api = new Api();

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn't read that file."));
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

// Phone photos are big, so pictures sent as references are made smaller first (longest side
// 1600 pixels, as JPEG). Small pictures and GIFs are sent as they are.
export async function pictureToBase64(file: File, max = 1600): Promise<string> {
  if (file.size < 600_000 || file.type === 'image/gif') return fileToBase64(file);
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.88));
    return fileToBase64(blob ? new File([blob], 'picture.jpg', { type: 'image/jpeg' }) : file);
  } catch {
    return fileToBase64(file);
  }
}
