export interface Metric {
  unit: string;
  values: number[];
}

export interface BenchResult {
  label: string;
  date: string;
  commit: string;
  runs: number;
  metrics: Record<string, Metric>;
}

export function median(values: number[]): number {
  return percentile(values, 50);
}

/** Nearest-rank percentile; NaN for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function countReplacementChars(text: string): number {
  let count = 0;
  for (const ch of text) if (ch === "�") count++;
  return count;
}

/** utime + stime + cutime + cstime from a `/proc/<pid>/stat` line, in clock ticks.
 *  The command name (field 2) may contain spaces, so fields are counted after its closing paren. */
export function parseProcStatTicks(statLine: string): number {
  const fields = statLine.slice(statLine.lastIndexOf(")") + 2).split(" ");
  // fields[0] is field 3 (state): utime..cstime are fields 14..17.
  return [11, 12, 13, 14].reduce((sum, i) => sum + Number(fields[i]), 0);
}

/** Parent pid from a `/proc/<pid>/stat` line (field 4). */
export function parseProcStatPpid(statLine: string): number {
  return Number(statLine.slice(statLine.lastIndexOf(")") + 2).split(" ")[1]);
}

/** Every pid whose ancestry reaches `root`, `root` included. */
export function descendants(root: number, parents: Map<number, number>): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parents) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  const out: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return "-";
  if (Math.abs(value) >= 1000) return Math.round(value).toLocaleString("en-US");
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatDelta(current: number, baseline: number): string {
  if (Number.isNaN(current) || Number.isNaN(baseline)) return "-";
  if (baseline === 0) return current === 0 ? "=" : "new";
  const pct = ((current - baseline) / baseline) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/** Plain-text table of medians, with a baseline column and delta when given. */
export function formatTable(result: BenchResult, baseline?: BenchResult): string {
  const header = baseline
    ? ["metric", "unit", `baseline (${baseline.label})`, `current (${result.label})`, "delta"]
    : ["metric", "unit", "median", "min", "max"];
  const rows = Object.entries(result.metrics).map(([name, metric]) => {
    const current = median(metric.values);
    if (baseline) {
      const base = baseline.metrics[name];
      const baseMedian = base ? median(base.values) : Number.NaN;
      return [name, metric.unit, formatNumber(baseMedian), formatNumber(current), formatDelta(current, baseMedian)];
    }
    return [
      name,
      metric.unit,
      formatNumber(current),
      formatNumber(Math.min(...metric.values)),
      formatNumber(Math.max(...metric.values)),
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  return [line(header), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}
