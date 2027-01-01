import { useSyncExternalStore } from 'react';
import { api, ApiError, errorText } from './api';
import type { Picture, PictureRef, PictureShape } from './types';

// The Create tab's memory while you move around the app.

// What you've typed but not made yet, so closing the panel by accident doesn't lose it.
// An 18+ idea only comes back while Adult mode is on.
let draft = { text: '', adult: false };
export const ideaDraft = {
  get: (adultOk: boolean) => (draft.adult && !adultOk ? { text: '', adult: false } : draft),
  set: (text: string, adult: boolean) => {
    draft = { text, adult };
  },
};

// Pictures being made. They carry on (and still show as "Making…") if you go to another tab.
type Making = { key: number; shape: PictureShape };
let making: Making[] = [];
let next = 1;
const listeners = new Set<() => void>();
const change = (list: Making[]) => {
  making = list;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useMaking = () => useSyncExternalStore(subscribe, () => making);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Makes a picture. If the phone drops the connection (or gives up waiting) while the server is
// still drawing, this looks for the finished picture for a few minutes before calling it failed.
export async function paintStudio(body: {
  prompt: string;
  adult: boolean;
  shape: PictureShape;
  characterIds?: string[];
  refs?: PictureRef[];
}): Promise<Picture> {
  const key = next++;
  const began = Date.now();
  change([{ key, shape: body.shape }, ...making]);
  try {
    const before = new Set((await api.studioPictures().catch(() => [] as Picture[])).map((p) => p.id));
    try {
      return await api.makeStudioPicture(body);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 0) throw e;
      while (Date.now() - began < 240_000) {
        await wait(8000);
        const found = (await api.studioPictures().catch(() => [] as Picture[])).find((p) => !before.has(p.id) && p.prompt === body.prompt);
        if (found) return found;
      }
      throw new Error(`The picture didn't come back. ${errorText(e)}`);
    }
  } finally {
    change(making.filter((m) => m.key !== key));
  }
}
