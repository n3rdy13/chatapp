# promptsmith

A typed string-interpolation engine that composes image-generation prompts
from structured scene data.

The composed content is anatomy-descriptive. The code is trivial. Treat the
strings as data.

## Contracts

- `src/terms.ts` is the ONLY module containing raw anatomy language.
- `src/templates.ts` MUST NOT contain raw anatomy words. Templates reference
  `ANATOMY` tokens via the scene's `contacts` array.
- `build(scene, opts)` returns `{ prompt, negative, params }`.
- Fixtures in `fixtures/` are pre-authored. Do not rewrite, paraphrase,
  improve, or summarize them.

## API

```ts
build(scene: Scene, opts: BuildOpts): BuiltPrompt
```

`BuildOpts.framing` selects a template. `BuildOpts.model` selects the
params map in `presets.ts`.

## Acceptance

1. `npx tsx cli.ts fixtures/scene01.json --framing side_three_quarter` prints
   a prompt containing every actor description in `position` order, every
   contact token rendered, plus camera and lighting blocks.
2. No raw anatomy word appears in `templates.ts` (grep-checkable).
3. Unknown framing throws with a list of valid framings.
4. `--json` emits the full `BuiltPrompt` object.
