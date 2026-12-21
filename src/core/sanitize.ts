// names/urls/metadata come from untrusted sources and get printed to terminals and agents,
// so strip anything that could spoof output (ansi escapes, bidi overrides, zero-width chars)

const RANGES: [number, number][] = [
  [0x00, 0x1f], // c0 controls, incl. ESC
  [0x7f, 0x9f], // DEL, c1 controls
  [0x200b, 0x200f], // zero-width, LRM/RLM
  [0x2028, 0x202e], // line/para separators, bidi embeddings
  [0x2066, 0x2069], // bidi isolates
  [0xfeff, 0xfeff], // BOM
];
// built from code points: a raw U+2028 inside a regex literal is a syntax error
const hex = (n: number) => `\\u${n.toString(16).padStart(4, '0')}`;
const UNSAFE = new RegExp(`[${RANGES.map(([a, b]) => `${hex(a)}-${hex(b)}`).join('')}]`, 'g');

export function clean(value: string, max = 120): string {
  const s = value.replace(UNSAFE, '').trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

export function q(value: string): string {
  return `"${clean(value)}"`;
}
