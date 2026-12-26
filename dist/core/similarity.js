/** optimal string alignment distance (a swap counts as 1). returns max + 1 as soon as it's over max */
export function editDistance(a, b, max = 2) {
    if (Math.abs(a.length - b.length) > max)
        return max + 1;
    const n = b.length;
    let prev2 = new Array(n + 1).fill(0);
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    let cur = new Array(n + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        cur[0] = i;
        let rowMin = i;
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
                v = Math.min(v, prev2[j - 2] + 1);
            cur[j] = v;
            if (v < rowMin)
                rowMin = v;
        }
        if (rowMin > max)
            return max + 1;
        [prev2, prev, cur] = [prev, cur, prev2];
    }
    return prev[n];
}
export const MIN_EDIT_LENGTH = 5;
const VOWELS = 'aeiou';
const SEPARATORS = ['-', '_', '.'];
const HOMOGLYPHS = [['0', 'o'], ['1', 'l'], ['l', 'i'], ['rn', 'm'], ['vv', 'w']];
// words added to make a fake look legit: real-axios, axios-official, axioshq, express-v2.
// joined forms are kept to a short list since things like "theme" or "base64" are real names.
const DECOY_PREFIXES = [
    /^(?:node|js|real|official|original|the|new|secure|safe|fixed|true|legit)[-_.]/,
    /^(?:official|original)(?=[a-z]{3})/, // not "real": realtime, realm
];
const DECOY_SUFFIXES = [
    /[-_.](?:js|node|npm|pkg|official|dev|team|hq|secure|safe|fixed|patched|latest|new|real|original|updated?|v?\d+)$/,
    /(?<=[a-z]{3})(?:js|official|hq|team)$/,
];
/** names someone might have meant when they typed `name` (not including `name`) */
export function typoCandidates(name, limit = 256) {
    const s = name.toLowerCase();
    const out = new Set();
    const add = (c) => c.length > 1 && c !== s && out.add(c);
    // decoy words first so they never get cut off by `limit`
    const bases = new Set([s]);
    for (const re of DECOY_PREFIXES)
        bases.add(s.replace(re, ''));
    for (let round = 0; round < 2; round++) {
        for (const b of [...bases])
            for (const re of DECOY_SUFFIXES)
                bases.add(b.replace(re, '')); // stacked: x-official-latest
    }
    bases.forEach(add);
    // one-letter edits of short names mostly hit unrelated packages (gin -> gun, vue -> vie)
    if (s.length < MIN_EDIT_LENGTH)
        return [...out].filter(isNpmSafe).slice(0, limit);
    for (let i = 0; i < s.length; i++) {
        add(s.slice(0, i) + s.slice(i + 1)); // deletion
        add(s.slice(0, i + 1) + s.slice(i)); // doubled letter
        if (i < s.length - 1)
            add(s.slice(0, i) + s[i + 1] + s[i] + s.slice(i + 2)); // transposition
        if (VOWELS.includes(s[i]))
            for (const v of VOWELS)
                add(s.slice(0, i) + v + s.slice(i + 1)); // vowel swap
    }
    for (let i = 0; i <= s.length; i++)
        for (const v of VOWELS)
            add(s.slice(0, i) + v + s.slice(i)); // vowel insert
    for (let i = 1; i < s.length; i++)
        if (s[i - 1] !== '-' && s[i] !== '-')
            add(`${s.slice(0, i)}-${s.slice(i)}`); // missing hyphen
    for (const sep of SEPARATORS) {
        if (s.includes(sep)) {
            add(s.split(sep).join(''));
            for (const other of SEPARATORS)
                if (other !== sep)
                    add(s.split(sep).join(other));
        }
    }
    for (const [x, y] of HOMOGLYPHS) {
        if (s.includes(x))
            add(s.split(x).join(y));
        if (s.includes(y))
            add(s.split(y).join(x));
    }
    return [...out].filter(isNpmSafe).slice(0, limit);
}
const isNpmSafe = (n) => /^[a-z0-9][a-z0-9._-]*$/.test(n);
/** names in `pool` that `name` could be a typo or decoy of, including any one-letter slip (requets) */
export function neighbours(name, pool, candidates = typoCandidates(name)) {
    const out = new Set(candidates.filter((c) => pool.has(c)));
    if (name.length >= MIN_EDIT_LENGTH)
        for (const n of pool.keys())
            if (Math.abs(n.length - name.length) <= 1 && editDistance(name, n, 1) <= 1)
                out.add(n);
    out.delete(name);
    return [...out];
}
