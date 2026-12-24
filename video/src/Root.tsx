import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { Composition, staticFile } from "remotion";
import { CLIP_NAMES, FPS, HEIGHT, WIDTH, timeline, type Clips } from "./clips";
import { Demo } from "./Demo";

const NONE = Object.fromEntries(CLIP_NAMES.map((name) => [name, null])) as Clips;

async function loadClips(): Promise<Clips> {
  const entries = await Promise.all(
    CLIP_NAMES.map(async (name) => {
      const response = await fetch(staticFile(`clips/${name}.json`));
      return [name, response.ok ? await response.json() : null];
    }),
  );
  return Object.fromEntries(entries) as Clips;
}

export function Root() {
  return (
    <Composition
      id="demo"
      component={Demo}
      width={WIDTH}
      height={HEIGHT}
      fps={FPS}
      durationInFrames={300}
      defaultProps={{ clips: NONE }}
      calculateMetadata={async () => {
        const clips = await loadClips();
        return { props: { clips }, durationInFrames: timeline(clips).total };
      }}
    />
  );
}
