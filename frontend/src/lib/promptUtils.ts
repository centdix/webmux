/** Text safe to type into an agent's terminal: no escape sequences or control characters other
 *  than tabs and newlines, with every line break as `\n`. Unicode is kept. */
export function stripTerminalControls(input: string): string {
  return input
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B[@-_]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, "");
}

export function normalizeTextForPrompt(input: string, maxChars = 30000): string {
  // Printable ASCII only, for tool output whose other characters are noise.
  const cleaned = stripTerminalControls(input).replace(/[^\x09\x0A\x20-\x7E]/g, "");
  if (cleaned.length > maxChars) {
    return "[... truncated]\n" + cleaned.slice(-maxChars);
  }
  return cleaned;
}
