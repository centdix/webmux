import type { CSSProperties, ReactNode } from "react";
import { AbsoluteFill, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from "remotion";
import { WIDTH, resolveMark, timeline, type ClipMeta, type Clips, type SceneSpec } from "./clips";

const INK = "#e6edf3";
const ACCENT = "#58a6ff";
const EDGE = "#30363d";
const SANS = "'Inter Variable', sans-serif";

const WINDOW = { width: 1740, top: 86 };
const FADE = 8;
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

/** The video starts and ends on a full frame: `opens` skips the fade in, `closes` the fade out. */
function Fade({
  frames,
  opens,
  closes,
  children,
}: {
  frames: number;
  opens: boolean;
  closes: boolean;
  children: ReactNode;
}) {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, FADE, frames - FADE, frames], [opens ? 1 : 0, 1, 1, closes ? 1 : 0], clamp);
  return <AbsoluteFill style={{ opacity }}>{children}</AbsoluteFill>;
}

function Captions({ scene, meta }: { scene: SceneSpec; meta: ClipMeta }) {
  const frame = useCurrentFrame();
  const starts = scene.captions.map((caption) => resolveMark(meta, caption.from));
  const current = starts.findLastIndex((start) => start <= frame);
  const caption = scene.captions[current];
  if (!caption) return null;
  const opacity = interpolate(frame - starts[current], [0, 10], [0, 1], clamp);
  return (
    <div
      style={{
        position: "absolute",
        top: 18,
        width: WIDTH,
        textAlign: "center",
        fontFamily: SANS,
        fontSize: 38,
        fontWeight: 560,
        letterSpacing: -0.6,
        color: INK,
        opacity: current === 0 ? 1 : opacity,
      }}
    >
      {caption.text}
    </div>
  );
}

function Pointer({ meta, scale, touch }: { meta: ClipMeta; scale: number; touch: boolean }) {
  const frame = useCurrentFrame();
  const point = meta.cursor[Math.min(frame, meta.cursor.length - 1)];
  const recentPress = meta.cursor.slice(Math.max(0, frame - 9), frame + 1).findIndex((p) => p.down);
  const ripple = recentPress === -1 ? 0 : 1 - recentPress / 10;
  const position: CSSProperties = { position: "absolute", left: point.x * scale, top: point.y * scale };
  return (
    <>
      {ripple > 0 && (
        <div
          style={{
            ...position,
            width: 44,
            height: 44,
            margin: "-22px 0 0 -22px",
            borderRadius: 22,
            background: ACCENT,
            opacity: 0.35 * ripple,
          }}
        />
      )}
      {touch ? (
        <div
          style={{
            ...position,
            width: 40,
            height: 40,
            margin: "-20px 0 0 -20px",
            borderRadius: 20,
            background: "rgba(230,237,243,0.28)",
            border: "2px solid rgba(230,237,243,0.6)",
          }}
        />
      ) : (
        <svg
          style={{ ...position, filter: "drop-shadow(0 2px 3px rgba(0,0,0,.5))" }}
          width={30}
          height={34}
          viewBox="0 0 15 17"
        >
          <path
            d="M1 1v12.2l3.3-3 2.1 5 2.2-.9-2.1-4.9H11z"
            fill="#fff"
            stroke="#111"
            strokeWidth={1}
            strokeLinejoin="round"
          />
        </svg>
      )}
    </>
  );
}

function Dashboard({ scene, meta }: { scene: SceneSpec; meta: ClipMeta }) {
  const scale = WINDOW.width / meta.width;
  const height = meta.height * scale;
  return (
    <div
      style={{
        position: "absolute",
        left: (WIDTH - WINDOW.width) / 2,
        top: WINDOW.top,
        width: WINDOW.width,
        height,
        borderRadius: 12,
        overflow: "hidden",
        outline: `1px solid ${EDGE}`,
      }}
    >
      <OffthreadVideo src={staticFile(`clips/${scene.clip}.mp4`)} muted style={{ width: "100%", height: "100%" }} />
      <Pointer meta={meta} scale={scale} touch={false} />
    </div>
  );
}

function Phone({ scene, meta }: { scene: SceneSpec; meta: ClipMeta }) {
  const height = 910;
  const scale = height / meta.height;
  const width = meta.width * scale;
  return (
    <div
      style={{
        position: "absolute",
        left: (WIDTH - width) / 2 - 14,
        top: 98,
        padding: 14,
        borderRadius: 56,
        background: "#05070a",
        border: `2px solid ${EDGE}`,
      }}
    >
      <div style={{ position: "relative", width, height, borderRadius: 42, overflow: "hidden" }}>
        <OffthreadVideo src={staticFile(`clips/${scene.clip}.mp4`)} muted style={{ width, height }} />
        <Pointer meta={meta} scale={scale} touch />
      </div>
    </div>
  );
}

export function Demo({ clips }: { clips: Clips }) {
  const { parts, total } = timeline(clips);
  return (
    <AbsoluteFill style={{ background: "#161b22" }}>
      {parts.map(({ scene, meta, from, frames }) => (
        <Sequence key={scene.clip} from={from} durationInFrames={frames} name={scene.clip}>
          <Fade frames={frames} opens={from === 0} closes={from + frames === total}>
            <Captions scene={scene} meta={meta} />
            {scene.clip === "phone" ? <Phone scene={scene} meta={meta} /> : <Dashboard scene={scene} meta={meta} />}
          </Fade>
        </Sequence>
      ))}
    </AbsoluteFill>
  );
}
