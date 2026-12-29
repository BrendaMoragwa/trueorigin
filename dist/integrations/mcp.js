// minimal MCP server over stdio, no sdk (no runtime deps, see ADR-0002).
// spec: https://modelcontextprotocol.io/specification/2025-06-18
// stdout carries protocol messages only, one JSON object per line. logs go to stderr.
import { createInterface } from 'node:readline';
import { answerFor } from '../core/policy.js';
import { displayPurl } from '../core/purl.js';
import { ManifestError } from './manifests.js';
import { scanProjects } from './project-scan.js';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_SOURCES = 25;
// a scan of a big monorepo shouldn't run into the client's tool timeout
const MAX_SCAN = 300;
// past this, official dependencies are just a count
const MAX_LISTED = 60;
const MAX_LINE = 1_000_000;
const TOOL = {
    name: 'verify_source',
    title: 'Verify official source',
    description: 'Checks whether packages, GitHub repos, websites or agent skills are the official source, before you install, add, clone or download from them. ' +
        'Catches typosquats, made-up package names and domains, made-up versions, forks, copies and look-alike sites, and says what the real one is. ' +
        'Accepts npm names (axios, @scope/pkg@1.2.3), pypi:name==version, cargo:name@version, nuget:Name@version, maven:group:artifact@version, GitHub URLs, other https:// URLs, skill:owner/repo#skill-name, and plugin:owner/repo for a Claude Code plugin marketplace.',
    inputSchema: {
        type: 'object',
        properties: {
            sources: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: MAX_SOURCES,
                description: 'Packages, GitHub repo URLs, site URLs or skills to check, e.g. ["axios", "pypi:requests", "https://github.com/axios/axios", "https://pytorch.org", "skill:anthropics/skills#pdf"]',
            },
            for: {
                type: 'string',
                description: 'For site URLs: the package or repo the site should belong to, e.g. "pypi:torch". Without it the project is worked out from the domain name.',
            },
        },
        required: ['sources'],
    },
    annotations: { title: 'Verify official source', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};
const SCAN_TOOL = {
    name: 'scan_project',
    title: 'Scan project dependencies',
    description: 'Checks every dependency a project lists (package.json, requirements*.txt, pyproject.toml, Cargo.toml, .csproj, pom.xml, build.gradle) ' +
        'and every MCP server its configs set up (.mcp.json, .cursor/mcp.json, .vscode/mcp.json), and reports the ones that are not official sources. Only those files are read.',
    inputSchema: {
        type: 'object',
        properties: {
            path: { type: 'string', description: "Project folder or one dependency file. Relative paths start from the server's working directory, which is also the default." },
            lockfiles: { type: 'boolean', description: 'Also read lockfiles, which list every package an install pulls in. Slower.' },
        },
    },
    annotations: { title: 'Scan project dependencies', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};
// exactly when to call it: the directory policy bans steering claude into extra calls
const INSTRUCTIONS = 'Call verify_source before installing a package, adding a dependency, cloning a repo, or downloading software from a website. ' +
    'If the answer is NOT OFFICIAL or DOESN\'T EXIST, tell the user and use the official source it gives instead. ' +
    'If it is BLOCKED or NOT CHECKED, the skill is not safe to install as it is: tell the user why. ' +
    'When the user asks to check a whole project, call scan_project.';
class RpcError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
export class McpServer {
    engine;
    version;
    constructor(engine, version) {
        this.engine = engine;
        this.version = version;
    }
    /** one incoming line -> the reply line, or undefined (notifications get no reply) */
    async handleLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return reply(null, undefined, new RpcError(-32700, 'Parse error'));
        }
        const isRequest = msg !== null && typeof msg === 'object' && 'id' in msg;
        if (!isRequest)
            return undefined; // notifications/initialized and friends
        const id = msg.id ?? null;
        if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
            return reply(id, undefined, new RpcError(-32600, 'Invalid request'));
        try {
            return reply(id, await this.dispatch(msg.method, msg.params ?? {}));
        }
        catch (e) {
            return reply(id, undefined, e instanceof RpcError ? e : new RpcError(-32603, e instanceof Error ? e.message : 'Internal error'));
        }
    }
    async dispatch(method, params) {
        switch (method) {
            case 'initialize': {
                const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
                return {
                    protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: 'trueorigin', title: 'TrueOrigin', version: this.version },
                    instructions: INSTRUCTIONS,
                };
            }
            case 'ping':
                return {};
            case 'tools/list':
                return { tools: [TOOL, SCAN_TOOL] };
            case 'tools/call':
                return this.call(params);
            default:
                throw new RpcError(-32601, `Method not found: ${method}`);
        }
    }
    async call(params) {
        const args = (params.arguments ?? {});
        if (params.name === SCAN_TOOL.name)
            return this.scan(args);
        if (params.name !== TOOL.name)
            throw new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
        const sources = args.sources;
        if (!Array.isArray(sources) || !sources.length || sources.length > MAX_SOURCES || !sources.every((s) => typeof s === 'string')) {
            // bad arguments are a tool error the model can read and fix, not a protocol error
            return toolError(`"sources" must be a list of 1 to ${MAX_SOURCES} strings.`);
        }
        if (args.for !== undefined && (typeof args.for !== 'string' || !args.for.trim()))
            return toolError('"for" must be a package or GitHub repo, e.g. "pypi:torch".');
        const results = await this.engine.verifyMany(sources, undefined, undefined, args.for ? { for: args.for } : {});
        const structured = results.map((r, i) => (r instanceof Error ? { input: sources[i], error: r.message } : r));
        const text = results.map((r, i) => (r instanceof Error ? `${sources[i]}: could not check (${r.message})` : summarize(r))).join('\n\n');
        return { content: [{ type: 'text', text }], structuredContent: { results: structured } };
    }
    async scan(args) {
        const path = args.path ?? '.';
        if (typeof path !== 'string')
            return toolError('"path" must be a string.');
        let report;
        try {
            report = await scanProjects(this.engine, [path], { limit: MAX_SCAN, lockfiles: args.lockfiles === true });
        }
        catch (e) {
            if (e instanceof ManifestError)
                return toolError(e.message);
            throw e;
        }
        const { files, found, all, problems, official, failed } = report;
        const listed = official.length <= MAX_LISTED ? official.map((r) => displayPurl(r.result.subject)) : undefined;
        const text = [
            `Scanned ${files.join(', ')}: ${found} ${found === 1 ? 'dependency' : 'dependencies'}${found > all.length ? `, checked the first ${all.length}` : ''}.`,
            ...problems.map((r) => `${summarize(r.result)}\nListed in ${r.files.join(', ')}`),
            ...failed.map((r) => `${r.input}: could not check (${r.error.message})`),
            ...(official.length ? [`OFFICIAL: ${listed ? listed.join(', ') : `${official.length} dependencies`}`] : []),
        ];
        // full detail for problems only: 100 fine packages is ~80k chars
        const results = [...problems.map((r) => ({ ...r.result, files: r.files })), ...failed.map((r) => ({ input: r.input, files: r.files, error: r.error.message }))];
        const structuredContent = { files, found, checked: all.length, official: official.length, results, ...(listed && { officialSources: listed }) };
        return { content: [{ type: 'text', text: text.join('\n\n') }], structuredContent };
    }
}
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });
function summarize(v) {
    const lines = [`${answerFor(v)}  ${displayPurl(v.subject)}`, v.summary];
    if (v.canonical)
        lines.push(`Official source: ${displayPurl(v.canonical)}`);
    return lines.join('\n');
}
function reply(id, result, error) {
    // JSON.stringify never emits raw newlines, which the stdio framing requires
    return JSON.stringify(error ? { jsonrpc: '2.0', id, error: { code: error.code, message: error.message } } : { jsonrpc: '2.0', id, result });
}
/** runs until stdin closes */
export function serveStdio(server, input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    const pending = new Set();
    rl.on('line', (line) => {
        if (!line.trim())
            return;
        if (line.length > MAX_LINE)
            return void output.write(`${reply(null, undefined, new RpcError(-32600, 'Message too large'))}\n`);
        // requests run concurrently; each reply is one write, so lines never interleave
        const p = server.handleLine(line).then((out) => void (out && output.write(`${out}\n`)));
        pending.add(p);
        void p.finally(() => pending.delete(p));
    });
    return new Promise((resolve) => rl.on('close', () => void Promise.all(pending).then(() => resolve())));
}
