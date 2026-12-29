// small text helpers the skill rules share: where a line is, whether it's a comment, a quote or inside a code fence
/** offset -> 1-based line number, by binary search over line starts */
export function lineIndex(text) {
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1))
        starts.push(i + 1);
    return (offset) => {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= offset)
                lo = mid;
            else
                hi = mid - 1;
        }
        return lo + 1;
    };
}
export function isComment(line, lang) {
    const s = line.trim();
    if (lang === 'sh' && /^(?:echo|printf)\b[^|;&>`]*$/.test(s) && !s.includes('$('))
        return true; // only prints a message
    if (lang === 'js')
        return s.startsWith('//') || ((s.startsWith('*') || s.startsWith('/*')) && !s.includes('*/'));
    return s.startsWith('#') && !s.startsWith('#!');
}
/** a phrase in quotes is usually being discussed, not said */
export function quoted(line, start, end) {
    const before = line.slice(0, start);
    return ['"', '\u201c', '`'].some((q) => before.split(q).length % 2 === 0 && line.slice(end).includes(q)) && !line.slice(start, end).includes('`');
}
/** 1-based numbers of the lines inside ``` or ~~~ fences, fence lines included */
export function fencedLines(text) {
    const out = new Set();
    let open;
    text.split('\n').forEach((line, i) => {
        const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (open === undefined && m)
            open = m[1][0].repeat(m[1].length);
        else if (open !== undefined && m && m[1].startsWith(open)) {
            out.add(i + 1);
            open = undefined;
            return;
        }
        if (open !== undefined)
            out.add(i + 1);
    });
    return out;
}
