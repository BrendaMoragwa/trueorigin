// what a Write or Edit adds to a dependency file, so the hook can check a new dependency before
// it lands in package.json, not only later when something installs it.

import { dependenciesIn, dependencyKey, readText } from './manifests.js';

export interface FileToolInput {
  file_path?: unknown;
  content?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
  edits?: unknown;
}

/** dependencies the file lists after the edit but not before. bumping a version adds nothing. */
export async function addedDependencies(tool: string, input: FileToolInput): Promise<string[]> {
  if (typeof input.file_path !== 'string') return [];
  const file = input.file_path;
  const before = await readText(file);
  const after = applyEdit(tool, input, before ?? '');
  if (after === undefined) return [];

  const [had, has] = await Promise.all([before === undefined ? [] : dependenciesIn(file, before), dependenciesIn(file, after)]);
  const known = new Set(had.map(dependencyKey));
  return has.filter((d) => !known.has(dependencyKey(d)));
}

interface Change {
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
}

/** the file's text after the tool call, or undefined when claude code would reject the call anyway */
export function applyEdit(tool: string, input: FileToolInput, before: string): string | undefined {
  if (tool === 'Write') return typeof input.content === 'string' ? input.content : undefined;
  const changes = (tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input]) as Change[];
  if (!changes.length) return undefined;
  let text = before;
  for (const change of changes) {
    const next = replace(text, change);
    if (next === undefined) return undefined;
    text = next;
  }
  return text;
}

function replace(text: string, { old_string: from, new_string: to, replace_all: all }: Change): string | undefined {
  if (typeof from !== 'string' || typeof to !== 'string') return undefined;
  if (!from) return text ? undefined : to; // an empty old_string only creates a new file
  // windows files often have CRLF line endings, while old_string usually comes with plain LF
  const src = text.includes(from) ? text : text.replace(/\r\n/g, '\n');
  const at = src.indexOf(from);
  if (at === -1) return undefined;
  // split/join and slices, not String.replace: "$&" in new_string must stay literal
  return all === true ? src.split(from).join(to) : src.slice(0, at) + to + src.slice(at + from.length);
}
