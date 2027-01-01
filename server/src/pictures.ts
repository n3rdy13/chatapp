import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { completeWithFallback, type Completer, type FallbackResult } from './llm.js';
import type { Settings } from './settings.js';
import { isKeyProblem, tryKeys, type NamedKey } from './keys.js';
import { canSee, isUnlocked } from './library.js';
import { pathTo } from './tree.js';
import { storyOf } from './story.js';
import { isSkip } from './prompt.js';
import {
  BASE_NEGATIVE,
  IMAGE_PROVIDERS,
  REF_REQUEST_LIMIT,
  autoPick,
  autoPickRef,
  parseImageModel,
  sniffImage,
  type ImageModel,
  type ImageProvider,
  type ImageService,
  type ImageShape,
  type RefImage,
} from './images.js';

// Pictures in chats, and character portraits.
// The app writes the picture's description (the "prompt") from the recent story with your
// text model, you can edit it, then a picture model draws it. Files are kept on the server.

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const shapeSchema = z.enum(['portrait', 'square', 'landscape']).default('portrait');

// Where the camera is. Choosing it matters more than anything else in the prompt: front-on
// point of view and a side-on view make completely different pictures.
export const FRAMINGS = {
  auto: { label: 'Best fit', camera: 'Choose the one camera position that shows this moment best (every person and the contact between them readable) and state it.' },
  side: { label: 'Side view', camera: 'Use a side-on three-quarter view so every body reads: 35mm lens, camera at hip height, straight-on profile, full bodies in frame.' },
  behind: { label: 'From behind', camera: "Use a rear three-quarter view from behind the main character: 35mm lens, camera at hip height angled slightly down; faces seen in profile or over a shoulder." },
  pov: {
    label: 'Your eyes',
    camera: "Use the point of view of the player: the camera is the player's eyes, 24mm wide lens, high angle looking down. The player appears only as parts of their own body entering from the bottom or side edge of the frame (hands, forearms, torso, legs). Keep the other people's faces and bodies in frame.",
  },
  wide: { label: 'Whole room', camera: 'Use a wide shot of the whole room: 24mm lens, camera at chest height from a corner, everyone head to toe with the setting around them.' },
  close: { label: 'Close-up', camera: 'Use a close-up on the main character: 85mm lens at eye level, head and shoulders down to the waist, background softly out of focus.' },
  portrait: { label: 'Portrait', camera: 'Use a 50mm lens at eye level, front-on, soft even light, sharp focus on the face.' },
} as const;
export type Framing = keyof typeof FRAMINGS;
const framingSchema = z.enum(['auto', 'side', 'behind', 'pov', 'wide', 'close']).default('auto');

// The one-tap choices on the "Make a picture" screen. The writer works them into the description.
const LIGHTS = {
  golden: 'warm golden-hour sunlight, low and from one side, long soft shadows',
  moonlit: 'cool blue moonlight at night, deep shadows, silver highlights',
  lamplit: 'warm lamp or candle light close by, the rest of the room falling into darkness',
  neon: 'coloured neon light in magenta and cyan, glossy reflections, night',
} as const;
const MOODS = {
  tense: 'tense: hard shadows, held stillness, watchful eyes',
  tender: 'tender: soft light, closeness, relaxed hands and faces',
  dreamy: 'dreamy: hazy glow, soft focus at the edges, floating particles',
  playful: 'playful: bright, lively poses, open smiles',
  lonely: 'lonely: lots of empty space around a small figure, muted colour',
} as const;
const STYLES = {
  cinematic: 'cinematic photo, shallow depth of field, film grain',
  oil: 'oil painting with visible brushwork',
  anime: 'anime illustration with clean line art and cel shading',
  comic: 'comic book art with bold inks and flat colour',
  pencil: 'detailed pencil drawing in black and white',
} as const;
const keysOf = <T extends object>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];
const lookSchema = z
  .object({ light: z.enum(keysOf(LIGHTS)).optional(), mood: z.enum(keysOf(MOODS)).optional(), style: z.enum(keysOf(STYLES)).optional() })
  .default({});
type Look = z.infer<typeof lookSchema>;

const slider = z.number().int().min(-100).max(100);
const editsSchema = z.object({
  b: slider,
  c: slider,
  s: slider,
  w: slider,
  crop: z.enum(['full', 'tall', 'square', 'wide']),
  // Where a crop sits, top (0) to bottom (100).
  y: z.number().int().min(0).max(100),
});

const clip = (s: string, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export class PictureError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export function registerPictures(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    settings: Settings;
    completer: Completer;
    firstTokenMs?: number;
    imageServices: Record<ImageProvider, ImageService>;
    mediaDir?: string;
    chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
    chatContext: (chat: any) => Promise<{ cast: any[]; scenario: any }>;
    chatIsHidden: (req: FastifyRequest, chatId: string | null) => Promise<boolean>;
  },
) {
  const { settings, completer, firstTokenMs, imageServices } = deps;
  const dir = deps.mediaDir ? join(deps.mediaDir, 'pictures') : null;
  if (dir) mkdirSync(dir, { recursive: true });
  const fileOf = (p: { id: string; mime: string }) => join(dir!, `${p.id}.${EXT[p.mime] ?? 'img'}`);

  // ---------- which picture model ----------
  const listCache = new Map<ImageProvider, { at: number; key: string; list: ImageModel[] }>();
  async function listFor(provider: ImageProvider): Promise<{ configured: boolean; models: ImageModel[]; error?: string }> {
    const keys = await settings.keys(provider);
    if (!keys.length) return { configured: false, models: [] };
    const key = keys.map((k) => k.value).join('|');
    const cached = listCache.get(provider);
    if (cached && cached.key === key && Date.now() - cached.at < 3_600_000) return { configured: true, models: cached.list };
    try {
      const list = await tryKeys(keys, (k) => imageServices[provider].list(k));
      listCache.set(provider, { at: Date.now(), key, list });
      return { configured: true, models: list };
    } catch (e: any) {
      return { configured: true, models: [], error: e.message };
    }
  }

  async function autoChoice(adult: boolean) {
    const lists: Partial<Record<ImageProvider, ImageModel[]>> = {};
    for (const p of IMAGE_PROVIDERS) lists[p] = (await listFor(p)).models;
    return autoPick(adult, lists);
  }

  async function modelFor(adult: boolean): Promise<{ provider: ImageProvider; model: string; keys: NamedKey[] }> {
    const chosen = parseImageModel(await settings.option(adult ? 'image_model_adult' : 'image_model'));
    const pick = chosen ?? (await autoChoice(adult));
    if (!pick) {
      throw new PictureError(
        adult
          ? 'Adult pictures need a Venice key. Add it in Settings › Venice.'
          : 'Pictures need an OpenRouter or Venice key. Add one in Settings.',
      );
    }
    const keys = await settings.keys(pick.provider);
    if (!keys.length) {
      throw new PictureError(
        `The chosen picture model uses ${pick.provider === 'venice' ? 'Venice' : 'OpenRouter'}, but there's no key for it. Add one in Settings.`,
      );
    }
    return { ...pick, keys };
  }

  // The picture model chosen in Settings right now (or the automatic pick), for the prompt
  // writer. Undefined when there isn't one; the prompt is then written without it.
  async function pictureModelName(adult: boolean): Promise<string | undefined> {
    try {
      const m = await modelFor(adult);
      const name = (await listFor(m.provider)).models.find((x) => x.id === m.model)?.name;
      return name && name !== m.model ? `${name} (${m.provider}:${m.model})` : `${m.provider}:${m.model}`;
    } catch {
      return undefined;
    }
  }

  // ---------- reference pictures (keeping faces the same) ----------
  // Venice can make a new picture from the description plus up to a few pictures of the people
  // in it. The characters' portraits are those pictures, so the same face appears every time.
  let refCache: { at: number; key: string; list: ImageModel[] } | null = null;
  async function refList(): Promise<{ configured: boolean; models: ImageModel[]; error?: string }> {
    const keys = await settings.keys('venice');
    const svc = imageServices.venice;
    if (!keys.length || !svc.listRef) return { configured: false, models: [] };
    const key = keys.map((k) => k.value).join('|');
    if (refCache && refCache.key === key && Date.now() - refCache.at < 3_600_000) return { configured: true, models: refCache.list };
    try {
      const list = await tryKeys(keys, (k) => svc.listRef!(k));
      refCache = { at: Date.now(), key, list };
      return { configured: true, models: list };
    } catch (e: any) {
      return { configured: true, models: [], error: e.message };
    }
  }

  // force: your own pictures were added for this one, so they're used even with "Keep faces the same" off.
  async function refModelFor(adult: boolean, force = false): Promise<{ model: string; maxImages: number; keys: NamedKey[] } | null> {
    if (!force && (await settings.option('picture_refs')) === 'off') return null;
    const keys = await settings.keys('venice');
    if (!keys.length || !imageServices.venice.makeWithRefs) return null;
    const { models } = await refList();
    const chosen = (await settings.option('image_ref_model')).trim();
    const model = chosen || autoPickRef(adult, models);
    if (!model) return null;
    return { model, maxImages: models.find((m) => m.id === model)?.maxImages ?? 3, keys };
  }

  // The cast members the description names (in the order they first appear), who have a portrait.
  // In a one-character chat the character counts even when the description doesn't name them.
  function namedIn<T extends { name: string }>(people: T[], prompt: string): T[] {
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const at = (c: T) => {
      const first = String(c.name).trim().split(/\s+/)[0];
      const words = [c.name.trim(), ...(first.length >= 3 ? [first] : [])];
      const hits = words.map((w) => prompt.search(new RegExp(`(^|[^\\p{L}])${esc(w)}($|[^\\p{L}])`, 'iu'))).filter((i) => i >= 0);
      return hits.length ? Math.min(...hits) : -1;
    };
    return people
      .map((c) => ({ c, i: at(c) }))
      .filter((x) => x.i >= 0)
      .sort((a, b) => a.i - b.i)
      .map((x) => x.c);
  }
  const castInPrompt = (cast: any[], prompt: string) => {
    const named = namedIn(cast, prompt);
    return named.length || cast.length !== 1 ? named : cast;
  };

  // A character's extra reference pictures (outfits, other angles), oldest first.
  const extraRefsOf = (characterId: string) =>
    db.query<{ id: string; ref_label: string }>(
      'SELECT id, ref_label FROM pictures WHERE character_id = $1 AND ref_label IS NOT NULL ORDER BY created_at, id',
      [characterId],
    );

  // Which pictures could go with this description, most important first: the pictures you
  // added for it, then each person's look (a character's portrait, a player's photo of
  // themselves), then the characters' extra pictures.
  // CHANGED: allCast (the Create tab): every chosen character lends their portrait, whether
  // or not the description names them.
  async function refSources(opts: {
    prompt: string;
    cast?: any[];
    players?: { name: string; photo_id?: string | null }[];
    uploads?: { data: Buffer; mime: string; label: string }[];
    allCast?: boolean;
  }): Promise<RefSource[]> {
    const main: RefSource[] = (opts.uploads ?? []).map((u) => ({ what: u.label.trim() || undefined, upload: u }));
    const extras: RefSource[] = [];
    const chosen = opts.allCast ? (opts.cast ?? []) : opts.cast?.length ? castInPrompt(opts.cast, opts.prompt) : [];
    for (const c of chosen) {
      let more = c.id ? await extraRefsOf(c.id) : [];
      if (c.portrait_id) {
        main.push({ person: c.name, pictureId: c.portrait_id });
      } else if (more.length) {
        main.push({ person: c.name, what: more[0].ref_label.trim() || undefined, pictureId: more[0].id });
        more = more.slice(1);
      }
      extras.push(...more.map((m) => ({ person: c.name, what: m.ref_label.trim() || 'another picture of them', pictureId: m.id })));
    }
    for (const p of namedIn((opts.players ?? []).filter((x) => x.photo_id), opts.prompt)) {
      main.push({ person: p.name, pictureId: p.photo_id! });
    }
    return [...main, ...extras];
  }

  // One reference picture and what it shows. person: the name when it's someone's look
  // (their portrait or photo); what: a character's extra picture or one of yours ("her dress").
  type Ref = { person?: string; what?: string; image: RefImage };
  type RefSource = { person?: string; what?: string; pictureId?: string; upload?: { data: Buffer; mime: string } };

  // The pictures to send, in order of importance, up to what the model takes.
  async function loadRefs(sources: RefSource[], max: number, limit = REF_REQUEST_LIMIT): Promise<Ref[]> {
    const out: Ref[] = [];
    let size = 0;
    for (const s of sources) {
      if (out.length >= max) break;
      let data: Buffer;
      let mime: string;
      if (s.upload) {
        ({ data, mime } = s.upload);
      } else {
        const row = (await db.query<any>('SELECT id, mime FROM pictures WHERE id = $1', [s.pictureId]))[0];
        if (!row || !existsSync(fileOf(row))) continue;
        data = readFileSync(fileOf(row));
        mime = row.mime;
      }
      const sent = Math.ceil(data.length / 3) * 4 + 100;
      if (size + sent > limit) continue;
      size += sent;
      out.push({ person: s.person, what: s.what, image: { data, mime: sniffImage(data) ?? mime } });
    }
    return out;
  }

  // Videos name the pictures the way reference-to-video models read them: <Image 1>, <Image 2>...
  const refName = (i: number, kind: 'picture' | 'video') => (kind === 'video' ? `<Image ${i + 1}>` : `picture ${i + 1}`);
  const refLine = (r: Ref, i: number, kind: 'picture' | 'video') =>
    `- ${refName(i, kind)}: ${r.person && r.what ? `${r.person}, ${r.what}` : r.person ? r.person : r.what || 'something to include'}`;

  // The reference block, put in front of the description.
  const refPrompt = (refs: Ref[], prompt: string, kind: 'picture' | 'video' = 'picture') => {
    const people = refs.some((r) => r.person);
    const things = refs.some((r) => !r.person || r.what);
    const thing = kind === 'video' ? 'video' : 'picture';
    return [
      'Reference pictures:',
      ...refs.map((r, i) => refLine(r, i, kind)),
      `Make a brand-new ${thing} of the scene described below.`,
      people ? 'Give each person the same face, hair, skin tone and build as in their reference pictures, so they are clearly recognisable.' : '',
      things ? `Where a reference picture shows clothes, a place or an object, make it look the same in the new ${thing}.` : '',
      "Take the pose, framing and background from the description, not from the reference pictures; take clothes from the description unless a reference picture is of clothes.",
      '',
      prompt,
    ]
      .filter((l, i, all) => l !== '' || i === all.length - 2)
      .join('\n');
  };

  // One answer from your text models (the adult ones for adult chats), with the backups.
  async function ask(adult: boolean, system: string, material: string): Promise<string> {
    const models = (await settings.models(adult ? 'adult' : 'normal')).list;
    const result: FallbackResult = { usedBackup: false, failures: [] };
    let text = '';
    for await (const piece of completeWithFallback(
      completer,
      {
        models,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: material },
        ],
        apiKey: (await settings.key('openrouter')).value,
        tuning: await settings.tuning(),
        firstTokenMs,
      },
      result,
    )) {
      text += piece;
    }
    return text;
  }

  // ---------- writing the prompt ----------
  // Image generators draw one frozen instant from a description; they can't show a sequence,
  // sounds or feelings. So the prompt is written like a shot list: one moment, who is where
  // in the frame (each person's looks right beside their pose), how they touch, the camera,
  // the place and light, and what may be cropped.
  //
  // kind: a still picture, a short video, or the movement to add to an existing picture.
  type PromptKind = 'picture' | 'video' | 'motion';
  async function writePrompt(
    adult: boolean,
    task: string,
    material: string,
    kind: PromptKind = 'picture',
    framing: Framing = 'auto',
    styleOverride?: string,
    // The model that will make it (videos pass theirs in). Pictures look up the picture model
    // chosen in Settings right now, so changing the menu changes what the writer is told.
    target?: string,
  ): Promise<string> {
    const model = target ?? (kind === 'picture' ? await pictureModelName(adult) : undefined);
    const modelLine = model
      ? `The ${kind === 'picture' ? 'picture' : 'video'} will be made with this model: ${model}. Write the prompt the way that model reads prompts best.`
      : '';
    const style = (styleOverride ?? (await settings.option('picture_style'))).trim();
    const styleLine =
      kind === 'motion' ? '' : style ? `End with the visual style: ${style}.` : 'End with a visual style that suits the story (e.g. cinematic photo, oil painting).';
    const contentLine = adult
      ? 'This is for an adult (18+) story: nudity and explicit sexual content between adults are allowed when the scene calls for it. Everyone shown must be clearly adult. In explicit moments, name the body parts and the contact between them plainly and specifically: vague words make the generator blur or guess the anatomy.'
      : 'Keep it non-explicit: no nudity or sexual content.';
    const camera = FRAMINGS[framing].camera;

    let system: string;
    if (kind === 'motion') {
      system = [
        'You write prompts for an AI video generator that brings an existing picture to life. Output only the prompt: 25–70 words in the present tense.',
        modelLine,
        task,
        'The picture already shows who and where. Describe only what moves and how: body movement, expressions, hair and clothes, things in the scene (wind, fire, water, light), and the camera movement. Keep it subtle and natural, a few seconds long. No names, no captions.',
        contentLine,
      ].join('\n');
    } else {
      const still = kind === 'picture';
      system = [
        still
          ? 'You write prompts for an AI image generator. Image generators draw ONE frozen instant: they cannot show a sequence of events, sounds, thoughts or dialogue. Output only the prompt.'
          : 'You write prompts for an AI video generator. It films ONE continuous shot of a few seconds: one simple action, no cuts, no sequence of events. Output only the prompt.',
        modelLine,
        task,
        'How to write it:',
        still
          ? '1. Pick one frozen instant: the most telling moment at the very end of the last message. Describe it as already happening and held still (positions already taken, contact already made). Never describe a sequence ("then", "begins to", "about to", "after").'
          : '1. Pick one moment at the very end of the last message and the one simple action that happens in it. Start from positions already taken, then say what moves.',
        '2. Open with one sentence: how many people, where they are, the camera view and what is in frame. For example: "Two adults in a candlelit tavern, side-on three-quarter view, full bodies in frame."',
        "3. Then place each person shown, one at a time, like a floor plan, using positions in the frame written in capitals (FOREGROUND, CENTER, BACKGROUND, LEFT EDGE, RIGHT, UPPER LEFT…). For each person: their name as a label, a dash, then a short physical description taken from their appearance notes (sex, age, build, skin, hair, eyes, glasses, tattoos, clothing or lack of it), then their pose, where their hands are, where they look, and their visible expression. Keep each person's looks right next to their own pose so the generator can't mix people up or merge them. Names are only labels: always follow a name with the physical description.",
        '4. Where people touch, say exactly which body part touches which, and where.',
        `5. Camera: lens (24mm, 35mm, 50mm or 85mm), camera height (eye level, hip height, high angle, low angle) and angle (front-on, side profile, three-quarter, from behind)${still ? '' : ', and how the camera moves (static, slow push in, slow pan, handheld)'}. ${camera}`,
        '6. Setting: the surface they are on, the room or place, the light source and its direction (for example warm window light through blinds), and the time of day. Never leave the background empty.',
        "7. Cropping: say what must stay in frame and what may leave it (for example \"Nothing cropped except the viewer's legs\").",
        `8. ${styleLine}`,
        `Write plain sentences in one block of ${still ? '90–220' : '80–200'} words. No bullet points, no headings, no quotation marks, no dialogue, no captions or words in the picture, no story summary, no feelings that can't be seen.`,
        contentLine,
      ].join('\n');
    }
    let text: string;
    try {
      text = await ask(adult, system, material);
    } catch (e: any) {
      throw new PictureError(`Couldn't write the ${kind === 'picture' ? 'picture' : 'video'} description: ${e.message}`, 502);
    }
    const prompt = text
      .replace(/^```\w*|```$/g, '')
      .replace(/^\s*(prompt|image prompt|video prompt)\s*:\s*/i, '')
      .replace(/^["“]|["”]$/g, '')
      .trim();
    if (!prompt) throw new PictureError(`Couldn't write the ${kind === 'picture' ? 'picture' : 'video'} description. Try again.`, 502);
    return prompt.slice(0, 4000);
  }

  const appearanceOf = (c: any) =>
    c.appearance?.trim() ? `Appearance: ${clip(c.appearance, 800)}` : c.description?.trim() ? `Appearance (from their description): ${clip(c.description, 500)}` : 'Appearance: not described';

  // What a picture of this chat is drawn from: who's in it and how they look, the players,
  // the setting, and the last few messages up to messageId (or where the chat is now).
  async function storyMaterial(req: FastifyRequest, chat: any, messageId: string | null, count?: number) {
    const ctx = await deps.chatContext(chat);
    const leaf = messageId ?? chat.active_leaf;
    const path = await pathTo(db, leaf);
    if (messageId && !path.length) throw new PictureError('message not found', 404);
    const story = chat.mode === 'story';
    // In a story, your directions aren't part of what happens; the passages are.
    const recent = path
      .filter((m) => m.role !== 'system' && !(story && m.role === 'user') && !(m.role === 'user' && isSkip(m.content)))
      .slice(-(count ?? (story ? 3 : 6)));
    const users = await db.query<any>('SELECT id, name, appearance FROM users ORDER BY created_at');
    const names = new Map(users.map((u: any) => [u.id, u.name]));
    const speaker = (m: any) =>
      story
        ? 'Story'
        : m.role === 'user'
        ? (names.get(m.author_id) ?? req.user!.name)
        : ctx.cast.length === 1 && !ctx.scenario
          ? ctx.cast[0].name
          : 'Narrator';
    // The players: whoever is playing this chat (both of you when it's played together).
    // (A story's authors aren't in it.)
    const players = story ? [] : users.filter((u: any) => (chat.together ? true : u.id === (chat.created_by ?? req.user!.id)));
    const parts: string[] = [];
    if (ctx.cast.length) parts.push(`## Characters\n${ctx.cast.map((c: any) => `### ${c.name}\n${appearanceOf(c)}`).join('\n\n')}`);
    if (players.length) parts.push(
      `## The player${players.length > 1 ? 's' : ''}\n${players
        .map((u: any) => `### ${u.name}\n${u.appearance?.trim() ? `Appearance: ${clip(u.appearance, 600)}` : 'Appearance: not described (if shown, keep them generic, or show only hands and arms)'}`)
        .join('\n\n')}`,
    );
    const setting = (story ? storyOf(chat).premise : '') || ctx.scenario?.premise || (ctx.cast.length === 1 ? ctx.cast[0].scenario : '');
    if (setting?.trim()) parts.push(`## Setting\n${clip(setting, 800)}`);
    const storyPart = `## The story so far (most recent last)\n${recent.map((m) => `${speaker(m)}: ${story ? `…${clip(m.content.slice(-3000), 3000)}` : clip(m.content, 1200)}`).join('\n\n')}`;
    return { ctx, story, players, parts, storyPart, leaf };
  }

  async function promptForChat(
    req: FastifyRequest,
    chat: any,
    messageId: string | null,
    kind: PromptKind = 'picture',
    framing: Framing = 'auto',
    target?: string,
    look: Look = {},
  ) {
    const { story, players, parts, storyPart } = await storyMaterial(req, chat, messageId);
    parts.push(storyPart);
    const who = players.map((u: any) => u.name).join(' and ');
    parts.push(
      story
        ? `${kind === 'picture' ? 'Show the single moment at the very end of the last passage as one picture.' : 'Show the moment at the very end of the last passage as one short video shot.'}${
            framing === 'pov' ? " The camera is the eyes of the story's main character." : ''
          }`
        : framing === 'pov'
        ? `The camera is the eyes of ${req.user!.name} (a player). Show the moment at the very end of the last message from there.`
        : `${who} ${players.length > 1 ? 'are the players' : 'is the player'}: show them only if the moment includes them. ${
            kind === 'picture' ? 'Show the single moment at the very end of the last message as one picture.' : 'Show the moment at the very end of the last message as one short video shot.'
          }`,
    );
    const task = [
      kind === 'picture' ? 'You turn a moment from an interactive story into a picture.' : 'You turn a moment from an interactive story into a short video clip.',
      ...lookLines(look),
    ]
      .filter(Boolean)
      .join('\n');
    return writePrompt(
      chat.adult,
      task,
      parts.join('\n\n'),
      kind,
      framing,
      look.style ? STYLES[look.style] : undefined,
      target,
    );
  }

  const lookLines = (look: Look) => [
    look.light ? `The person chose this lighting, so use it even if the story suggests another: ${LIGHTS[look.light]}.` : '',
    look.mood ? `The person chose this mood; show it through things that can be seen: ${MOODS[look.mood]}.` : '',
  ];

  // The Create tab: the same writer, working from the person's own idea instead of a story.
  // CHANGED: cast — the characters the person chose to draw into the picture.
  function promptForIdea(
    adult: boolean,
    idea: string,
    kind: 'picture' | 'video',
    framing: Framing,
    target?: string,
    look: Look = {},
    cast: any[] = [],
  ) {
    const material = [
      cast.length ? `## Characters\n${cast.map((c: any) => `### ${c.name}\n${appearanceOf(c)}`).join('\n\n')}` : '',
      `## The idea (the last message)\n${idea}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    return writePrompt(
      adult,
      [
        `You turn a person's idea into a ${kind === 'picture' ? 'picture' : 'short video clip'}. There is no story: the idea is the last message. Keep everything they asked for, and add only the detail a ${kind} needs.`,
        cast.length ? `The characters named above are in the ${kind === 'picture' ? 'picture' : 'video'}: use their names and appearance notes exactly.` : '',
        ...lookLines(look),
      ]
        .filter(Boolean)
        .join('\n'),
      material,
      kind,
      framing,
      look.style ? STYLES[look.style] : undefined,
      target,
    );
  }

  // A portrait that also works as the character's reference look: one person, face clearly visible.
  async function promptForPortrait(c: any) {
    return writePrompt(
      c.adult,
      'You write a portrait of one character, to be the reference for how they look: alone, facing the viewer, face clearly visible and evenly lit, head to waist, with a simple background that hints at their world.',
      `## Character\n### ${c.name}\n${appearanceOf(c)}\n\n## About them\n${clip(c.description, 800)}\n${c.personality ? `Personality: ${clip(c.personality, 300)}` : ''}`,
      'picture',
      'portrait',
    );
  }

  // ---------- making and saving ----------
  // CHANGED: allCast — studio only: use every chosen character's portrait regardless of
  // whether the prompt names them.
  async function make(opts: {
    req: FastifyRequest;
    adult: boolean;
    prompt: string;
    shape: ImageShape;
    chatId?: string | null;
    messageId?: string | null;
    characterId?: string | null;
    // People who may be in the picture; those named in the description lend their portrait.
    cast?: any[];
    // The players, with their photo of themselves if they added one.
    players?: { name: string; photo_id?: string | null }[];
    // Pictures you added for this one picture.
    uploads?: { data: Buffer; mime: string; label: string }[];
    // A comic panel: kept with the comic, not shown under a message.
    comicId?: string | null;
    // Made on the Create tab, outside any chat.
    studio?: boolean;
    // Studio: use every chosen character's portrait regardless of prompt naming.
    allCast?: boolean;
  }) {
    if (!dir) throw new PictureError('Pictures need a media folder on the server.', 503);
    const quality = (await settings.option('picture_quality')) === 'high' ? 'high' : 'standard';

    // First try to use the reference pictures (portraits, photos, your own). If that doesn't
    // work for any reason, the picture is made the usual way and the reason is passed back.
    let faces: string[] = [];
    let facesNote: string | undefined;
    const yours = opts.uploads?.length ?? 0;
    const sources = await refSources(opts);
    if (sources.length) {
      const r = await refModelFor(opts.adult, yours > 0);
      if (!r && yours) {
        facesNote = "Your pictures weren't used: that needs a Venice key (Settings › Venice), so this one was made from the description only.";
      }
      if (r) {
        const refs = await loadRefs(sources, r.maxImages);
        if (refs.length) {
          try {
            const img = await tryKeys(r.keys, (k) =>
              imageServices.venice.makeWithRefs!(k, r.model, refPrompt(refs, opts.prompt), opts.shape, refs.map((x) => x.image), {
                adult: opts.adult,
                quality,
              }),
            );
            faces = [...new Set(refs.map((x) => x.person).filter((n): n is string => !!n))];
            const pic = await save(opts.req, { ...opts, mime: img.mime, data: img.data, model: `venice:${r.model}` });
            return { ...pic, faces, refs_used: refs.length };
          } catch (e: any) {
            facesNote = isKeyProblem(e)
              ? e.message
              : `Couldn't use the reference pictures (${e.message.replace(/\.$/, '')}), so this one was made the usual way.`;
          }
        }
      }
    }

    const m = await modelFor(opts.adult);
    let img;
    try {
      // Things to keep out of the picture: the built-in list plus your own (Settings › Pictures).
      const extra = [await settings.option('picture_negative'), opts.adult ? await settings.option('picture_negative_adult') : '']
        .map((x) => x.trim())
        .filter(Boolean);
      const negative = [BASE_NEGATIVE, ...extra].join(', ');
      img = await tryKeys(m.keys, (k) => imageServices[m.provider].make(k, m.model, opts.prompt, opts.shape, { adult: opts.adult, negative, quality }));
    } catch (e: any) {
      throw new PictureError(e.message, 502);
    }
    const pic = await save(opts.req, { ...opts, mime: img.mime, data: img.data, model: `${m.provider}:${m.model}` });
    return facesNote ? { ...pic, faces, faces_note: facesNote } : pic;
  }

  async function save(
    req: FastifyRequest,
    p: {
      adult: boolean;
      prompt: string;
      mime: string;
      data: Buffer;
      model: string | null;
      chatId?: string | null;
      messageId?: string | null;
      characterId?: string | null;
      refLabel?: string | null;
      comicId?: string | null;
      studio?: boolean;
    },
  ) {
    const id = newId();
    const mime = sniffImage(p.data) ?? p.mime;
    writeFileSync(join(dir!, `${id}.${EXT[mime] ?? 'img'}`), p.data);
    const rows = await db.query<any>(
      `INSERT INTO pictures (id, created_by, chat_id, message_id, character_id, prompt, model, mime, adult, ref_label, comic_id, studio)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, chat_id, message_id, character_id, prompt, model, mime, adult, created_at`,
      [id, req.user!.id, p.chatId ?? null, p.messageId ?? null, p.characterId ?? null, p.prompt, p.model, mime, p.adult, p.refLabel ?? null, p.comicId ?? null, !!p.studio],
    );
    return rows[0];
  }

  async function removePicture(id: string) {
    const p = (await db.query<any>('SELECT id, mime FROM pictures WHERE id = $1', [id]))[0];
    if (!p) return;
    await db.query('DELETE FROM pictures WHERE id = $1', [id]);
    await db.query('UPDATE characters SET portrait_id = NULL WHERE portrait_id = $1', [id]);
    await db.query('UPDATE users SET photo_id = NULL WHERE photo_id = $1', [id]);
    if (dir) rmSync(fileOf(p), { force: true });
  }

  // The players of a chat (both of you when it's played together), with their photos.
  async function playersFor(req: FastifyRequest, chat: any): Promise<{ id: string; name: string; photo_id: string | null }[]> {
    if (chat.mode === 'story') return [];
    const users = await db.query<any>('SELECT id, name, photo_id FROM users ORDER BY created_at');
    return users.filter((u: any) => (chat.together ? true : u.id === (chat.created_by ?? req.user!.id)));
  }

  // CHANGED: the chosen characters, in the order the app sent them; ones this person can't
  // see, or adult ones while Adult mode is off, are quietly dropped.
  async function castById(req: FastifyRequest, ids: string[] | undefined, adult: boolean): Promise<any[]> {
    if (!ids?.length) return [];
    const rows = await db.query<any>('SELECT * FROM characters WHERE id = ANY($1)', [ids]);
    const byId = new Map(rows.map((c: any) => [c.id, c]));
    return ids
      .map((id) => byId.get(id))
      .filter((c: any) => c && canSee(c, req) && (!c.adult || (adult && isUnlocked(req))));
  }

  // A picture sent from the app (base64), checked: what kind it is and how big.
  const MAX_UPLOAD = 10 * 1024 * 1024;
  function readUpload(fileBase64: string): { data: Buffer; mime: string } {
    const data = Buffer.from(fileBase64, 'base64');
    const mime = sniffImage(data);
    if (!mime) throw new PictureError("That file isn't a PNG, JPEG, WebP or GIF picture.", 422);
    if (data.length > MAX_UPLOAD) throw new PictureError('That picture is too big (10 MB at most).', 413);
    return { data, mime };
  }

  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof PictureError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };

  // ---------- routes ----------

  // Picture models you can choose from, and what "automatic" would use right now.
  app.get('/image-models', { preHandler: auth }, async (req) => {
    const providers: Record<string, unknown> = {};
    for (const p of IMAGE_PROVIDERS) providers[p] = await listFor(p);
    const fmt = (c: { provider: string; model: string } | null) => (c ? `${c.provider}:${c.model}` : null);
    const refs = await refList();
    return {
      providers,
      auto: { normal: fmt(await autoChoice(false)), ...(isUnlocked(req) ? { adult: fmt(await autoChoice(true)) } : {}) },
      // Models that keep faces the same using the portraits (Venice only).
      refs: {
        ...refs,
        auto: { normal: autoPickRef(false, refs.models), ...(isUnlocked(req) ? { adult: autoPickRef(true, refs.models) } : {}) },
      },
    };
  });

  app.post('/chats/:id/picture-prompt', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ messageId: z.string().optional(), framing: framingSchema, look: lookSchema }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      return { prompt: await promptForChat(req, chat, body.data.messageId ?? null, 'picture', body.data.framing, undefined, body.data.look) };
    } catch (e) {
      return send(reply, e);
    }
  });

  // Make a picture for a message. Without a prompt, one is written first (used by auto-pictures).
  app.post('/chats/:id/pictures', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        messageId: z.string().optional(),
        prompt: z.string().max(6000).optional(),
        shape: shapeSchema,
        framing: framingSchema,
        // Your own pictures for this one: what each shows ("her dress", "the house").
        refs: z.array(z.object({ fileBase64: z.string().min(1), label: z.string().max(200).default('') })).max(4).optional(),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    const messageId = body.data.messageId ?? chat.active_leaf;
    if (messageId) {
      const m = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [messageId]))[0];
      if (!m || m.chat_id !== chat.id) return reply.code(404).send({ error: 'message not found' });
    }
    try {
      const uploads = (body.data.refs ?? []).map((r) => ({ ...readUpload(r.fileBase64), label: r.label }));
      const prompt = body.data.prompt?.trim() || (await promptForChat(req, chat, messageId, 'picture', body.data.framing));
      const { cast } = await deps.chatContext(chat);
      const players = await playersFor(req, chat);
      const pic = await make({ req, adult: chat.adult, prompt, shape: body.data.shape, chatId: chat.id, messageId, cast, players, uploads });
      return reply.code(201).send(pic);
    } catch (e) {
      return send(reply, e);
    }
  });

  // ---- the Create tab: pictures outside any chat, from a description only ----
  // CHANGED: characterIds — the characters to draw into the picture (their names go to the writer).
  app.post('/studio/picture-prompt', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        idea: z.string().trim().min(1).max(6000),
        adult: z.boolean().default(false),
        framing: framingSchema,
        look: lookSchema,
        characterIds: z.array(z.string()).max(6).optional(),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Say what the picture should show first.' });
    const { idea, adult, framing, look, characterIds } = body.data;
    if (adult && !isUnlocked(req)) return reply.code(403).send({ error: 'Turn on Adult mode first.' });
    try {
      const cast = await castById(req, characterIds, adult);
      return { prompt: await promptForIdea(adult, idea, 'picture', framing, undefined, look, cast) };
    } catch (e) {
      return send(reply, e);
    }
  });

  // CHANGED: characterIds + refs — chosen characters' portraits and your own reference pictures
  // are passed to make(), so faces stay the same in the Create tab too.
  app.post('/studio/pictures', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        prompt: z.string().trim().min(1).max(6000),
        adult: z.boolean().default(false),
        shape: shapeSchema,
        // Your own pictures for this one: what each shows ("her dress", "the house").
        refs: z.array(z.object({ fileBase64: z.string().min(1), label: z.string().max(200).default('') })).max(4).optional(),
        // Characters whose portraits to use, so their faces stay the same.
        characterIds: z.array(z.string()).max(6).optional(),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'A picture needs a description.' });
    const { prompt, adult, shape, characterIds } = body.data;
    if (adult && !isUnlocked(req)) return reply.code(403).send({ error: 'Turn on Adult mode first.' });
    try {
      const uploads = (body.data.refs ?? []).map((r) => ({ ...readUpload(r.fileBase64), label: r.label }));
      const cast = await castById(req, characterIds, adult);
      return reply.code(201).send(await make({ req, adult, prompt, shape, studio: true, cast, uploads, allCast: cast.length > 0 }));
    } catch (e) {
      return send(reply, e);
    }
  });

  app.get('/studio/pictures', { preHandler: auth }, (req) =>
    db.query(
      `SELECT id, message_id, prompt, model, edits, adult, created_at FROM pictures
       WHERE studio AND created_by = $1 AND ($2::boolean OR adult = false) ORDER BY created_at DESC, id`,
      [req.user!.id, isUnlocked(req)],
    ),
  );

  app.put('/chats/:id/auto-picture', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    const rows = await db.query('UPDATE chats SET auto_picture = $2 WHERE id = $1 RETURNING *', [chat.id, body.data.on]);
    return rows[0];
  });

  async function visiblePicture(req: FastifyRequest, id: string) {
    const p = (await db.query<any>('SELECT * FROM pictures WHERE id = $1', [id]))[0];
    if (!p || (p.adult && !isUnlocked(req))) return null;
    // A chat's pictures belong to whoever can see the chat.
    if (p.chat_id) return (await deps.chatIsHidden(req, p.chat_id)) ? null : p;
    // A character's pictures belong to whoever can see the character (theirs, or shared).
    // Or who shares a chat with them in it (a together chat shows the other person's characters).
    if (p.character_id) {
      const c = (await db.query<any>('SELECT created_by, shared, adult FROM characters WHERE id = $1', [p.character_id]))[0];
      if (canSee(c, req)) return p;
      const inChat = await db.query(
        `SELECT 1 FROM chats ch WHERE (ch.created_by = $2 OR ch.together) AND (
           ch.character_id = $1
           OR EXISTS (SELECT 1 FROM chat_characters cc WHERE cc.chat_id = ch.id AND cc.character_id = $1)
           OR EXISTS (SELECT 1 FROM scenario_characters sc WHERE sc.scenario_id = ch.scenario_id AND sc.character_id = $1))
         LIMIT 1`,
        [p.character_id, req.user!.id],
      );
      return inChat.length && (!c?.adult || isUnlocked(req)) ? p : null;
    }
    // Anything else (a picture of you) is yours alone.
    return p.created_by === req.user?.id ? p : null;
  }

  // A picture this person may remove: in a chat they can see, or of a character they made.
  async function removablePicture(req: FastifyRequest, id: string) {
    const p = await visiblePicture(req, id);
    if (!p || p.chat_id) return p;
    if (p.character_id) {
      const c = (await db.query<any>('SELECT created_by FROM characters WHERE id = $1', [p.character_id]))[0];
      return c?.created_by === req.user?.id ? p : null;
    }
    return p;
  }

  // The picture itself. The app fetches it with your login, so links can't be shared.
  app.get('/pictures/:id/file', { preHandler: auth }, async (req, reply) => {
    const p = await visiblePicture(req, (req.params as any).id);
    if (!p || !dir || !existsSync(fileOf(p))) return reply.code(404).send({ error: 'not found' });
    return reply
      .header('Content-Type', p.mime)
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(readFileSync(fileOf(p)));
  });

  // Sliders and crop for a chat's picture, or one from the Create tab. null puts it back to how it was made.
  app.put('/pictures/:id/edits', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ edits: editsSchema.nullable() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const p = await removablePicture(req, (req.params as any).id);
    if (!p || !(p.chat_id || p.studio)) return reply.code(404).send({ error: 'not found' });
    await db.query('UPDATE pictures SET edits = $2 WHERE id = $1', [p.id, body.data.edits ? JSON.stringify(body.data.edits) : null]);
    return { edits: body.data.edits };
  });

  app.delete('/pictures/:id', { preHandler: auth }, async (req, reply) => {
    const p = await removablePicture(req, (req.params as any).id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    await removePicture(p.id);
    return reply.code(204).send();
  });

  // ---- portraits ----
  // A character this person can see; with change, one they made (only they change its pictures).
  async function characterFor(req: FastifyRequest, reply: FastifyReply, change = true) {
    const c = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [(req.params as any).id]))[0];
    if (!canSee(c, req)) {
      reply.code(404).send({ error: 'not found' });
      return null;
    }
    if (change && c.created_by !== req.user?.id) {
      reply.code(403).send({ error: 'This character was shared with you, so only the person who made it can change its pictures.' });
      return null;
    }
    return c;
  }

  async function setPortrait(c: any, pictureId: string) {
    const old = c.portrait_id;
    await db.query('UPDATE characters SET portrait_id = $2, updated_at = now() WHERE id = $1', [c.id, pictureId]);
    if (old) await removePicture(old);
    return { portrait_id: pictureId };
  }

  app.post('/characters/:id/portrait-prompt', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply);
    if (!c) return reply;
    try {
      return { prompt: await promptForPortrait(c) };
    } catch (e) {
      return send(reply, e);
    }
  });

  app.post('/characters/:id/portrait', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ prompt: z.string().max(6000).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    try {
      const prompt = body.data.prompt?.trim() || (await promptForPortrait(c));
      const pic = await make({ req, adult: c.adult, prompt, shape: 'portrait', characterId: c.id });
      return reply.code(201).send(await setPortrait(c, pic.id));
    } catch (e) {
      return send(reply, e);
    }
  });

  app.post('/characters/:id/portrait/upload', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    if (!dir) return reply.code(503).send({ error: 'Pictures need a media folder on the server.' });
    try {
      const { data, mime } = readUpload(body.data.fileBase64);
      const pic = await save(req, { adult: c.adult, prompt: '', mime, data, model: null, characterId: c.id });
      return reply.code(201).send(await setPortrait(c, pic.id));
    } catch (e) {
      return send(reply, e);
    }
  });

  app.delete('/characters/:id/portrait', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply);
    if (!c) return reply;
    if (c.portrait_id) await removePicture(c.portrait_id);
    return reply.code(204).send();
  });

  // ---- a character's extra reference pictures (outfits, other angles) ----
  const MAX_CHARACTER_REFS = 8;
  app.get('/characters/:id/refs', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply, false);
    if (!c) return reply;
    return (await extraRefsOf(c.id)).map((r) => ({ id: r.id, label: r.ref_label }));
  });

  app.post('/characters/:id/refs', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1), label: z.string().max(200).default('') }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    if (!dir) return reply.code(503).send({ error: 'Pictures need a media folder on the server.' });
    if ((await extraRefsOf(c.id)).length >= MAX_CHARACTER_REFS) {
      return reply.code(409).send({ error: `A character can have ${MAX_CHARACTER_REFS} extra pictures. Remove one first.` });
    }
    try {
      const { data, mime } = readUpload(body.data.fileBase64);
      const pic = await save(req, { adult: c.adult, prompt: '', mime, data, model: null, characterId: c.id, refLabel: body.data.label.trim() });
      return reply.code(201).send({ id: pic.id, label: body.data.label.trim() });
    } catch (e) {
      return send(reply, e);
    }
  });

  app.put('/characters/:id/refs/:pictureId', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ label: z.string().max(200) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    const rows = await db.query<any>(
      'UPDATE pictures SET ref_label = $3 WHERE id = $2 AND character_id = $1 AND ref_label IS NOT NULL RETURNING id, ref_label',
      [c.id, (req.params as any).pictureId, body.data.label.trim()],
    );
    if (!rows.length) return reply.code(404).send({ error: 'not found' });
    return { id: rows[0].id, label: rows[0].ref_label };
  });

  app.delete('/characters/:id/refs/:pictureId', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply);
    if (!c) return reply;
    const ref = (await extraRefsOf(c.id)).find((r) => r.id === (req.params as any).pictureId);
    if (!ref) return reply.code(404).send({ error: 'not found' });
    await removePicture(ref.id);
    return reply.code(204).send();
  });

  // ---- a picture of you: a photo you upload, or one made from your description ----
  async function setPhoto(userId: string, pictureId: string) {
    const old = (await db.query<any>('SELECT photo_id FROM users WHERE id = $1', [userId]))[0]?.photo_id;
    await db.query('UPDATE users SET photo_id = $2 WHERE id = $1', [userId, pictureId]);
    if (old && old !== pictureId) await removePicture(old);
    return { photo_id: pictureId, photo_made: false };
  }

  app.post('/me/photo/upload', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!dir) return reply.code(503).send({ error: 'Pictures need a media folder on the server.' });
    try {
      const { data, mime } = readUpload(body.data.fileBase64);
      const pic = await save(req, { adult: false, prompt: '', mime, data, model: null });
      return reply.code(201).send(await setPhoto(req.user!.id, pic.id));
    } catch (e) {
      return send(reply, e);
    }
  });

  // Made from "How you look", so it can also be used in adult pictures.
  app.post('/me/photo', { preHandler: auth }, async (req, reply) => {
    const me = (await db.query<any>('SELECT name, appearance FROM users WHERE id = $1', [req.user!.id]))[0];
    if (!me?.appearance?.trim()) return reply.code(409).send({ error: 'Describe how you look first (just above).' });
    try {
      const prompt = await writePrompt(
        false,
        'You write a portrait of one person, to be the reference for how they look: alone, facing the viewer, face clearly visible and evenly lit, head to waist, plain background.',
        `## Person\n### ${me.name}\nAppearance: ${clip(me.appearance, 1500)}`,
        'picture',
        'portrait',
      );
      const pic = await make({ req, adult: false, prompt, shape: 'portrait' });
      return reply.code(201).send({ ...(await setPhoto(req.user!.id, pic.id)), photo_made: true });
    } catch (e) {
      return send(reply, e);
    }
  });

  app.delete('/me/photo', { preHandler: auth }, async (req, reply) => {
    const id = (await db.query<any>('SELECT photo_id FROM users WHERE id = $1', [req.user!.id]))[0]?.photo_id;
    if (id) await removePicture(id);
    return reply.code(204).send();
  });

  return {
    // When a chat is deleted.
    async removeChatMedia(chatId: string) {
      for (const p of await db.query<any>('SELECT id FROM pictures WHERE chat_id = $1', [chatId])) await removePicture(p.id);
    },
    // For videos (videos.ts): the same writer, and the saved picture files.
    // target: the video model that will make it, so the writer is told.
    writeVideoPrompt: (req: FastifyRequest, chat: any, messageId: string | null, framing: Framing = 'auto', target?: string) =>
      promptForChat(req, chat, messageId, 'video', framing, target),
    writeVideoIdea: (adult: boolean, idea: string, framing: Framing = 'auto', target?: string, cast: any[] = []) =>
      promptForIdea(adult, idea, 'video', framing, target, {}, cast),
    async writeMotionPrompt(req: FastifyRequest, chat: any, picture: { prompt: string; message_id: string | null }, target?: string) {
      // On the Create tab there's no chat, so no cast either.
      const ctx = chat.id ? await deps.chatContext(chat) : { cast: [] as any[] };
      const recent = picture.message_id ? (await pathTo(db, picture.message_id)).slice(-2) : [];
      const material = [
        picture.prompt ? `## The picture shows\n${clip(picture.prompt, 1500)}` : '## The picture\nNo description saved.',
        recent.length ? `## What is happening in the story\n${recent.map((m) => clip(m.content, 800)).join('\n\n')}` : '',
        ctx.cast.length ? `## Who may be in it\n${ctx.cast.map((c: any) => `${c.name}: ${appearanceOf(c)}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      return writePrompt(chat.adult, 'You bring a picture from an interactive story to life.', material, 'motion', 'auto', undefined, target);
    },
    async pictureFile(req: FastifyRequest, id: string): Promise<{ row: any; data: Buffer } | null> {
      const p = await visiblePicture(req, id);
      if (!p || !dir || !existsSync(fileOf(p))) return null;
      return { row: p, data: readFileSync(fileOf(p)) };
    },
    // When someone copies a character: its portrait and extra pictures, as new files of the copy.
    async copyCharacterPictures(req: FastifyRequest, fromId: string, toId: string) {
      if (!dir) return;
      const from = (await db.query<any>('SELECT portrait_id FROM characters WHERE id = $1', [fromId]))[0];
      const pics = await db.query<any>('SELECT * FROM pictures WHERE character_id = $1 ORDER BY created_at', [fromId]);
      for (const p of pics) {
        if (p.id !== from?.portrait_id && p.ref_label === null) continue;
        if (!existsSync(fileOf(p))) continue;
        const copy = await save(req, {
          adult: p.adult,
          prompt: p.prompt,
          mime: p.mime,
          data: readFileSync(fileOf(p)),
          model: p.model,
          characterId: toId,
          refLabel: p.id === from?.portrait_id ? null : p.ref_label,
        });
        if (p.id === from?.portrait_id) await db.query('UPDATE characters SET portrait_id = $2 WHERE id = $1', [toId, copy.id]);
      }
    },
    // Reference pictures for a video of this description (the portraits of the people it
    // names, like pictures), and the description with the reference block in front.
    // Null when there are none, or "Keep faces the same" is off.
    // The Create tab has no chat: it passes the chosen characters and its own uploads in.
    async videoRefs(
      req: FastifyRequest,
      chat: any,
      prompt: string,
      max: number,
      selection?: { cast?: any[]; uploads?: { data: Buffer; mime: string; label: string }[]; allCast?: boolean },
    ) {
      const uploads = selection?.uploads ?? [];
      // Your own pictures were added for this one, so they're used even with the switch off.
      if ((await settings.option('picture_refs')) === 'off' && !uploads.length) return null;
      const cast = selection?.cast ?? (chat.id ? (await deps.chatContext(chat)).cast : []);
      const players = chat.id ? await playersFor(req, chat) : [];
      const sources = await refSources({ prompt, cast, players, uploads, allCast: selection?.allCast });
      if (!sources.length) return null;
      // Videos are sent in one request that Venice caps at 25 MB.
      const refs = await loadRefs(sources, max, 18 * 1024 * 1024);
      if (!refs.length) return null;
      return {
        images: refs.map((r) => r.image),
        prompt: refPrompt(refs, prompt, 'video'),
        people: [...new Set(refs.map((r) => r.person).filter((n): n is string => !!n))],
      };
    },
    // For comics (comics.ts): the story so far, an answer from the text models, a panel's
    // description, drawing a panel (with the portraits of the people in it), and removing one.
    comicKit: {
      storyMaterial,
      ask,
      panelPrompt: (adult: boolean, material: string, style: string) =>
        writePrompt(adult, 'You turn one panel of a comic into a picture. Draw only the scene: the words are lettered on top later.', material, 'picture', 'auto', style),
      async draw(req: FastifyRequest, chat: any, prompt: string, shape: ImageShape, comicId: string) {
        const { cast } = await deps.chatContext(chat);
        const players = await playersFor(req, chat);
        return make({ req, adult: chat.adult, prompt, shape, chatId: chat.id, cast, players, comicId });
      },
      removePicture,
    },
    // Chat pictures for GET /chats/:id.
    picturesOf: (chatId: string) =>
      db.query('SELECT id, message_id, prompt, model, edits, created_at FROM pictures WHERE chat_id = $1 AND comic_id IS NULL ORDER BY created_at', [chatId]),
  };
}
