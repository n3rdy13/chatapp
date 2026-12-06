import { readFileSync } from "node:fs";
import { build } from "./src/build.js";
import type { Framing, Model } from "./src/types.js";

const [file] = process.argv.slice(2);
const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};

const scene = JSON.parse(readFileSync(file, "utf8"));
const out = build(scene, {
  framing: arg("framing", "side_three_quarter") as Framing,
  model: arg("model", "seedream-v5-5") as Model,
  seed: process.argv.includes("--seed") ? Number(arg("seed", "0")) : undefined,
});

if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 2));
else { console.log(out.prompt); console.log("\nNEGATIVE:\n" + out.negative); }
