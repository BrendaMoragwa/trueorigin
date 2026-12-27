// figure out what `npm install ...` would pull in
// npm accepts all of these (including the typos)
export const INSTALL_COMMANDS = new Set(['install', 'i', 'add', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall']);
// npm ci and its aliases: installs whatever the lockfile has, which is what package.json lists
export const CLEAN_INSTALL_COMMANDS = new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean']);
// flags that take a value as the next arg
export const NPM_VALUE_FLAGS = new Set([
    '--tag', '--registry', '--prefix', '-C', '--workspace', '-w', '--omit', '--include',
    '--install-strategy', '--cache', '--userconfig', '--globalconfig', '--before', '--loglevel', '--script-shell', '--location',
]);
export function installSpecs(args) {
    const specs = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--')
            continue;
        if (a.startsWith('-')) {
            if (NPM_VALUE_FLAGS.has(a))
                i++;
            continue;
        }
        specs.push(a);
    }
    return specs;
}
/** undefined means there's nothing to check (local path, tarball, unsupported host) */
export function specToInput(spec) {
    const s = spec.trim();
    if (!s || /^(?:\.{0,2}[\\/]|[a-z]:[\\/]|file:|link:|workspace:|portal:)/i.test(s) || /\.(?:tgz|tar\.gz|tar)$/i.test(s))
        return undefined;
    // alias@npm:real@range
    const alias = /^(?:@[^/]+\/)?[^@]+@npm:(.+)$/.exec(s);
    if (alias?.[1])
        return alias[1];
    if (/github\.com[:/]/i.test(s) || s.startsWith('github:'))
        return s;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s))
        return undefined; // TODO: gitlab, bitbucket, tarball urls
    if (/^(?:gitlab|bitbucket|gist):/i.test(s))
        return undefined;
    // npm treats a bare owner/repo as github
    if (!s.startsWith('@') && /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(s))
        return `github:${s}`;
    return s;
}
const RANGE = /^[\w.^~<>=*|\s-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
/** one entry from package.json dependencies */
export function depToInput(name, range) {
    const r = range.trim();
    if (r.startsWith('npm:'))
        return r.slice(4);
    if (RANGE.test(r))
        return EXACT.test(r) ? `${name}@${r}` : name;
    return specToInput(r); // git, url or local path
}
