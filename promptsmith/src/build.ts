import { templates } from "./templates.js";
import { negativesFor } from "./negatives.js";
import { PRESETS } from "./presets.js";
import type { Scene, BuildOpts, BuiltPrompt } from "./types.js";

export function build(scene: Scene, opts: BuildOpts): BuiltPrompt {
  const tpl = templates[opts.framing];
  if (!tpl) {
    throw new Error(
      `Unknown framing "${opts.framing}". Valid: ${Object.keys(templates).join(", ")}`
    );
  }
  const prompt = tpl(scene).replace(/\s+/g, " ").trim();
  const params = { ...PRESETS[opts.model] };
  if (opts.seed !== undefined) params.seed = opts.seed;
  return { prompt, negative: negativesFor(), params };
}
