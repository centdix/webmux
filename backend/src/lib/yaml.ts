/** Block-style YAML ending with a newline, as a hand-edited config file would. */
export function stringifyYaml(value: unknown): string {
  return `${Bun.YAML.stringify(value, null, 2)}\n`;
}
