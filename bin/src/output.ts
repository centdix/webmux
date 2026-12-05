// Stable command output: one JSON object with --json, else tab-separated text with no glyphs or ANSI.

export type Cell = string | number | boolean | null | undefined;

/** The single JSON object a command prints on stdout with `--json`, success or error. */
export function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** A cell as text: `-` for an empty value, and tabs or newlines folded to a space so the columns hold. */
export function formatCell(cell: Cell): string {
  if (cell === null || cell === undefined || cell === "") return "-";
  return String(cell).replace(/[\t\r\n]+/g, " ");
}

export function formatRow(cells: readonly Cell[]): string {
  return cells.map(formatCell).join("\t");
}

/** A header line naming the columns (the JSON field names), then one line per row. */
export function formatTable(header: readonly string[], rows: readonly (readonly Cell[])[]): string[] {
  return [header, ...rows].map(formatRow);
}

/** Human lines that are not the result (progress, hints): stderr with `--json` so stdout holds only the JSON. */
export function infoSink(
  json: boolean,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): (line: string) => void {
  return json ? stderr : stdout;
}
