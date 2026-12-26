// works out what a shell command would download (installs, clones, and install scripts it runs).
// anything it doesn't recognise is left alone, never blocked.
import { CLEAN_INSTALL_COMMANDS, INSTALL_COMMANDS, installSpecs, specToInput } from './npm-args.js';
// (powershell's `& npm i x` works too, since `&` already splits commands)
const PREFIXES = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PYTHONS = new Set(['python', 'python3', 'py']);
/** what `trueorigin <tool> ...` can wrap: everything below except install-package, a powershell cmdlet */
export const INSTALLERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'pnpx', 'pip', 'pip3', 'pipx', 'uv', 'poetry', 'pdm', 'cargo', 'dotnet', 'nuget', 'git', 'gh', ...PYTHONS]);
export function installTargets(line, dialect = 'bash') {
    return merge(splitCommands(line, dialect).map(stripPrefixes));
}
/** same, for one command that's already split into words */
export const commandTargets = (argv) => merge([stripPrefixes(argv)]);
function merge(commands) {
    const t = { inputs: [], readsPackageJson: false, requirementFiles: [] };
    collect(commands, t, false);
    return { inputs: [...new Set(t.inputs)], readsPackageJson: t.readsPackageJson, requirementFiles: [...new Set(t.requirementFiles)] };
}
// install scripts: curl ... | sh, irm ... | iex, bash <(curl ...), sh -c "$(curl ...)"
const FETCHERS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
const SHELLS = new Map([
    ...['sh', 'bash', 'zsh', 'dash', 'ksh'].map((s) => [s, 'bash']),
    ...['iex', 'invoke-expression', 'pwsh', 'powershell'].map((s) => [s, 'powershell']),
]);
const SCRIPT_FLAGS = new Set(['-c', '-command', '/c']);
function collect(commands, t, inShell) {
    // a shell anywhere in the line may be running what was fetched, so the fetched url counts
    const runs = inShell || commands.some(([tool]) => SHELLS.has(tool ?? ''));
    for (const argv of commands) {
        const tool = argv[0] ?? '';
        const shell = SHELLS.get(tool);
        const at = shell ? argv.findIndex((a, i) => i > 0 && SCRIPT_FLAGS.has(a.toLowerCase())) : -1;
        const script = at > 0 ? argv[at + 1] : undefined;
        if (shell && script)
            collect(splitCommands(script, shell).map(stripPrefixes), t, true);
        else if (runs && FETCHERS.has(tool))
            t.inputs.push(...argv.slice(1).flatMap(scriptSource));
        else {
            const found = targetsOf(argv, t.requirementFiles);
            if (found === 'package.json')
                t.readsPackageJson = true;
            else
                t.inputs.push(...found);
        }
    }
}
/** a script url -> what to check: the repo for github-hosted scripts, the site for the rest */
function scriptSource(arg) {
    if (!/^https?:\/\//i.test(arg))
        return [];
    const gh = /^https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/([\w.-]+)\/([\w.-]+)/i.exec(arg);
    if (gh)
        return [`https://github.com/${gh[1]}/${gh[2]}`];
    try {
        return [new URL(arg).origin];
    }
    catch {
        return [];
    }
}
// splits a command line into simple commands: quotes, escapes, ; && || | & newlines, parens
// and redirections. not a real shell parser ($(...) etc stay plain words), but that's
// enough to spot installs. powershell escapes with a backtick, and a backslash there is
// just a path separator (C:\Program Files\...).
export function splitCommands(line, dialect = 'bash') {
    const esc = dialect === 'powershell' ? '`' : '\\';
    const out = [];
    let argv = [];
    let word = '';
    let inWord = false;
    let quote = null;
    let dropNext = false; // the next word is a redirection target, not an argument
    const endWord = () => {
        if (inWord && !dropNext)
            argv.push(word);
        else if (inWord)
            dropNext = false;
        word = '';
        inWord = false;
    };
    const endCommand = () => {
        endWord();
        dropNext = false;
        if (argv.length)
            out.push(argv);
        argv = [];
    };
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            else if (ch === esc && quote === '"' && i + 1 < line.length)
                word += line[++i];
            else
                word += ch;
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
            inWord = true;
        }
        else if (ch === esc && i + 1 < line.length) {
            word += line[++i];
            inWord = true;
        }
        else if (ch === ' ' || ch === '\t') {
            endWord();
        }
        else if (ch === '>' || ch === '<') {
            // redirections aren't arguments: drop the stream in front (2>, powershell's *>) and the
            // target after (> log.txt, 2>/dev/null, 2>$null). 2>&1 style duplications have no target.
            if (inWord && /^(?:\d+|\*)$/.test(word)) {
                word = '';
                inWord = false;
            }
            else
                endWord();
            while ('<>|'.includes(line[i + 1] ?? ' '))
                i++;
            if (line[i + 1] === '&') {
                i++;
                while (/[\d-]/.test(line[i + 1] ?? ' '))
                    i++;
            }
            else
                dropNext = true;
        }
        else if (';|&\n()'.includes(ch)) {
            endCommand();
        }
        else {
            word += ch;
            inWord = true;
        }
    }
    endCommand();
    return out;
}
function stripPrefixes(argv) {
    let i = 0;
    while (i < argv.length && (PREFIXES.has(argv[i]) || ENV_ASSIGN.test(argv[i])))
        i++;
    const rest = argv.slice(i);
    if (rest[0])
        rest[0] = toolName(rest[0]);
    return rest;
}
/** /usr/bin/npm, npm.cmd, pip3.exe -> npm, npm, pip3 */
export const toolName = (argv0) => argv0.split(/[\\/]/).pop().replace(/\.(?:cmd|exe|bat)$/i, '').toLowerCase();
function targetsOf(argv, reqs) {
    const [tool, sub, ...rest] = argv;
    if (!tool)
        return [];
    switch (tool) {
        case 'npm':
            if (CLEAN_INSTALL_COMMANDS.has(sub ?? ''))
                return 'package.json';
            return INSTALL_COMMANDS.has(sub ?? '') ? npmSpecs(rest) : [];
        case 'pnpm':
            if (sub === 'dlx')
                return npxTarget(rest);
            return sub === 'add' || sub === 'install' || sub === 'i' ? npmSpecs(rest) : [];
        case 'yarn':
            if (sub === undefined || sub === 'install')
                return 'package.json';
            if (sub === 'dlx')
                return npxTarget(rest);
            if (sub === 'global' && rest[0] === 'add')
                return npmSpecs(rest.slice(1));
            return sub === 'add' ? npmSpecs(rest) : [];
        case 'bun':
            return ['add', 'a', 'install', 'i'].includes(sub ?? '') ? npmSpecs(rest) : [];
        case 'npx':
        case 'bunx':
        case 'pnpx':
            return npxTarget(argv.slice(1));
        case 'pip':
        case 'pip3':
        case 'pipx':
            return sub === 'install' ? pipSpecs(rest, reqs) : [];
        case 'uv':
            if (sub === 'pip' && rest[0] === 'install')
                return pipSpecs(rest.slice(1), reqs);
            return sub === 'add' ? pipSpecs(rest, reqs) : [];
        case 'poetry':
        case 'pdm':
            return sub === 'add' ? pipSpecs(rest, []) : [];
        case 'cargo':
            return sub === 'add' || sub === 'install' ? cargoSpecs(rest) : [];
        case 'dotnet':
            return sub === 'add' ? dotnetAdd(rest) : [];
        case 'nuget':
            return sub === 'install' ? nugetInstall(rest) : [];
        case 'install-package': // visual studio's package manager console
            return nugetInstall(argv.slice(1));
        case 'git':
            return sub === 'clone' ? cloneTarget(rest) : [];
        case 'gh':
            return sub === 'repo' && rest[0] === 'clone' && rest[1] ? [rest[1].includes('github.com') ? rest[1] : `github:${rest[1]}`] : [];
        default:
            // python -m pip install ...
            if (PYTHONS.has(tool) && sub === '-m' && (rest[0] === 'pip' || rest[0] === 'pip3'))
                return targetsOf(['pip', ...rest.slice(1)], reqs);
            return [];
    }
}
function npmSpecs(args) {
    const specs = installSpecs(args);
    return specs.length ? specs.map(specToInput).filter((x) => !!x) : 'package.json';
}
// npx [flags] <pkg> [args]. -p/--package names the package explicitly.
const NPX_VALUE_FLAGS = new Set(['-c', '--call']);
function npxTarget(args) {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-p' || a === '--package')
            return specOrNone(args[i + 1]);
        if (a.startsWith('--package='))
            return specOrNone(a.slice('--package='.length));
        if (NPX_VALUE_FLAGS.has(a))
            return [];
        if (a.startsWith('-'))
            continue;
        return specOrNone(a);
    }
    return [];
}
const specOrNone = (s) => (s && specToInput(s) ? [specToInput(s)] : []);
const PIP_VALUE_FLAGS = new Set([
    '-c', '--constraint', '-e', '--editable', '-i', '--index-url', '--extra-index-url',
    '-t', '--target', '--prefix', '--root', '-f', '--find-links', '--python', '--group', '--extra', '-G', '--optional', '--source',
]);
/** `reqs` collects -r files, which the caller reads (it knows the working directory) */
function pipSpecs(args, reqs) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        const req = a === '-r' || a === '--requirement' ? args[++i] : /^(?:--requirement=|-r)(.+)$/.exec(a)?.[1];
        if (req) {
            reqs.push(req);
            continue;
        }
        if (a.startsWith('-')) {
            if (PIP_VALUE_FLAGS.has(a))
                i++;
            continue;
        }
        const input = pipSpecToInput(a);
        if (input)
            out.push(input);
    }
    return out;
}
const PEP508 = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:==\s*([0-9][^\s,;*]*)|[<>=!~].*)?$/;
/** requests, requests==2.31.0, requests[socks]>=2, git+https://github.com/x/y -> trueorigin input */
export function pipSpecToInput(spec) {
    const s = spec.trim();
    if (/github\.com[:/]/i.test(s))
        return s.replace(/^git\+/, '').replace(/@[^/]*$/, '');
    if (/[\\/]|^\.|\.(?:whl|zip|tar\.gz|tgz)$/i.test(s))
        return undefined; // local paths, archives, other urls
    const m = PEP508.exec(s);
    if (!m)
        return undefined;
    return m[2] ? `pypi:${m[1]}==${m[2]}` : `pypi:${m[1]}`;
}
const CARGO_VALUE_FLAGS = new Set([
    '--path', '--branch', '--tag', '--rev', '-p', '--package', '-F', '--features', '--rename', '--registry', '--version', '--target', '--root', '--index',
]);
function cargoSpecs(args) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--git') {
            const url = args[++i];
            if (url && /github\.com[:/]/i.test(url))
                out.push(url);
            continue;
        }
        if (a.startsWith('-')) {
            if (CARGO_VALUE_FLAGS.has(a))
                i++;
            continue;
        }
        // serde@1.0.200 is a requirement, not a pin; only pass full x.y.z versions on, so
        // a req like "1.0" isn't mistaken for a missing version
        const [name, ver] = a.split('@');
        if (!name || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name))
            continue;
        const exact = ver?.replace(/^=/, '');
        out.push(exact && /^\d+\.\d+\.\d+$/.test(exact) ? `cargo:${name}@${exact}` : `cargo:${name}`);
    }
    return out;
}
const NUGET_ID = /^\w[\w.-]{0,99}$/;
const nugetInput = (id, version) => id && NUGET_ID.test(id) ? (version && /^\w[\w.-]*$/.test(version) ? `nuget:${id}@${version}` : `nuget:${id}`) : undefined;
const valueOf = (args, ...flags) => {
    const i = args.findIndex((a) => flags.includes(a.toLowerCase()));
    return i >= 0 ? args[i + 1] : undefined;
};
// dotnet add [<project>] package <id> [-v|--version <version>]
function dotnetAdd(args) {
    const at = args.indexOf('package');
    const input = at >= 0 ? nugetInput(args[at + 1], valueOf(args, '-v', '--version')) : undefined;
    return input ? [input] : [];
}
// nuget install <id> [-Version <version>], Install-Package <id> [-Version <version>]
function nugetInstall(args) {
    const input = nugetInput(args.find((a) => !a.startsWith('-')), valueOf(args, '-version'));
    return input ? [input] : [];
}
const GIT_VALUE_FLAGS = new Set([
    '-b', '--branch', '--depth', '-o', '--origin', '--reference', '--separate-git-dir', '-c', '--config', '--filter',
    '-j', '--jobs', '--template', '-u', '--upload-pack', '--shallow-since', '--shallow-exclude',
]);
// TODO: other forges (gitlab, codeberg) once we can check them
function cloneTarget(args) {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('-')) {
            if (GIT_VALUE_FLAGS.has(a))
                i++;
            continue;
        }
        return /github\.com[:/]/i.test(a) ? [a] : [];
    }
    return [];
}
