/** The env the adapter reads, set by webmux's pi spec (`backend/src/agents/pi.ts`). No imports: the backend loads it. */
export const PI_ACP_ENV = {
  /** The `pi` binary (default: `pi` on the PATH). */
  cli: "WEBMUX_PI_CLI",
  /** Extension files every session loads, separated like PATH. */
  extensions: "WEBMUX_PI_EXTENSIONS",
} as const;
