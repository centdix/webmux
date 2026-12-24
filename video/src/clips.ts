export interface CursorPoint {
  x: number;
  y: number;
  down: boolean;
}
export interface ClipMeta {
  frames: number;
  width: number;
  height: number;
  cursor: CursorPoint[];
  marks: Record<string, number>;
}

export const FPS = 30;
export const WIDTH = 1920;
export const HEIGHT = 1080;

export type ClipName = "create" | "artifact" | "pane" | "diff" | "chat" | "phone" | "notify";
export type Clips = Record<ClipName, ClipMeta | null>;
export const CLIP_NAMES: ClipName[] = ["create", "artifact", "diff", "pane", "chat", "phone", "notify"];

interface Caption {
  from: number | string;
  text: string;
}
export interface SceneSpec {
  clip: ClipName;
  captions: Caption[];
  /** Frames left out at the end. */
  cut?: number;
}

export const SCENES: SceneSpec[] = [
  {
    clip: "create",
    captions: [
      { from: 0, text: "Describe a task to start an agent" },
      { from: "terminal", text: "It works in its own git worktree, in a live terminal" },
    ],
  },
  {
    clip: "artifact",
    captions: [{ from: 0, text: "Comment on the plans and files agents share" }],
    cut: 22,
  },
  {
    clip: "diff",
    captions: [{ from: 0, text: "Review the diff and send comments back" }],
  },
  {
    clip: "pane",
    captions: [{ from: 0, text: "Dev servers and other long processes open in their own pane" }],
  },
  { clip: "chat", captions: [{ from: 0, text: "Prefer a chat? Switch any time, in the same session" }] },
  { clip: "phone", captions: [{ from: 0, text: "It works from your phone too" }] },
  {
    clip: "notify",
    captions: [
      { from: 0, text: "See what every agent is doing" },
      { from: "notified", text: "Get notified when one opens a pull request" },
      { from: "jumped", text: "Follow its CI checks" },
    ],
    cut: 12,
  },
];

export const resolveMark = (meta: ClipMeta, at: number | string): number =>
  typeof at === "number" ? at : (meta.marks[at] ?? 0);

export interface Part {
  scene: SceneSpec;
  meta: ClipMeta;
  from: number;
  frames: number;
}

/** Where each scene starts. Scenes not filmed yet are left out. */
export function timeline(clips: Clips): { parts: Part[]; total: number } {
  let total = 0;
  const parts = SCENES.flatMap((scene): Part[] => {
    const meta = clips[scene.clip];
    if (!meta) return [];
    const frames = meta.frames - (scene.cut ?? 0);
    const from = total;
    total += frames;
    return [{ scene, meta, from, frames }];
  });
  return { parts, total };
}
