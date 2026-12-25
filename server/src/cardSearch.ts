import { isIP } from 'node:net';
import { cleanTags, normalizeCard, parseCard, type CharacterFields } from './cards.js';
import { normalizeLorebook, type ImportedLorebook } from './lore.js';
import { sniffImage } from './images.js';

// Finding character cards online and bringing them in.
//   - Search: Chub (chub.ai / characterhub), which has a public search.
//   - A link: Chub, RisuRealm, JannyAI (and JanitorAI links, which JannyAI mirrors), or any
//     direct link to a PNG or JSON card file.
// Nothing is saved here: the card opens in the character editor first, like a card file.

export interface CardHit {
  site: 'chub';
  // What to pass back to import it: the card's page address.
  url: string;
  name: string;
  tagline: string;
  tags: string[];
  creator: string;
  picture: string | null;
  stars: number;
  downloads: number;
  tokens: number;
  adult: boolean;
}

export interface OnlineCard extends CharacterFields {
  lorebook?: ImportedLorebook;
  // The card as it came ({ format, card } as JSON text), kept for export.
  card_original?: string | null;
  // The card's picture (base64), to become the portrait.
  picture?: string;
  adult: boolean;
  source: string;
}

export class CardError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;
const MAX_FILE = 15 * 1024 * 1024;
const TIMEOUT = 20_000;
const PICTURE_TIMEOUT = 12_000;
// Bigger pictures are left out (the portrait can be at most 10 MB).
const MAX_PICTURE = 8 * 1024 * 1024;
const HEADERS = { Accept: 'application/json', 'User-Agent': 'StoryApp/1.0 (character import)' };

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const isAdultTag = (t: string) => /^(nsfw|nsfl|adult|18\+|explicit|smut|lewd)$/i.test(t.trim());

// Redirects are followed by hand, so each address they lead to is checked too.
async function get(f: Fetch, url: string, init: RequestInit = {}, timeout = TIMEOUT): Promise<Response> {
  let at = url;
  for (let hops = 0; hops <= 4; hops++) {
    let res: Response;
    try {
      res = await f(at, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    } catch (e: any) {
      throw new CardError(`Couldn't reach ${new URL(at).hostname}: ${e?.name === 'TimeoutError' ? 'it took too long' : e.message}`);
    }
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!next) return res;
    const target = safeUrl(new URL(next, at).toString());
    if (!target) throw new CardError('That link leads somewhere the app may not go.', 400);
    at = target.toString();
    // A redirected POST becomes a GET, as browsers do.
    if (res.status !== 307 && res.status !== 308) init = { ...init, method: 'GET', body: undefined };
  }
  throw new CardError('That link redirects too many times.', 502);
}

// Reads a response body, refusing anything over the limit.
async function body(res: Response): Promise<Buffer> {
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_FILE) throw new CardError('That file is too big to be a character card.', 413);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_FILE) throw new CardError('That file is too big to be a character card.', 413);
  return data;
}

// A refusal from a site, explained. (Chub turns away some countries; JannyAI and others
// sometimes block servers with a "checking your browser" page.)
function refused(site: string, res: Response, text: string): CardError {
  if (/just a moment|cf-chl|challenge-platform|captcha/i.test(text)) {
    return new CardError(`${site} blocked the request from your server (it asks for a browser check).`, 502);
  }
  if (/blocked/i.test(text) && /location|country|region/i.test(text)) {
    return new CardError(`${site} isn't available where your server is.`, 502);
  }
  if (res.status === 404) return new CardError(`${site} couldn't find that character.`, 404);
  return new CardError(`${site} said no (error ${res.status}).`, 502);
}

// ---------- Chub ----------

const CHUB_API = 'https://api.chub.ai';
const CHUB_AVATARS = 'https://avatars.charhub.io/avatars';
export const CHUB_SORTS = ['download_count', 'star_count', 'last_activity_at', 'trending_downloads'] as const;
export type ChubSort = (typeof CHUB_SORTS)[number];

export async function searchChub(
  f: Fetch,
  opts: { query: string; page: number; sort: ChubSort; adult: boolean },
): Promise<{ hits: CardHit[]; more: boolean }> {
  const per = 24;
  const q = new URLSearchParams({
    search: opts.query.trim(),
    first: String(per),
    page: String(opts.page),
    sort: opts.sort,
    asc: 'false',
    include_forks: 'false',
    nsfw: String(opts.adult),
    nsfl: 'false',
    nsfw_only: 'false',
    min_tokens: '50',
  });
  const res = await get(f, `${CHUB_API}/search?${q}`, { headers: HEADERS });
  const text = await res.text();
  if (!res.ok) throw refused('Chub', res, text);
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw refused('Chub', res, text);
  }
  const nodes: any[] = data?.data?.nodes ?? data?.nodes ?? [];
  const hits = nodes
    .filter((n) => n && typeof n.fullPath === 'string' && n.fullPath.includes('/'))
    .map((n): CardHit => {
      const tags: string[] = Array.isArray(n.topics) ? n.topics.filter((t: unknown) => typeof t === 'string') : [];
      return {
        site: 'chub',
        url: `https://chub.ai/characters/${n.fullPath}`,
        name: str(n.name) || n.fullPath.split('/')[1],
        tagline: str(n.tagline) || str(n.description).slice(0, 200),
        tags: tags.filter((t) => !isAdultTag(t)).slice(0, 8),
        creator: n.fullPath.split('/')[0],
        picture: str(n.avatar_url) || null,
        stars: Number(n.starCount ?? 0) || 0,
        downloads: Number(n.nChats ?? n.downloadCount ?? 0) || 0,
        tokens: Number(n.nTokens ?? 0) || 0,
        adult: !!n.nsfw_image || !!n.nsfw || tags.some(isAdultTag),
      };
    })
    // Adult cards stay hidden while Adult mode is off, whatever the site says.
    .filter((h) => opts.adult || !h.adult);
  return { hits, more: nodes.length >= per };
}

// "creator/name" from a Chub address (chub.ai, characterhub.org, venus.chub.ai).
export function chubPath(url: URL): string | null {
  if (!/(^|\.)(chub\.ai|characterhub\.org)$/i.test(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const at = parts[0]?.toLowerCase() === 'characters' ? 1 : 0;
  const [creator, name] = parts.slice(at, at + 2);
  if (!creator || !name || parts[0]?.toLowerCase() === 'lorebooks') return null;
  return `${decodeURIComponent(creator)}/${decodeURIComponent(name)}`;
}

// A character from Chub. First Chub's own API (it has the lorebook and the full-size picture);
// if that fails, the ready-made card file Chub keeps for every character.
async function fromChub(f: Fetch, path: string): Promise<OnlineCard> {
  const source = `https://chub.ai/characters/${path}`;
  try {
    return await fromChubApi(f, path, source);
  } catch (first) {
    console.warn(`Card import: Chub's API failed for ${path}: ${(first as Error).message}. Trying the card file.`);
    try {
      const res = await get(f, `${CHUB_AVATARS}/${path.split('/').map(encodeURIComponent).join('/')}/chara_card_v2.png`);
      if (!res.ok) throw refused('Chub', res, await res.text().catch(() => ''));
      return { ...fromFile(await body(res), source), source };
    } catch (second) {
      console.warn(`Card import: Chub's card file failed for ${path}: ${(second as Error).message}`);
      throw first;
    }
  }
}

async function fromChubApi(f: Fetch, path: string, source: string): Promise<OnlineCard> {
  const res = await get(f, `${CHUB_API}/api/characters/${path.split('/').map(encodeURIComponent).join('/')}?full=true`, { headers: HEADERS });
  const text = await res.text();
  if (!res.ok) throw refused('Chub', res, text);
  let node: any;
  try {
    node = JSON.parse(text)?.node;
  } catch {
    throw refused('Chub', res, text);
  }
  const d = node?.definition;
  if (!d || typeof d !== 'object') throw new CardError("Chub didn't send the character.", 502);
  const tags: string[] = Array.isArray(node.topics) ? node.topics : [];
  // Chub's own names for the card fields (its "personality" is the card's description).
  const card = {
    spec: 'chara_card_v2',
    data: {
      name: str(d.name) || str(node.name),
      description: str(d.personality),
      personality: str(d.tavern_personality),
      scenario: str(d.scenario),
      first_mes: str(d.first_message),
      mes_example: str(d.example_dialogs),
      system_prompt: str(d.system_prompt),
      character_book: d.embedded_lorebook,
    },
  };
  const out: OnlineCard = {
    ...normalizeCard(card),
    tags: cleanTags(tags.filter((t): t is string => typeof t === 'string')),
    card_original: JSON.stringify({ format: 'tavern', card }),
    // Adult when tagged so, the same test the search uses (a racy picture alone doesn't count).
    adult: tags.some((t) => typeof t === 'string' && isAdultTag(t)),
    source,
  };
  if (d.embedded_lorebook) {
    try {
      out.lorebook = normalizeLorebook(d.embedded_lorebook, `${out.name}'s lorebook`);
    } catch {
      // an empty or broken book: import the character anyway
    }
  }
  // The picture, if it comes quickly; the character comes in without it otherwise.
  for (const pictureUrl of [str(node.max_res_url), str(node.avatar_url)]) {
    if (!pictureUrl || !safeUrl(pictureUrl)) continue;
    try {
      const pic = await get(f, pictureUrl, {}, PICTURE_TIMEOUT);
      if (!pic.ok) continue;
      const data = await body(pic);
      if (sniffImage(data) && data.length <= MAX_PICTURE) {
        out.picture = data.toString('base64');
        break;
      }
    } catch {
      // try the smaller one, or go without
    }
  }
  return out;
}

// ---------- RisuRealm and JannyAI ----------

function risuId(url: URL): string | null {
  if (url.hostname.toLowerCase() !== 'realm.risuai.net') return null;
  const m = url.pathname.match(/^\/character\/([a-f0-9-]{16,})\/?$/i);
  return m ? m[1] : null;
}

// JannyAI and JanitorAI addresses end in the character's id, sometimes followed by "_name".
function jannyId(url: URL): string | null {
  if (!/(^|\.)(jannyai\.com|janitorai\.com)$/i.test(url.hostname)) return null;
  const m = url.pathname.match(/\/characters\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1] : null;
}

async function fromJanny(f: Fetch, id: string): Promise<{ data: Buffer; source: string }> {
  const res = await get(f, 'https://api.jannyai.com/api/v1/download', {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ characterId: id }),
  });
  const text = await res.text();
  const help = ' Open the character on jannyai.com, download its card, then use "Import card file".';
  if (!res.ok) throw new CardError(refused('JannyAI', res, text).message + help, 502);
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new CardError(refused('JannyAI', res, text).message + help, 502);
  }
  if (j?.status !== 'ok' || typeof j.downloadUrl !== 'string' || !safeUrl(j.downloadUrl)) {
    throw new CardError(`JannyAI couldn't send that character.${help}`, 502);
  }
  const file = await get(f, j.downloadUrl);
  if (!file.ok) throw new CardError(`JannyAI's card file didn't download (error ${file.status}).${help}`, 502);
  return { data: await body(file), source: `https://jannyai.com/characters/${id}` };
}

// ---------- any link ----------

// Only ordinary public web addresses: no other protocols, and nothing on the server's own
// network (so a link can't be used to look inside it).
export function safeUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
    if (!isIP(host)) return null;
  }
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) {
      return null;
    }
  }
  if (isIP(host) === 6) {
    if (host === '::1' || host === '::' || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host) || host.startsWith('::ffff:')) return null;
  }
  return url;
}

function fromFile(data: Buffer, source: string): OnlineCard {
  let card;
  try {
    card = parseCard(data, new URL(source).pathname);
  } catch (e: any) {
    throw new CardError(`That link isn't a character card (${e.message}).`, 422);
  }
  const isPng = !!sniffImage(data);
  const { original, picture, format: _format, adult, ...fields } = card;
  const kept = original ? JSON.stringify(original) : null;
  return {
    ...fields,
    card_original: kept && kept.length <= 2 * 1024 * 1024 ? kept : null,
    ...(isPng ? { picture: data.toString('base64') } : picture ? { picture } : {}),
    adult,
    source,
  };
}

// Brings in the card at a link.
export async function importFromUrl(f: Fetch, raw: string): Promise<OnlineCard> {
  const url = safeUrl(raw);
  if (!url) throw new CardError("That doesn't look like a web link (it should start with https://).", 400);
  const host = url.hostname.toLowerCase();

  if (/(^|\.)crushon\.ai$/.test(host)) {
    throw new CardError(
      "CrushOn doesn't let its characters be downloaded as cards, so they can't be brought in. You can copy a character's details into a new character by hand.",
      422,
    );
  }
  const chub = chubPath(url);
  if (chub) return fromChub(f, chub);
  if (/(^|\.)(chub\.ai|characterhub\.org)$/.test(host)) throw new CardError("That Chub link isn't a character's page.", 400);

  const janny = jannyId(url);
  if (janny) {
    const { data, source } = await fromJanny(f, janny);
    return fromFile(data, source);
  }
  if (/(^|\.)(jannyai\.com|janitorai\.com)$/.test(host)) throw new CardError("That link isn't a character's page.", 400);

  const risu = risuId(url);
  if (risu) {
    const res = await get(f, `https://realm.risuai.net/api/v1/download/png-v3/${risu}?non_commercial=true`);
    if (!res.ok) throw refused('RisuRealm', res, await res.text());
    return fromFile(await body(res), url.toString());
  }

  // Anything else: a direct link to a PNG or JSON card.
  const res = await get(f, url.toString(), { headers: { Accept: 'image/png,application/json,*/*' } });
  if (!res.ok) throw refused(host, res, await res.text().catch(() => ''));
  const type = res.headers.get('content-type') ?? '';
  const data = await body(res);
  if (/text\/html/i.test(type) && !sniffImage(data)) {
    throw new CardError(
      "That link is a web page, not a card file. On the page, download the card (PNG or JSON) and use \"Import card file\", or paste a link to the file itself.",
      422,
    );
  }
  return fromFile(data, url.toString());
}
