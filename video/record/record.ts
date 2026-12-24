import type { AppNotification } from "../../packages/api-contract/src";
import { pr } from "./server";
import type { DemoServer } from "./server";
import { Recorder } from "./recorder";
import * as story from "./story";
import { L, ROUNDING, TASK, TASK_ID, WORKING } from "./story";
import type { Line, Screen } from "./term";

const DESKTOP = { width: 1360, height: 765, scale: 2 };
const PHONE = { width: 390, height: 800, scale: 2, mobile: true };
/** The diff panel, resized to the width the artifact panel opens at. */
const STORAGE = { "wt-diff-panel-width": "480" };
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽"];

interface Scene {
  server: DemoServer;
  film: Recorder;
  /** The task's terminal. */
  term: Screen & { agent: NonNullable<Screen["agent"]> };
  say: (lines: Line[]) => void;
}

const notification = (over: Partial<AppNotification>): AppNotification => ({
  id: 1,
  project: "acme-shop",
  worktreeId: TASK_ID,
  branch: TASK,
  type: "artifact_added",
  message: "",
  timestamp: Date.parse("2026-01-15T10:00:00Z"),
  ...over,
});

async function scene(
  name: string,
  setup: (server: DemoServer, term: Scene["term"]) => void,
  options: { selected?: string; size?: typeof PHONE | typeof DESKTOP } = {},
): Promise<Scene> {
  const server = story.demo();
  const term = story.screen(L.start) as Scene["term"];
  server.screens.set(TASK_ID, term);
  setup(server, term);
  const hash = options.selected ? `#acme-shop/${options.selected}` : "#acme-shop";
  const film = await Recorder.open(name, `${server.url}${hash}`, { ...(options.size ?? DESKTOP), storage: STORAGE });
  let tick = 0;
  film.onFrame = () => {
    tick++;
    if (tick % 4 !== 0) return;
    for (const [id, screen] of server.screens) {
      if (!screen.agent?.spinner) continue;
      const text = screen.agent.spinner.replace(/^.*?(?=Working)/, "");
      screen.agent.spinner = `${SPINNER[(tick / 4) % SPINNER.length]} ${text}`;
      server.draw(id);
    }
  };
  const say = (lines: Line[]): void => {
    term.agent.body.push(...lines);
    server.draw(TASK_ID);
  };
  return { server, film, term, say };
}

async function finish({ server, film }: Scene): Promise<void> {
  if (server.unhandled.size > 0) console.warn("Unhandled routes:", [...server.unhandled]);
  await film.close();
  server.stop();
}

const scenes: Record<string, () => Promise<void>> = {
  /** Prompt → worktree → the agent explores and publishes a plan. */
  async create() {
    const s = await scene("create", (server) => {
      server.artifacts = [];
    });
    const { server, film, term, say } = s;
    const { page } = film;
    let ready = (): void => {};
    server.onCreate = ({ worktreeId }) => {
      const wt = story.taskWorktree({ id: worktreeId, creation: { phase: "creating_worktree" }, mux: false });
      server.pending = [
        { id: worktreeId, profile: "default", agentName: "claude", agentLabel: "Claude", phase: "naming_branch" },
      ];
      server.screens.set(worktreeId, term);
      film.in(1, () => film.sync());
      film.in(22, () => {
        server.pending = [];
        server.worktrees = [wt, ...server.worktrees];
        film.sync();
      });
      film.in(62, () => {
        server.worktrees[0] = { ...wt, creation: null, mux: true };
        film.sync();
        ready();
      });
      return new Promise((resolve) => (ready = resolve));
    };
    await film.placeCursor(520, 330);
    await film.settle(16);

    await film.film(14);
    await film.click(page.getByRole("button", { name: "New worktree in acme-shop" }), 20);
    film.mark("dialog");
    await film.film(16);
    await film.type(story.PROMPT, 1);
    await film.film(8);
    await film.click(page.getByRole("button", { name: "Create worktree" }), 16);
    film.mark("created");
    await film.film(28);
    await film.click(page.getByText("Creating worktree…").first(), 14);
    await film.film(20);

    film.mark("terminal");
    term.agent.spinner = WORKING;
    const id = server.worktrees[0].id;
    server.draw(id);
    const push = (lines: Line[]): void => {
      say(lines);
      server.draw(id);
    };
    for (const lines of L.explore) {
      await film.film(15);
      push(lines);
    }
    server.artifacts = [story.PLAN_ARTIFACT];
    server.notify(notification({ worktreeId: id, message: `New artifact on ${TASK}: Promo codes plan` }));
    await film.film(10);
    push(L.planReady);
    term.agent.spinner = null;
    server.worktrees[0] = { ...server.worktrees[0], status: "idle" };
    server.draw(id);
    film.sync();
    await film.film(34);
    await finish(s);
  },

  /** Open the plan, comment on a line, send it to the agent. */
  async artifact() {
    const s = await scene(
      "artifact",
      (server, term) => {
        server.worktrees.unshift(story.taskWorktree({ status: "idle" }));
        term.agent.body.push(...L.explore.flat(), ...L.planReady);
      },
      { selected: TASK },
    );
    const { server, film, term, say } = s;
    const { page } = film;
    server.onSend = () => {
      film.in(4, () => {
        term.agent.spinner = WORKING;
        server.worktrees[0] = { ...server.worktrees[0], status: "running" };
        film.sync();
        say(L.planReview(story.PLAN_COMMENT));
      });
      film.in(26, () => say(L.planFixed.slice(0, 2)));
      film.in(42, () => {
        say(L.planFixed.slice(2));
        server.artifactContent = story.PLAN.replace("Promo codes can be combined.", "One promo code per order.");
        server.artifacts = [{ ...story.PLAN_ARTIFACT, mtimeMs: 2 }];
      });
    };
    await film.placeCursor(900, 330);
    await film.settle(16);

    await film.film(8);
    await film.click(page.getByRole("button", { name: "Artifacts" }), 16);
    await film.film(8);
    await film.click(page.getByRole("button", { name: /Promo codes plan/ }), 12);
    await film.film(20);
    const line = page.getByTestId("artifact-markdown").getByText("Promo codes can be combined.");
    const box = await line.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    });
    const y = box.y + box.height / 2;
    await film.drag({ x: box.x + 1, y }, { x: box.x + box.width + 2, y }, 16);
    await film.film(6);
    await film.click(page.getByRole("button", { name: "Add comment" }), 10);
    await film.film(4);
    await film.type(story.PLAN_COMMENT, 1);
    await film.film(4);
    await film.click(page.getByRole("button", { name: "Add comment" }).last(), 12);
    await film.film(8);
    await film.click(page.getByRole("button", { name: /Send 1 comment/ }), 12);
    film.mark("sent");
    await film.film(112);
    await finish(s);
  },

  /** Review the branch's diff and send a comment. */
  async diff() {
    const s = await scene(
      "diff",
      (server, term) => {
        server.worktrees.unshift(story.taskWorktree({ status: "idle", unpushed: true }));
        term.agent.body.push(...L.implement, ...L.readyForReview);
      },
      { selected: TASK },
    );
    const { server, film, term, say } = s;
    const { page } = film;
    server.onSend = () => {
      film.in(4, () => {
        term.agent.spinner = WORKING;
        server.worktrees[0] = { ...server.worktrees[0], status: "running" };
        film.sync();
        say(L.diffReview);
      });
      film.in(26, () => say(L.diffFixed));
    };
    await film.placeCursor(760, 300);
    await film.settle(16);

    await film.film(6);
    await film.click(page.getByRole("button", { name: /Changes/ }), 16);
    await film.film(22);
    const row = page.locator("tr", { hasText: 'throw new Error("expired")' });
    await film.click(row.locator("td.d2h-code-linenumber"), 18, { x: 0.75, y: 0.5 });
    await film.film(4);
    await film.type(story.DIFF_COMMENT, 1);
    await film.film(4);
    await film.click(page.getByRole("button", { name: "Add comment" }), 12);
    await film.film(6);
    await film.click(page.getByRole("button", { name: /Send 1 comment/ }), 12);
    await film.film(56);
    await finish(s);
  },

  /** The agent starts a dev server in its own pane. */
  async pane() {
    const s = await scene(
      "pane",
      (server, term) => {
        server.worktrees.unshift(story.taskWorktree());
        term.agent.body.push(...L.implement, ...L.readyForReview, ...L.diffReview, ...L.diffFixed);
        term.agent.spinner = WORKING;
      },
      { selected: TASK },
    );
    const { server, film, term, say } = s;
    await film.placeCursor(760, 420);
    await film.settle(16);

    await film.film(14);
    say(L.runServer.slice(0, 2));
    await film.film(16);
    say(L.runServer.slice(2));
    await film.film(16);
    film.mark("pane");
    term.pane = story.devServer.slice(0, 2);
    server.draw(TASK_ID);
    await film.film(10);
    term.pane = [...story.devServer];
    say(L.serverUp.slice(0, 2));
    server.worktrees[0] = {
      ...server.worktrees[0],
      paneCount: 2,
      services: [{ name: "web", port: 4101, running: true, url: "http://localhost:4101" }],
    };
    film.sync();
    await film.film(24);
    term.pane.push(story.devRequests[0]);
    term.agent.spinner = null;
    say(L.serverUp.slice(2));
    server.worktrees[0] = { ...server.worktrees[0], status: "idle" };
    film.sync();
    for (const request of story.devRequests.slice(1)) {
      film.in(24, () => {
        term.pane?.push(request);
        server.draw(TASK_ID);
      });
    }
    await film.film(34);
    await film.click(film.page.getByRole("button", { name: "Services" }), 18);
    film.mark("services");
    await film.film(42);
    await finish(s);
  },

  /** The same session as a chat. */
  async chat() {
    const s = await scene(
      "chat",
      (server, term) => {
        server.worktrees.unshift(
          story.taskWorktree({
            paneCount: 2,
            services: [{ name: "web", port: 4101, running: true, url: "http://localhost:4101" }],
          }),
        );
        term.agent.body.push(...L.runServer, ...L.serverUp);
        term.agent.body.push(
          [
            ["", "> "],
            ["", story.CHAT_MESSAGE],
          ],
          [],
        );
        term.pane = [...story.devServer, ...story.devRequests];
        server.chats.set(TASK_ID, { session: story.chatSession(), items: story.chatItems.slice(0, 3) });
      },
      { selected: TASK },
    );
    const { server, film, term } = s;
    const { page } = film;
    server.onMode = () => {
      server.worktrees[0] = { ...server.worktrees[0], agentMode: "chat", paneCount: 1 };
      (term as Screen).agent = null;
    };
    await film.placeCursor(900, 240);
    await film.settle(16);

    await film.film(6);
    await film.click(page.getByRole("button", { name: "Chat", exact: true }), 18);
    film.mark("chat");
    await film.film(26);
    const chat = server.chats.get(TASK_ID)!;
    for (const item of story.chatItems.slice(3)) {
      chat.items.push(item);
      server.chat(TASK_ID, { type: "item", item });
      await film.film(20);
    }
    await film.film(20);
    await finish(s);
  },

  /** On the phone: approve a step. */
  async phone() {
    const s = await scene(
      "phone",
      (server) => {
        server.worktrees.unshift(
          story.taskWorktree({ agentMode: "chat", mux: false, paneCount: 0, agentWaiting: true }),
        );
        server.chats.set(TASK_ID, {
          session: story.chatSession({ waiting: true }),
          items: [...story.chatItems, story.permission("pending")],
        });
      },
      { selected: TASK, size: PHONE },
    );
    const { server, film } = s;
    const { page } = film;
    const chat = server.chats.get(TASK_ID)!;
    const update = (item: (typeof chat.items)[number]): void => {
      chat.items = [...chat.items.filter((other) => other.id !== item.id), item];
      server.chat(TASK_ID, { type: "item", item });
    };
    const setStatus = (status: string): void => {
      server.worktrees[0] = { ...server.worktrees[0], status, agentWaiting: false };
      film.sync();
    };
    server.onPermission = () => {
      chat.session = story.chatSession();
      setStatus("running");
      server.chat(TASK_ID, { type: "session", session: chat.session });
      update(story.permission("selected"));
      film.in(14, () => update(story.chatPush));
      film.in(30, () => {
        update(story.chatDone);
        setStatus("idle");
        chat.session = story.chatSession({ running: false, activeTurnId: null, activeTurnStartedAt: null });
        server.chat(TASK_ID, { type: "session", session: chat.session });
      });
    };
    await film.settle(8);
    const list = page.getByRole("button", { name: "Close sidebar" });
    if (await list.isVisible()) await page.getByText(TASK).first().click();
    await film.placeCursor(230, 560);
    await film.settle(16);

    await film.film(36);
    await film.click(page.getByRole("button", { name: "Allow", exact: true }), 16);
    film.mark("allowed");
    await film.film(66);
    await finish(s);
  },

  /** Statuses in the sidebar, then a PR notification, its worktree and its checks. */
  async notify() {
    const s = await scene(
      "notify",
      (server, term) => {
        server.worktrees.unshift(
          story.taskWorktree({
            status: "idle",
            paneCount: 2,
            services: [{ name: "web", port: 4101, running: true, url: "http://localhost:4101" }],
          }),
        );
        term.agent.body.push(...L.implement, ...L.readyForReview, ...L.diffReview, ...L.diffFixed);
        term.agent.body.push(...L.runServer, ...L.serverUp);
        term.pane = [...story.devServer, ...story.devRequests];
      },
      { selected: TASK },
    );
    const { server, film } = s;
    const { page } = film;
    const setChecks = (done: number): void => {
      server.worktrees = server.worktrees.map((wt) =>
        wt.id === "rounding" ? { ...wt, prs: [pr(128, ROUNDING, story.checks(done))] } : wt,
      );
      film.sync();
    };
    await film.placeCursor(900, 420);
    await film.settle(16);

    await film.film(26);
    server.apiWorktrees = server.apiWorktrees.map((wt) => ({ ...wt, status: "idle" }));
    film.sync();
    await film.film(34);
    const codex = server.screens.get("rounding")!.agent!;
    codex.body.push(...story.codexPr);
    setChecks(1);
    const url = "https://github.com/acme/shop/pull/128";
    server.notify(
      notification({
        id: 2,
        worktreeId: "rounding",
        branch: ROUNDING,
        type: "pr_opened",
        message: `PR #128 opened on ${ROUNDING}`,
        url,
      }),
    );
    film.mark("notified");
    await film.film(46);
    codex.body.push(...story.codexWatching);
    await film.click(page.getByRole("button", { name: `PR #128 opened on ${ROUNDING}` }), 18);
    film.mark("jumped");
    await film.film(18);
    await film.click(page.getByRole("button", { name: /View CI checks/ }), 18);
    film.mark("ci");
    await film.film(26);
    for (const done of [2, 3, 4]) {
      setChecks(done);
      await film.film(18);
    }
    await film.film(30);
    await finish(s);
  },
};

const PARALLEL = 4;
let failed = false;
const wanted = process.argv.slice(2);
const queue = Object.entries(scenes).filter(([name]) => wanted.length === 0 || wanted.includes(name));

async function work(): Promise<void> {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, run] = next;
    const started = performance.now();
    await run().then(
      () => console.log(`${name}: filmed in ${Math.round((performance.now() - started) / 1000)}s`),
      (error) => {
        failed = true;
        console.error(`${name}: failed`, error);
      },
    );
  }
}
await Promise.all(Array.from({ length: PARALLEL }, work));
// A failed scene leaves its browser open, which would keep this running.
process.exit(failed ? 1 : 0);
