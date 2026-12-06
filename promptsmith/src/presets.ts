import type { Model } from "./types.js";

export const PRESETS: Record<Model, Record<string, string | number>> = {
  "seedream-v5-5":         { aspect_ratio: "4:3", resolution: "2K" },
  "wan-3-0-text-to-video": { aspect_ratio: "16:9", resolution: "1080p", duration: "10s" },
  chroma:                  { width: 1792, height: 1344, steps: 34, cfg: 6.5 },
  "grok-imagine":          { aspect_ratio: "4:3", resolution: "2K" },
};
