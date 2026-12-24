# Demo video

Films the webmux dashboard and turns it into the video at the top of the main README. The frontend is the real one, but the server, projects and agents are made up: nothing touches your worktrees or tmux.

Needs `ffmpeg`. Run once, after `bun install` at the repo root:

```bash
cd video
bun install
bunx playwright-core install chromium-headless-shell   # or set CHROME to a headless Chrome
```

Then, after the interface changes:

```bash
bun run app              # build the frontend
bun run record           # film every scene, or name some: bun run record diff chat
PORT=4100 bun run preview   # watch it in a browser, new scenes show up on their own
bun run render           # write out/webmux-demo.mp4 (about 3 minutes)
```

- `record/story.ts`: what the agents say and do
- `record/record.ts`: what happens in each scene
- `src/clips.ts`: the order of the scenes and their captions

GitHub only plays videos uploaded through its website: drop the MP4 in a pull request comment and put the link it gives you in the README.
