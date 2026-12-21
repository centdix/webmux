import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { errorMessage } from "./utils";

export interface ProjectCacheOptions {
  /** A project is loaded again once its last attempt is older than this. */
  maxAgeMs: number;
  onError?: (project: string, err: unknown) => void;
}

/** Per-project data (config, Linear issues…) loaded on demand and kept, so
 *  moving between projects shows what was already fetched. */
export class ProjectCache<T> {
  #values = $state.raw<Record<string, T>>({});
  /** Why the latest load of a project failed. */
  readonly #errors = new SvelteMap<string, string>();
  readonly #loading = new SvelteSet<string>();
  readonly #attemptedAt = new Map<string, number>();
  /** Latest load per project; an older one resolving later is dropped. */
  readonly #latestLoad = new Map<string, number>();
  #nextLoad = 0;
  readonly #load: (project: string) => Promise<T>;
  readonly #options: ProjectCacheOptions;

  constructor(load: (project: string) => Promise<T>, options: ProjectCacheOptions) {
    this.#load = load;
    this.#options = options;
  }

  get(project: string): T | undefined {
    return this.#values[project];
  }

  /** Why the latest load failed, until one succeeds; a value loaded before it is kept. */
  errorOf(project: string): string | null {
    return this.#errors.get(project) ?? null;
  }

  isLoading(project: string): boolean {
    return this.#loading.has(project);
  }

  /** Load `project` unless it was attempted within `maxAgeMs`; a failed
   *  attempt also counts, so errors don't turn into a request loop. */
  ensure(project: string): void {
    const attemptedAt = this.#attemptedAt.get(project);
    if (attemptedAt !== undefined && Date.now() - attemptedAt < this.#options.maxAgeMs) return;
    this.reload(project);
  }

  /** Load `project` now, whatever its age, e.g. when the user retries. */
  reload(project: string): void {
    this.#attemptedAt.set(project, Date.now());
    const token = ++this.#nextLoad;
    this.#latestLoad.set(project, token);
    this.#loading.add(project);
    const settle = (error: string | null): void => {
      this.#loading.delete(project);
      if (error === null) this.#errors.delete(project);
      else this.#errors.set(project, error);
    };
    this.#load(project)
      .then((value) => {
        if (this.#latestLoad.get(project) !== token) return;
        this.#set(project, value);
        settle(null);
      })
      .catch((err: unknown) => {
        if (this.#latestLoad.get(project) === token) settle(errorMessage(err));
        this.#options.onError?.(project, err);
      });
  }

  /** Make the next `ensure` load again. */
  invalidate(project: string): void {
    this.#attemptedAt.delete(project);
  }

  /** Load every loaded (or loading) project again, e.g. after a change shared by all of them. */
  reloadLoaded(): void {
    for (const project of new Set([...Object.keys(this.#values), ...this.#latestLoad.keys()])) {
      this.reload(project);
    }
  }

  /** Forget a removed project, dropping any load still in flight. */
  delete(project: string): void {
    this.#attemptedAt.delete(project);
    this.#latestLoad.delete(project);
    this.#loading.delete(project);
    this.#errors.delete(project);
    const { [project]: _removed, ...rest } = this.#values;
    this.#values = rest;
  }

  /** Change a loaded value; a load still in flight would hold the older one, so it is dropped. */
  update(project: string, change: (value: T) => T): void {
    const value = this.#values[project];
    if (value === undefined) return;
    this.#latestLoad.delete(project);
    this.#loading.delete(project);
    this.#set(project, change(value));
  }

  #set(project: string, value: T): void {
    this.#values = { ...this.#values, [project]: value };
  }
}
