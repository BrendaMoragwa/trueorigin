// SKILL.md front matter: the few keys we read, without a yaml library.
// https://agentskills.io/specification

export interface FrontMatter {
  /** lowercased key -> value. one level of nesting becomes "parent.child" (metadata.author) */
  fields: Map<string, string>;
  /** line numbers (1-based) of top-level keys, for pointing at them */
  lines: Map<string, number>;
  present: boolean;
}

export function frontMatter(text: string): FrontMatter {
  const fields = new Map<string, string>();
  const lines = new Map<string, number>();
  const all = text.replace(/^\ufeff/, '').split(/\r?\n/);
  if (all[0]?.trim() !== '---') return { fields, lines, present: false };
  const end = all.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { fields, lines, present: false };

  let parent: string | undefined;
  let last: string | undefined;
  for (let i = 1; i < end; i++) {
    const line = all[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const m = /^(\s*)([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(line);
    if (m) {
      const nested = m[1]!.length > 0;
      const key = m[2]!.toLowerCase();
      if (!nested) {
        parent = key;
        lines.set(key, i + 1);
      }
      last = nested && parent ? `${parent}.${key}` : key;
      fields.set(last, unquote(m[3]!));
    } else if (last && /^\s/.test(line)) {
      // folded or block scalar: join the continuation lines
      fields.set(last, `${fields.get(last) ?? ''} ${line.trim()}`.trim());
    }
  }
  return { fields, lines, present: true };
}

function unquote(v: string): string {
  const s = v.trim();
  if (/^[>|][+-]?\d?$/.test(s)) return '';
  return s.replace(/^(["'])(.*)\1$/, '$2');
}

// keys in the spec and in claude code's skill docs. anything else is worth a look:
// the 2026-12 leaderboard campaign used an "Action-Required" key to make agents run a script
export const KNOWN_KEYS: ReadonlySet<string> = new Set([
  'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools',
  'when_to_use', 'argument-hint', 'arguments', 'disable-model-invocation', 'user-invocable',
  'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background', 'paths', 'shell', 'hooks', 'version',
]);

/** who the skill says made it, from the usual places */
export function claimedAuthor(fm: FrontMatter): string {
  return ['author', 'publisher', 'organization', 'owner', 'metadata.author', 'metadata.publisher', 'metadata.organization']
    .map((k) => fm.fields.get(k) ?? '')
    .join(' ')
    .trim();
}
