import { useMemo } from 'react';
import { useOnlineVoices, useVoices } from './speech';
import type { OnlineVoice } from './types';

// One list of every voice you can use: this device's own, then each online service's.
export function VoicePicker({
  value,
  onChange,
  emptyLabel,
  label,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  emptyLabel: string;
  label?: string;
}) {
  const device = useVoices();
  const online = useOnlineVoices();

  const groups = useMemo(() => {
    const out = new Map<string, OnlineVoice[]>();
    for (const service of Object.values(online ?? {})) {
      for (const v of service.voices) {
        if (!out.has(v.group)) out.set(v.group, []);
        out.get(v.group)!.push(v);
      }
    }
    return [...out.entries()];
  }, [online]);

  const known = !value || device.some((v) => v.id === value) || groups.some(([, vs]) => vs.some((v) => v.id === value));
  const noneOnline = online !== null && !Object.values(online).some((s) => s.configured);
  const errors = Object.entries(online ?? {}).filter(([, s]) => s.error);

  return (
    <>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} aria-label={label ?? 'Voice'}>
        <option value="">{emptyLabel}</option>
        {!known && <option value={value!}>Saved voice (not available on this device)</option>}
        {device.length > 0 && (
          <optgroup label="This device (free)">
            {device.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </optgroup>
        )}
        {groups.map(([group, voices]) => (
          <optgroup key={group} label={group}>
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
                {v.detail ? ` · ${v.detail}` : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {noneOnline && <p className="hint">Add an ElevenLabs or Venice key in Settings › Voices for many more voices.</p>}
      {errors.map(([name, s]) => (
        <p key={name} className="form-error">
          {s.error}
        </p>
      ))}
    </>
  );
}
