import type { PictureLook } from './types';

// Light, mood and style for a new picture. Tap again to leave it to the story.
const LIGHT = [
  ['golden', 'Golden', 'linear-gradient(160deg, #ffd68a, #e0662f 60%, #4a1d2b)'],
  ['moonlit', 'Moonlit', 'linear-gradient(160deg, #cfe3ff, #3b66b8 55%, #0a1430)'],
  ['lamplit', 'Lamplit', 'radial-gradient(circle at 50% 60%, #ffcf7d, #8a3b12 45%, #120804)'],
  ['neon', 'Neon', 'linear-gradient(135deg, #ff3fb4, #4b2bd6 55%, #10d6d0)'],
] as const;
const CHIPS = {
  mood: ['tense', 'tender', 'dreamy', 'playful', 'lonely'],
  style: ['cinematic', 'oil', 'anime', 'comic', 'pencil'],
} as const;
const NAMES: Record<string, string> = { oil: 'Oil paint' };
const name = (id: string) => NAMES[id] ?? id[0].toUpperCase() + id.slice(1);

export function LookPicker({ value, onChange }: { value: PictureLook; onChange: (v: PictureLook) => void }) {
  const pick = (key: keyof PictureLook, id: string) => onChange({ ...value, [key]: value[key] === id ? undefined : id });
  return (
    <>
      <div className="field">
        <span>Light</span>
        <div className="light-tiles">
          {LIGHT.map(([id, label, background]) => (
            <button key={id} type="button" className={value.light === id ? 'on' : ''} aria-pressed={value.light === id} onClick={() => pick('light', id)}>
              <i style={{ background }} />
              {label}
            </button>
          ))}
        </div>
      </div>
      {(['mood', 'style'] as const).map((key) => (
        <div className="field" key={key}>
          <span>{name(key)}</span>
          <div className="segments in-sheet wrap">
            {CHIPS[key].map((id) => (
              <button key={id} type="button" className={value[key] === id ? 'current' : ''} aria-pressed={value[key] === id} onClick={() => pick(key, id)}>
                {name(id)}
              </button>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
