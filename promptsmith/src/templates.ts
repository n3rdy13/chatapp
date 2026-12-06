import type { Scene, Framing } from "./types.js";
import { ANATOMY } from "./terms.js";

const actorAt = (scene: Scene, pos: string) =>
  scene.actors.find((a) => a.position === pos);

const contactsFor = (scene: Scene, target: string) =>
  scene.contacts
    .filter((c) => c.target === target)
    .map((c) => ANATOMY[c.token])
    .join(", ");

const common = (scene: Scene) =>
  [scene.setting, scene.surface, scene.lighting,
   `${scene.camera.lens}, ${scene.camera.height}, ${scene.camera.tilt}`,
   scene.camera.note].filter(Boolean).join(". ");

export const templates: Record<Framing, (s: Scene) => string> = {
  side_three_quarter: (s) => {
    const viewer = actorAt(s, "foreground_left")!;
    const lead = actorAt(s, "center")!;
    const second = actorAt(s, "right_background")!;
    return [
      `Three nude adults. Side-on three-quarter view, full bodies in frame.`,
      `FOREGROUND, entering from the LEFT EDGE: ${viewer.description}, ${ANATOMY.HIM_ERECT}.`,
      `CENTER: ${lead.description}, on hands and knees, ${ANATOMY.HER_ARCH}, ${contactsFor(s, "lead")}.`,
      `RIGHT BACKGROUND: ${second.description}, kneeling behind her, ${contactsFor(s, "second")}, ${ANATOMY.HIS_WATCH}.`,
      common(s),
      `Nothing cropped except the viewer's legs. Sharp focus, 35mm film look.`,
    ].join(" ");
  },

  rear_three_quarter: (s) => {
    const lead = actorAt(s, "center")!;
    const second = actorAt(s, "behind_center")!;
    return [
      `Nude adults, rear three-quarter view from behind and above the pair.`,
      `CENTER: ${lead.description}, on hands and knees facing away, ${ANATOMY.HER_ARCH}, ${contactsFor(s, "lead")}.`,
      `BEHIND HER: ${second.description}, ${contactsFor(s, "second")}.`,
      common(s),
    ].join(" ");
  },

  pov_down: (s) => {
    const viewer = actorAt(s, "foreground_left")!;
    const lead = actorAt(s, "center")!;
    const second = actorAt(s, "behind_center")!;
    return [
      `First-person POV, camera at the viewer's eye level, tilted down.`,
      `BOTTOM CENTER: ${viewer.description}, ${ANATOMY.HIM_ERECT}, entering frame from below.`,
      `CENTER: ${lead.description}, on hands and knees facing the lens, ${ANATOMY.HER_ARCH}, ${contactsFor(s, "lead")}, ${ANATOMY.HER_LOOK_UP}.`,
      `BEHIND HER, upper half of frame, fully visible: ${second.description}, ${contactsFor(s, "second")}, ${ANATOMY.HIS_WATCH}.`,
      common(s),
      `Her ass and his hips both in frame, neither cropped.`,
    ].join(" ");
  },

  wide_room: (s) => {
    const lead = actorAt(s, "center")!;
    const second = actorAt(s, "behind_center")!;
    return [
      `Wide environmental shot, full room visible, three figures small in frame.`,
      `CENTER: ${lead.description}, on hands and knees, ${ANATOMY.HER_ARCH}.`,
      `BEHIND HER: ${second.description}, ${contactsFor(s, "second")}.`,
      common(s),
      `Deep focus, 24mm, room readable around them.`,
    ].join(" ");
  },
};
