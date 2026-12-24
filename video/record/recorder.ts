import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";

export const FPS = 30;
const FRAME_MS = 1000 / FPS;
const CLIPS = join(import.meta.dir, "../public/clips");
const FRAMES = join(import.meta.dir, "../out/frames");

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

/** Films the dashboard one frame at a time on a virtual clock, so a slow screenshot never drops a frame. */
export class Recorder {
  readonly page: Page;
  #name: string;
  #width: number;
  #height: number;
  #browser: Browser;
  #frame = 0;
  #cursor: CursorPoint[] = [];
  #at: CursorPoint;
  #marks: Record<string, number> = {};
  #tasks: { frame: number; run: () => void }[] = [];
  /** Runs before every frame, filmed or not. */
  onFrame: () => void = () => {};

  private constructor(name: string, browser: Browser, page: Page, width: number, height: number) {
    this.#name = name;
    this.#browser = browser;
    this.page = page;
    this.#width = width;
    this.#height = height;
    this.#at = { x: width * 0.6, y: height * 0.7, down: false };
  }

  static async open(
    name: string,
    url: string,
    options: { width: number; height: number; scale: number; mobile?: boolean; storage?: Record<string, string> },
  ): Promise<Recorder> {
    const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--font-render-hinting=none"] });
    const context = await browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: options.scale,
      isMobile: options.mobile ?? false,
      hasTouch: options.mobile ?? false,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.error(`[${name}]`, error.message));
    await page.clock.install({ time: new Date("2026-01-15T10:00:00Z") });
    await page.addInitScript((storage) => {
      for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
      // Screenshots miss what WebGL drew before: xterm falls back to its DOM renderer.
      const getContext = HTMLCanvasElement.prototype.getContext;
      Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
        value(this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
          return kind.startsWith("webgl") ? null : Reflect.apply(getContext, this, [kind, ...rest]);
        },
      });
    }, options.storage ?? {});
    await page.goto(url);
    // Only filmed frames move time on.
    await page.clock.pauseAt(new Date("2026-01-15T10:01:00Z"));
    const recorder = new Recorder(name, browser, page, options.width, options.height);
    await rm(join(FRAMES, name), { recursive: true, force: true });
    await mkdir(CLIPS, { recursive: true });
    await mkdir(join(FRAMES, name), { recursive: true });
    await recorder.settle();
    return recorder;
  }

  /** Lets requests, sockets and layout catch up without filming. */
  async settle(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await this.#advance();
      await Bun.sleep(40);
    }
  }

  /** Runs `task` this many frames from now, while the camera keeps rolling. */
  in(frames: number, run: () => void): void {
    this.#tasks.push({ frame: this.#frame + frames, run });
  }

  async #advance(): Promise<void> {
    this.onFrame();
    await this.page.clock.runFor(FRAME_MS);
    await this.page.evaluate((step) => {
      for (const animation of document.getAnimations()) {
        if (animation.playState === "finished") continue;
        animation.pause();
        const next = Number(animation.currentTime ?? 0) + step;
        const end = Number(animation.effect?.getComputedTiming().endTime ?? 0);
        if (next >= end) animation.finish();
        else animation.currentTime = next;
      }
    }, FRAME_MS);
  }

  get cursor(): CursorPoint {
    return this.#at;
  }

  /** Puts the pointer somewhere before filming starts. */
  async placeCursor(x: number, y: number): Promise<void> {
    this.#at = { x, y, down: false };
    await this.page.mouse.move(x, y);
  }

  /** Presses at `from`, drags to `to`, releases. */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }, frames = 20): Promise<void> {
    await this.glide(from, 16);
    await this.film(3);
    await this.page.mouse.down();
    this.#at.down = true;
    await this.glide(to, frames, true);
    await this.page.mouse.up();
    this.#at.down = false;
    await this.film(3);
  }

  /** Makes the dashboard poll now, as it does when its tab is shown again. */
  sync(): void {
    void this.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  }

  mark(label: string): void {
    this.#marks[label] = this.#frame;
  }

  async film(frames = 1): Promise<void> {
    for (let i = 0; i < frames; i++) {
      const due = this.#tasks.filter((task) => task.frame <= this.#frame);
      this.#tasks = this.#tasks.filter((task) => task.frame > this.#frame);
      for (const task of due) task.run();
      await this.#advance();
      this.#cursor.push({ ...this.#at });
      await this.page.screenshot({
        path: join(FRAMES, this.#name, `${String(this.#frame).padStart(4, "0")}.jpg`),
        type: "jpeg",
        quality: 93,
        caret: "initial",
        animations: "allow",
      });
      this.#frame++;
    }
  }

  async moveTo(target: Locator, frames = 18, offset = { x: 0.5, y: 0.5 }): Promise<void> {
    const box = await target.boundingBox();
    if (!box) throw new Error(`Nothing to point at: ${String(target)}`);
    await this.glide({ x: box.x + box.width * offset.x, y: box.y + box.height * offset.y }, frames);
  }

  async glide(to: { x: number; y: number }, frames: number, down = false): Promise<void> {
    const from = { ...this.#at };
    for (let i = 1; i <= frames; i++) {
      const p = i / frames;
      const eased = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      this.#at = { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased, down };
      await this.page.mouse.move(this.#at.x, this.#at.y);
      await this.film();
    }
  }

  async click(target: Locator, frames = 18, offset?: { x: number; y: number }): Promise<void> {
    await this.moveTo(target, frames, offset);
    await this.film(3);
    this.#at.down = true;
    await this.film(2);
    await this.page.mouse.click(this.#at.x, this.#at.y);
    await Bun.sleep(80);
    await this.film(2);
    this.#at.down = false;
  }

  /** `perFrame` characters per frame. */
  async type(text: string, perFrame = 1): Promise<void> {
    for (let i = 0; i < text.length; i += perFrame) {
      await this.page.keyboard.insertText(text.slice(i, i + perFrame));
      await this.film();
    }
  }

  async peek(path: string): Promise<void> {
    await this.page.screenshot({ path });
  }

  async close(): Promise<void> {
    const meta: ClipMeta = {
      frames: this.#frame,
      width: this.#width,
      height: this.#height,
      cursor: this.#cursor.map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, down: p.down })),
      marks: this.#marks,
    };
    await this.#browser.close();
    await encode(this.#name);
    await Bun.write(join(CLIPS, `${this.#name}.json`), JSON.stringify(meta));
  }
}

/** Turns the filmed frames into a clip, no wider than the video shows it: scaling down while rendering is slow. */
export async function encode(name: string): Promise<void> {
  const input = join(FRAMES, name, "%04d.jpg");
  await Bun.$`ffmpeg -v error -y -framerate ${FPS} -i ${input} -c:v libx264 -crf 14 -preset medium -g 15 -vf ${"scale=w=min(iw\\,1740):h=-2:flags=lanczos:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p"} -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 -movflags +faststart ${join(CLIPS, `${name}.mp4`)}`;
}
