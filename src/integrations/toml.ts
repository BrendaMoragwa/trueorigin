// just enough toml for manifests and lockfiles: [sections], [[array tables]], key = value, and values
// that span lines ([...], {...}). not a full parser; values stay raw strings.

export interface TomlEntry {
  /** dotted section name, quotes removed */
  section: string;
  key: string;
  value: string;
  /** which [[...]] block this belongs to, counting from 1 (0 = none yet) */
  table: number;
}

export function tomlEntries(text: string): TomlEntry[] {
  const out: TomlEntry[] = [];
  const lines = text.split(/\r?\n/);
  let section = '';
  let table = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]!).trim();
    if (!line) continue;
    const header = /^\[(\[?)([^[\]]+)\]\]?$/.exec(line);
    if (header) {
      if (header[1]) table++;
      section = header[2]!.split('.').map((p) => p.trim().replace(/^["']|["']$/g, '')).join('.');
      continue;
    }
    const kv = /^("[^"]+"|'[^']+'|[\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2]!;
    // keep reading until brackets and braces balance
    while (depth(value) > 0 && i + 1 < lines.length) value += `\n${stripComment(lines[++i]!)}`;
    out.push({ section, key: kv[1]!.replace(/^["']|["']$/g, ''), value, table });
  }
  return out;
}

/** [[name]] blocks as key -> raw value maps, with their [name.sub] tables merged in as "sub.key" */
export function tomlArray(text: string, name: string): Map<string, string>[] {
  const blocks = new Map<number, Map<string, string>>();
  for (const e of tomlEntries(text)) {
    if (!e.table || (e.section !== name && !e.section.startsWith(`${name}.`))) continue;
    const key = e.section === name ? e.key : `${e.section.slice(name.length + 1)}.${e.key}`;
    blocks.set(e.table, (blocks.get(e.table) ?? new Map()).set(key, e.value));
  }
  return [...blocks.values()];
}

/** the string literals in a value: "a" or ["a", 'b'] */
export function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]!);
}

/** first string in a value, or undefined */
export const tomlString = (value: string | undefined): string | undefined => (value === undefined ? undefined : tomlStrings(value)[0]);

/** { version = "1", package = "x", version.ref = "y" } -> map of raw values */
export function inlineTable(value: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of value.matchAll(/([\w.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\[[^\]]*\]|[^,}\s]+)/g)) out.set(m[1]!, m[2]!);
  return out;
}

/** bracket/brace depth outside strings */
function depth(s: string): number {
  let d = 0;
  let quote = '';
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') d++;
    else if (ch === ']' || ch === '}') d--;
  }
  return d;
}

function stripComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}
