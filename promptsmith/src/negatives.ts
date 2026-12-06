const BASE = [
  "extra limbs", "extra hands", "fused fingers", "six fingers",
  "floating bodies", "missing legs", "merged torsos",
  "duplicate heads", "cropped hips", "cropped ass",
  "smooth featureless crotch", "cartoon proportions",
  "plastic skin", "oversaturated", "blurry", "watermark", "text",
];

export const negativesFor = (extra: string[] = []) =>
  [...BASE, ...extra].join(", ");
