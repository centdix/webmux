import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { Player, type PlayerRef } from "@remotion/player";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CLIP_NAMES, FPS, HEIGHT, WIDTH, timeline, type Clips } from "../src/clips";
import { Demo } from "../src/Demo";

/** Past the fade in of a part. */
const SHOWN = 12;

function Preview() {
  const [state, setState] = useState<{ startedAt: number; version: string; rendered: boolean; clips: Clips } | null>(
    null,
  );
  const player = useRef<PlayerRef>(null);

  useEffect(() => {
    const load = async (): Promise<void> => {
      const next = await fetch("/clips.json").then((response) => response.json());
      setState((current) => {
        // The server restarts when the video's code changes.
        if (current && current.startedAt !== next.startedAt) window.location.reload();
        return current?.version === next.version ? current : next;
      });
    };
    void load();
    const timer = setInterval(() => void load().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, []);

  if (!state) return <p>Loading…</p>;
  const { parts, total } = timeline(state.clips);
  const missing = CLIP_NAMES.filter((name) => !state.clips[name]);
  return (
    <>
      <Player
        key={state.version}
        ref={player}
        component={Demo}
        inputProps={{ clips: state.clips }}
        durationInFrames={total}
        fps={FPS}
        compositionWidth={WIDTH}
        compositionHeight={HEIGHT}
        style={{ width: "100%" }}
        controls
        initialFrame={SHOWN}
        acknowledgeRemotionLicense
      />
      <ul>
        {parts.map(({ scene, from }) => (
          <li key={scene.clip}>
            <button type="button" onClick={() => player.current?.seekTo(from + SHOWN)}>
              {scene.clip}
            </button>
          </li>
        ))}
        {missing.map((name) => (
          <li key={name}>
            <button type="button" disabled>
              {name}: filming…
            </button>
          </li>
        ))}
      </ul>
      <p>{Math.round(total / FPS)} seconds so far. New scenes show up here on their own.</p>
      <p>
        {state.rendered ? <a href="/webmux-demo.mp4">Download the MP4</a> : "The MP4 to download is not ready yet."}
      </p>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
