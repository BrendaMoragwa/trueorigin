// lockfiles -> trueorigin inputs with exact versions. every package an install pulls in, not just
// the direct ones, so a big app can have a thousand or more. anything from a private registry,
// a local path or a workspace is skipped: there's nothing public to check it against.
import { basename } from 'node:path';
import { tomlArray, tomlString } from './toml.js';
const SEMVER = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const PARSERS = {
    'package-lock.json': npmLock,
    'npm-shrinkwrap.json': npmLock,
    'yarn.lock': yarnLock,
    'pnpm-lock.yaml': pnpmLock,
    'bun.lock': bunLock,
    'Cargo.lock': cargoLock,
    'poetry.lock': poetryLock,
    'uv.lock': uvLock,
    'Pipfile.lock': pipfileLock,
    'packages.lock.json': nugetLock,
    'gradle.lockfile': gradleLock,
};
export const isLockfile = (file) => basename(file) in PARSERS;
export function lockfileDeps(file, text) {
    const parse = PARSERS[basename(file)];
    if (!parse)
        return [];
    try {
        return [...new Set(parse(text))];
    }
    catch {
        return []; // a broken lockfile is the build's problem; we just have nothing to check
    }
}
const GITHUB = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[#/?@]|$)/i;
/** a github source anywhere in a resolved url -> repo input */
const githubOf = (url) => {
    const m = url && GITHUB.exec(url.replace('codeload.github.com', 'github.com'));
    return m ? `https://github.com/${m[1]}/${m[2]}` : undefined;
};
const npmInput = (name, version) => (SEMVER.test(version) ? `${name}@${version}` : undefined);
const defined = (xs) => xs.filter((x) => !!x);
// v2/v3 list every install path under "packages"; v1 nests them under "dependencies"
function npmLock(text) {
    const lock = JSON.parse(text);
    const out = [];
    const add = (name, e) => {
        if (e.link || !e.version)
            return;
        if (e.resolved && !e.resolved.startsWith('https://registry.npmjs.org/'))
            return void out.push(githubOf(e.resolved));
        out.push(npmInput(name, e.version));
    };
    if (lock.packages) {
        for (const [path, e] of Object.entries(lock.packages)) {
            const at = path.lastIndexOf('node_modules/');
            if (at >= 0)
                add(e.name ?? path.slice(at + 'node_modules/'.length), e);
        }
    }
    else {
        const walk = (deps = {}) => {
            for (const [name, e] of Object.entries(deps)) {
                add(name, e);
                walk(e.dependencies);
            }
        };
        walk(lock.dependencies);
    }
    return defined(out);
}
// `  version "1.2.3"` (classic) or `  version: 1.2.3` (berry)
const YARN_FIELD = Object.fromEntries(['version', 'resolution', 'resolved'].map((k) => [k, new RegExp(`^\\s+${k}:?\\s+"?([^"\\s]+)"?`)]));
// classic (v1) and berry blocks look alike: a header of specs, then indented fields
function yarnLock(text) {
    const out = [];
    for (const block of text.split(/\r?\n(?=\S)/)) {
        const [header, ...rest] = block.split(/\r?\n/);
        if (!header || header.startsWith('#') || header.startsWith('__metadata'))
            continue;
        const field = (k) => rest.map((l) => YARN_FIELD[k].exec(l)?.[1]).find(Boolean);
        const version = field('version');
        const source = field('resolution') ?? field('resolved') ?? '';
        const spec = header.replace(/^"|":?$|:$/g, '').split(/",?\s*"?|,\s*/)[0];
        if (/@(?:workspace|link|portal|file|patch|exec):/.test(source || spec))
            continue;
        const gh = githubOf(source) ?? (/@(?:github:|git\+|https:)/.test(spec) ? githubOf(spec) : undefined);
        if (gh) {
            out.push(gh);
            continue;
        }
        // alias@npm:real@^1 -> real. a plain name@npm:1.2.3 has a version after npm:, not a name.
        const real = /@npm:((?:@[^@/]+\/)?[^@]+)@/.exec(source.includes('@npm:') ? source : spec)?.[1];
        const name = real ?? spec.slice(0, spec.indexOf('@', 1));
        if (name && version)
            out.push(npmInput(name, version));
    }
    return defined(out);
}
// keys under `packages:` look like /lodash/4.17.21 (v5), /lodash@4.17.21 (v6) or lodash@4.17.21 (v9),
// with an optional peer suffix: (react@18.2.0) or _react@18.2.0
function pnpmLock(text) {
    const out = [];
    // v5 keys are /name/version, and the peer suffix after _ can hold an @ of its own
    const v5 = Number(/^lockfileVersion:\s*['"]?(\d+)/m.exec(text)?.[1] ?? 9) < 6;
    let inPackages = false;
    for (const line of text.split(/\r?\n/)) {
        if (/^\S/.test(line))
            inPackages = /^packages:\s*$/.test(line);
        if (!inPackages)
            continue;
        const key = /^ {2}['"]?([^'":\s][^'"]*?)['"]?:\s*$/.exec(line)?.[1];
        if (!key)
            continue;
        const gh = /github\.com|codeload/.test(key) ? githubOf(key) : undefined;
        if (gh) {
            out.push(gh);
            continue;
        }
        const bare = key.replace(/^\//, '').replace(/\(.*$/, '');
        const cut = v5 ? bare.lastIndexOf('/') : bare.lastIndexOf('@');
        if (cut <= 0)
            continue;
        out.push(npmInput(bare.slice(0, cut), bare.slice(cut + 1).replace(/_.*$/, '')));
    }
    return defined(out);
}
// bun.lock is jsonc: "packages": { "name": ["name@1.2.3", "", {...}, "sha512-..."] }
function bunLock(text) {
    const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1'));
    return defined(Object.values(lock.packages ?? {}).map((entry) => {
        const spec = typeof entry[0] === 'string' ? entry[0] : '';
        const at = spec.lastIndexOf('@');
        if (at <= 0)
            return undefined;
        const version = spec.slice(at + 1);
        return version.startsWith('github:') ? githubOf(`github.com/${version.slice(7)}`) : npmInput(spec.slice(0, at), version);
    }));
}
// --- rust, python
function cargoLock(text) {
    return defined(tomlArray(text, 'package').map((p) => {
        const name = tomlString(p.get('name'));
        const version = tomlString(p.get('version'));
        const source = tomlString(p.get('source')) ?? '';
        if (!name || !version)
            return undefined;
        if (source.startsWith('git+'))
            return githubOf(source);
        // no source = a crate in this workspace
        return /^(?:registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)$/.test(source) ? `cargo:${name}@${version}` : undefined;
    }));
}
function poetryLock(text) {
    return defined(tomlArray(text, 'package').map((p) => {
        const name = tomlString(p.get('name'));
        const version = tomlString(p.get('version'));
        const type = tomlString(p.get('source.type'));
        if (!name || !version)
            return undefined;
        if (type === 'git')
            return githubOf(tomlString(p.get('source.url')));
        return type ? undefined : `pypi:${name}==${version}`; // legacy (private index), directory, file, url
    }));
}
function uvLock(text) {
    return defined(tomlArray(text, 'package').map((p) => {
        const name = tomlString(p.get('name'));
        const version = tomlString(p.get('version'));
        const source = p.get('source') ?? '';
        if (!name || !version)
            return undefined;
        if (/\bgit\s*=/.test(source))
            return githubOf(tomlString(source.slice(source.indexOf('git'))));
        return /\bregistry\s*=\s*"https:\/\/pypi\.org\/simple\/?"/.test(source) ? `pypi:${name}==${version}` : undefined;
    }));
}
function pipfileLock(text) {
    const lock = JSON.parse(text);
    return defined([lock.default, lock.develop].flatMap((group) => Object.entries(group ?? {}).map(([name, e]) => {
        if (e.git)
            return githubOf(e.git);
        if (e.path || (e.index && e.index !== 'pypi'))
            return undefined;
        const v = /^==\s*([^,\s]+)$/.exec(e.version ?? '')?.[1];
        return v ? `pypi:${name}==${v}` : undefined;
    })));
}
// --- .net, java
// { "dependencies": { "net8.0": { "Newtonsoft.Json": { "type": "Direct", "resolved": "13.0.3" } } } }
function nugetLock(text) {
    const lock = JSON.parse(text);
    return defined(Object.values(lock.dependencies ?? {}).flatMap((framework) => Object.entries(framework).map(([id, e]) => (e.type !== 'Project' && e.resolved && /^[\w.-]+$/.test(e.resolved) ? `nuget:${id}@${e.resolved}` : undefined))));
}
// com.google.guava:guava:33.0.0-jre=compileClasspath,runtimeClasspath
function gradleLock(text) {
    return defined(text.split(/\r?\n/).map((l) => /^([\w.-]+):([\w.-]+):([\w.+-]+)=/.exec(l.trim())).map((m) => (m ? `maven:${m[1]}:${m[2]}@${m[3]}` : undefined)));
}
