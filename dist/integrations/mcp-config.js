// the files agents keep their mcp servers in: .mcp.json (claude code, cursor, windsurf), a vs code
// mcp.json ("servers"), claude desktop's claude_desktop_config.json. each server is a command that
// runs a package, or a url. the package or the site is what gets checked; a server run from a local
// file, a docker image or a python module is nothing we can look up, and is left alone.
import { parseSubject } from '../core/subject.js';
import { mcpServerInputs } from './commands.js';
/** check inputs for every server a config file lists. not json, or no servers: none */
export function mcpServersIn(text) {
    let json;
    try {
        json = JSON.parse(text);
    }
    catch {
        return [];
    }
    const servers = record(json, 'mcpServers') ?? record(json, 'servers');
    if (!servers)
        return [];
    const inputs = Object.values(servers).flatMap((s) => (s && typeof s === 'object' ? mcpServerInputs(s) : []));
    // a server on localhost or a file:// url parses to nothing checkable; those drop here rather than as errors in a scan
    return [...new Set(inputs.filter(checkable))];
}
function record(json, key) {
    const v = json && typeof json === 'object' ? json[key] : undefined;
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
}
function checkable(input) {
    try {
        parseSubject(input);
        return true;
    }
    catch {
        return false;
    }
}
