import type { TmuxBatch, TmuxGateway } from "../adapters/tmux";

type TmuxBatchTarget = Pick<TmuxGateway, keyof TmuxBatch>;

/** Runs a batch against a fake gateway's async command methods, in order, stopping at the first failure. */
export async function runFakeBatch(gateway: TmuxBatchTarget, build: (tmux: TmuxBatch) => void): Promise<void> {
  const queued: Array<() => Promise<void>> = [];
  build({
    createWindow: (opts) => {
      queued.push(() => gateway.createWindow(opts));
    },
    splitWindow: (opts) => {
      queued.push(() => gateway.splitWindow(opts));
    },
    setWindowOption: (...args) => {
      queued.push(() => gateway.setWindowOption(...args));
    },
    setPaneOption: (...args) => {
      queued.push(() => gateway.setPaneOption(...args));
    },
    runCommand: (...args) => {
      queued.push(() => gateway.runCommand(...args));
    },
    selectPane: (...args) => {
      queued.push(() => gateway.selectPane(...args));
    },
  });
  for (const run of queued) await run();
}
