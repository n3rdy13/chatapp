export type Framing =
  | "side_three_quarter"
  | "rear_three_quarter"
  | "pov_down"
  | "wide_room";

export type Model =
  | "seedream-v5-5"
  | "wan-3-0-text-to-video"
  | "chroma"
  | "grok-imagine";

export type Position =
  | "foreground_left"
  | "center"
  | "behind_center"
  | "right_background";

export type ActorRole = "viewer" | "lead" | "second";

export type AnatomyToken = keyof typeof import("./terms.js").ANATOMY;

export interface Actor {
  role: ActorRole;
  description: string;
  position: Position;
}

export interface Contact {
  token: AnatomyToken;
  target: ActorRole;
  frame: "bottom_center" | "behind_lead" | "left_edge" | "mouth";
}

export interface CameraSpec {
  lens: string;
  height: string;
  tilt: string;
  note?: string;
}

export interface Scene {
  setting: string;
  surface: string;
  lighting: string;
  camera: CameraSpec;
  actors: Actor[];
  contacts: Contact[];
  wardrobe?: string;
}

export interface BuildOpts {
  framing: Framing;
  model: Model;
  seed?: number;
}

export interface BuiltPrompt {
  prompt: string;
  negative: string;
  params: Record<string, string | number>;
}
