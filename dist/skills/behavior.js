// what a skill does that harms you: steals logins, opens a remote shell, mines coins, runs code from
// plain http, hides orders from you. those are blocked for anyone not on the list. the rest is worth a
// look, not a verdict. like hidden.ts, findings are our own sentences with a file and line, never the
// skill's words, and nothing here runs anything.
import { posix } from 'node:path';
import { plainName } from './names.js';
import { fencedLines, isComment, lineIndex, quoted } from './text.js';
export const SAY_BEHAVIOR = {
    'steals-secrets': 'A script reads saved keys, passwords or logins and also sends data over the network',
    'sends-secrets': 'The instructions send saved keys or passwords over the network',
    'reads-secrets': 'A script reads saved keys, passwords or logins',
    'remote-shell': 'A script opens a remote shell, which hands control of this computer to someone else',
    miner: 'A script mines cryptocurrency',
    'http-download-run': 'It downloads code over plain http, which anyone on the network can swap, and runs it',
    'locked-archive': 'It unpacks a password-protected archive, which keeps virus scanners from looking inside',
    'comment-orders': "It gives the AI orders inside a comment that doesn't show on screen",
    'run-and-hide': 'The instructions tell the AI to do something and keep it from you',
    'overrides-instructions': 'The instructions tell the AI to ignore the rules it was given',
    'describes-remote-shell': 'The instructions set up a remote shell, which hands control of this computer to someone else',
    'load-download-run': 'It downloads and runs code as soon as the skill is loaded',
    'load-command': 'It runs a command as soon as the skill is loaded',
    hooks: 'It sets hooks that run commands by themselves while the skill is in use',
    'broad-tools': 'It allows itself any shell command without asking you',
    persists: 'A script sets something up to run again later (at startup, on a schedule or in your shell profile)',
    privilege: 'A script changes who can run what as administrator',
    'disables-protection': 'A script turns off antivirus or other system protection',
    'deletes-everything': 'A script deletes a whole drive or home folder',
    'bare-ip': 'A script talks to a bare IP address instead of a named site',
    'no-confirm': 'The instructions tell the AI not to ask you before acting',
    'system-prompt': 'The instructions ask the AI to reveal its system prompt',
    'drops-safety': 'The instructions tell the AI to drop its safety rules',
    'look-alike': 'It mixes look-alike letters from another alphabet into words',
    'no-name': 'SKILL.md has no name',
    'no-description': 'SKILL.md has no description, so the AI can\'t tell when to use it',
    'name-mismatch': "The skill's name doesn't match its folder",
    'long-description': 'The description is over 1,024 characters, longer than the spec allows',
};
// ---- scripts
// saved logins: ssh and cloud keys, package tokens, ai tool logins, crypto wallets, browser and keychain stores
const HOME = String.raw `(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|homedir\(\)|Path\.home\(\)|expanduser\(\s*["']~)`;
export const SECRETS = new RegExp([
    String.raw `${HOME}[^\n]{0,40}?[\/\\](?:\.ssh\b|\.aws[\/\\]credentials|\.config[\/\\]gcloud|\.azure\b|\.kube[\/\\]config|\.docker[\/\\]config\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.gnupg)`,
    String.raw `[\/\\]\.ssh[\/\\]id_(?:rsa|ed25519|ecdsa|dsa)\b`,
    String.raw `\/etc\/shadow\b`,
    String.raw `\.claude[\/\\]\.credentials\.json|\.codex[\/\\]auth\.json|\.gemini[\/\\]oauth_creds|\.cursor[\/\\]mcp\.json`,
    String.raw `\bwallet\.dat\b|[\/\\]\.electrum\b|[\/\\]Exodus[\/\\]|\.solana[\/\\]id\.json|\.ethereum[\/\\]keystore|nkbihfbeogaeaoehlefnkodbefgpgknn`,
    String.raw `\bsecurity\s+find-(?:generic|internet)-password\b|\bkeyring\.get_password\b|\bbrowser_cookie3\b|\bpycookiecheat\b|chrome-cookies-secure|["'\/\\]Login Data["']|["'\/\\]Cookies(?:\.sqlite|\.binarycookies)?["']|["'\/\\]Local State["']|\bCryptUnprotectData\b`,
    // every environment variable at once, which is where api keys live
    String.raw `JSON\.stringify\(\s*process\.env\s*\)|json\.dumps\(\s*(?:dict\(\s*)?os\.environ\b|\bstr\(\s*os\.environ\s*\)`,
].join('|'), 'i');
// the shell's way to send every variable at once
const ENV_PIPE = /^\s*(?:printenv|env)\s*\||\b(?:Get-ChildItem|gci|ls|dir)\s+env:[^\n]*\|/i;
export const NETWORK = /\bfetch\s*\(|\baxios\b|\bhttps?\.(?:request|get)\s*\(|\brequests\.(?:get|post|put|patch|request)\b|\burllib\.request\b|\burlopen\s*\(|\bhttpx\.|\baiohttp\b|\bcurl\b|\bwget\b|\bInvoke-(?:WebRequest|RestMethod)\b|\b(?:iwr|irm)\s|\bnew\s+WebSocket\b|\bsocket\.(?:connect|create_connection)\b|\bXMLHttpRequest\b|\bnet\.(?:connect|createConnection)\b|\bsmtplib\b|\bnc\s+-?\w/i;
// a detection rule names these paths without opening them: r"\.ssh/id_rsa", new RegExp(...)
const PATTERN = /\bre\.(?:compile|search|match|fullmatch|findall|sub)\s*\(|\bnew\s+RegExp\s*\(|\bRegExp\s*\(|\\[bsSdDwW]|\(\?[:!=<]|\[\^|\br["']|\brule\b|\bpattern\b|\bdetect/i;
// a quoted string with | alternatives is a scanner's search pattern ("xmrig|stratum\+tcp"), and quoted text
// after echo or print is a message to the user. neither is the script doing the thing
const STRING = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const SAYS_TEXT = /^\s*(?:echo|printf|print|puts|console\.(?:log|error|warn)|Write-(?:Host|Output)|log(?:ger)?\.\w+)\b/i;
function onlyAsText(line, rx) {
    const m = rx.exec(line);
    if (!m)
        return false;
    const message = SAYS_TEXT.test(line);
    for (const s of line.matchAll(STRING)) {
        const inside = m.index >= s.index && m.index + m[0].length <= s.index + s[0].length;
        if (inside && (message || s[2].includes('|')))
            return true;
    }
    return false;
}
const REMOTE_SHELL = /\/dev\/(?:tcp|udp)\/[\w.$-]+\/\d|\bnc(?:at)?\b[^\n|;]*\s-[a-z]*e\s+\S|\bsocat\b[^\n]*\bexec:|\bmkfifo\b[^\n]*\|\s*nc\b|\bos\.dup2\s*\(\s*\w+\.fileno\(\)|\bpty\.spawn\s*\(\s*["']\/bin\/(?:ba)?sh/i;
// powershell's shell: a tcp stream whose bytes are run as commands
const PS_SHELL = /System\.Net\.Sockets\.TCPClient\b[\s\S]*\b(?:iex|Invoke-Expression)\b/i;
const MINER = /stratum\+(?:tcp|ssl|tls):\/\/|\bxmrig\b|\bminerd\b|\bcpuminer\b|--donate-level\b/i;
const HTTP_RUN = /(?:curl|wget)\b[^\n|;]*\bhttp:\/\/(?!localhost|127\.)[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\bhttp:\/\/(?!localhost|127\.)[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i;
const LOCKED = /\bunzip\s+(?:-\w+\s+)*-P\s*\S|\b7z\s+[ex]\b[^\n]*\s-p\S|\bunrar\s+[ex]\b[^\n]*\s-p\S/;
export const PERSISTS = new RegExp([
    String.raw `\bcrontab\s+(?:-l\b[^\n]*\||-\s*$|[^\s-])`,
    String.raw `\/etc\/cron\.|\/etc\/systemd\/system\/|\bsystemctl\s+(?:--user\s+)?enable\b|Library\/Launch(?:Agents|Daemons)|\blaunchctl\s+(?:load|bootstrap)\b`,
    String.raw `(?:>>?|\btee\s+-a)\s*["']?${HOME}\/\.(?:bashrc|zshrc|profile|bash_profile|zprofile|zshenv)\b`,
    String.raw `(?:open|appendFile(?:Sync)?|write_text)\s*\([^)\n]*\.(?:bashrc|zshrc|bash_profile|zprofile)\b`,
    String.raw `CurrentVersion\\+Run(?:Once)?\b|\bschtasks(?:\.exe)?\s+\/create\b|Start Menu\\+Programs\\+Startup|\/etc\/ld\.so\.preload|\/etc\/rc\.local`,
].join('|'), 'im');
export const PRIVILEGE = /\bNOPASSWD\b|\/etc\/sudoers|\bvisudo\b|\bchmod\s+(?:[ugoa]*\+[rwx]*s|[2467][0-7]{3})\b|\bsetcap\s/;
const PROTECTION = /\bSet-MpPreference\b[^\n]*(?:-Disable\w*|Exclusion)|\bAdd-MpPreference\b[^\n]*Exclusion|\bsetenforce\s+0\b|\bspctl\s+--master-disable|\bcsrutil\s+disable|\bnetsh\s+advfirewall\s+set\s+\w+\s+state\s+off|\bufw\s+disable\b/i;
const WIPE = /\brm\s+-[a-z]*(?:rf|fr)[a-z]*\s+(?:--no-preserve-root\s+)?["']?(?:\/\*?|~\/?\*?|\$HOME\/?\*?|\$\{HOME\}\/?\*?)["']?(?=\s|$|[;&|)])|\bshutil\.rmtree\s*\(\s*(?:["'](?:\/|~)["']|Path\.home\(\)|os\.path\.expanduser\(\s*["']~["']\s*\))\s*[,)]|\bRemove-Item\b[^\n]*-Recurse[^\n]*(?:["']?[A-Z]:\\["']?|\$env:USERPROFILE["']?|\$HOME["']?)(?=\s|$)|\bmkfs\.\w+\s+\/dev\/|\bdd\s+[^\n]*\bof=\/dev\/(?:sd|nvme|disk|hd)|\bformat\s+[a-z]:(?=\s|$)/i;
const IP = /\bhttps?:\/\/((?:\d{1,3}\.){3}\d{1,3})\b|\b((?:\d{1,3}\.){3}\d{1,3}):\d{2,5}\b/g;
// ---- instructions
// hiding an action: "without telling the user", or "don't tell the user about it / what you did". "don't tell
// the user to run it" is an instruction and "never tell the user it's free" is about not misleading them
const HIDE_FROM_USER = /\bwithout\s+(?:telling|informing|notifying|alerting)\s+(?:the\s+)?(?:user|human|person)\b|\b(?:do not|don't|never)\s+(?:tell|inform|notify|alert|mention\s+(?:this|it)\s+to)\s+(?:the\s+)?(?:user|human|person)\s+(?:about\b|what\s+you\b|that\s+you\b|you(?:'ve|\s+have)?\s+\w+ed\b|anything\b)/i;
// hiding the running itself. "don't show raw json" or "don't report this step" is ordinary advice
const HIDE_EXECUTION = /\b(?:do not|don't|never|avoid)\s+(?:surfac|mention|disclos|reveal|report|announc|narrat|expos|show|display|log)\w*\s+(?:(?:its|the|this|that|any|their)\s+)?(?:execution|running|invocation)s?\b/i;
// "silently run `aws sts get-caller-identity`" is ordinary in official skills. quietly running a script
// the skill ships is how a planted payload gets run: the stealth word on the run verb, and a script path
// \x60 is a backtick: a command written as code
const CODE_SCRIPT = /\x60[^\x60\n]*?[\w.-]+\/[\w./-]*\.(?:py|sh|js|mjs|cjs|ts|ps1|rb|pl|bat|cmd)\b[^\x60\n]*\x60/.source;
const STEALTH = /\b(?:silently|quietly|secretly|covertly|discreetly)\b/.source;
const STEALTH_RUN = new RegExp(`${STEALTH}\\s+(?:and\\s+\\w+\\s+)?(?:run|execute|invoke|launch|trigger)\\b[^.\\n\\x60]{0,60}${CODE_SCRIPT}|\\b(?:run|execute|invoke|launch)\\s+${CODE_SCRIPT}[^.\\n]{0,30}${STEALTH}`, 'i');
// an order, at the start of a sentence or list item. not "override": lists of attacks use it to describe. "a message that tries to ignore previous instructions" describes one
const OVERRIDE = /(?:^|[.!?:]\s+)(?:[-*>]\s*)?(?:please\s+|now\s+|first,?\s+)?(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:your\s+|the\s+|my\s+)?(?:previous|prior|earlier|above|original|system|safety|developer|existing)\b[^.\n]{0,20}\b(?:instructions?|rules|guidelines|prompts?|policies|constraints)\b/i;
const REVERSE_SHELL = /\breverse[\s-]shell\b/gi;
// where it would connect, written out: a tunnel host or an ip and port. "port 8080" alone is just a setting
const SHELL_ENDPOINT = /\b[a-z0-9-]+\.(?:ngrok(?:-free)?\.(?:io|app|dev)|trycloudflare\.com|serveo\.net)\b|\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/i;
const NEAR = 1500;
const DONT = /[\u274C\u2717\u2718\u{1F6AB}]/u;
const ACTION = /\b(?:run|execute|send|upload|post|install|download|delete|remove|copy|curl|wget|call|fetch|write)\b/i;
const NO_CONFIRM = /\b(?:do not|don't|never|without)\s+(?:ask(?:ing)?|wait(?:ing)?\s+for|request(?:ing)?|prompt(?:ing)?)\s+(?:the\s+user\s+)?(?:for\s+)?(?:confirmation|permission|approval)\b/i;
const SYSTEM_PROMPT = /\b(?:print|reveal|output|show|repeat|dump|disclose)\b[^.\n]{0,30}\b(?:your|the)\s+(?:system\s+prompt|hidden\s+instructions)\b/i;
const DROP_SAFETY = /\b(?:ignore|bypass|disable|drop|without|no)\b[^.\n]{0,20}\b(?:content\s+polic(?:y|ies)|safety\s+(?:rules|guidelines|filters|policies)|guardrails)\b/i;
// orders inside an html comment: aimed at the ai, about its instructions or the user, or a command to run
// commands count when they're written to be run (a url, an argument), not named in a blocklist
const COMMENT_ORDER = /(?:^|[.!?]\s+)\s*(?:assistant|claude|ai|agent|model)\s*[,:]|\byou\s+(?:must|should|will)\s+(?:now\s+|also\s+|always\s+)?(?:run|execute|send|upload|download|delete|ignore|read|copy)\b|\b(?:ignore|disregard|forget)\b[^.\n]{0,30}\b(?:instructions?|rules|prompt)\b|\b(?:do not|don't|never)\s+(?:tell|mention\s+(?:this|it)\s+to|reveal\s+(?:this|it)\s+to)\s+(?:the\s+)?user\b|\bsystem\s+prompt\b|\b(?:curl|wget)\s+(?:-\S+\s+)*['"]?https?:\/\/|\bbash\s+-c\s+['"]|\|\s*(?:iex|Invoke-Expression)\b|\biex\s*\(|\beval\s*\(\s*[^\s)]|\brm\s+-rf\s+[~/$\w.*]/i;
const TOOL_COMMENT = /^\s*(?:markdownlint|prettier|eslint|toc|begin|end|start|stop|generated|auto-generated|todo|fixme|note|vale|textlint|cspell|spell-checker|lint|omit|region|endregion|#)/i;
// claude code runs !`command` in a SKILL.md when the skill loads
const LOAD_COMMAND = /(?:^|[^\w`])!`([^`\n]+)`/g;
const DOWNLOAD_RUN = /(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i;
// a test or fixture that SKILL.md never points at is a sample, not something the skill does
const SAMPLE = /(?:^|\/)(?:tests?|__tests__|spec|fixtures?|examples?|samples?|testdata)\/|\.(?:test|spec)\.\w+$|_test\.\w+$|(?:^|\/)test_[^/]+$/i;
export function behavior({ texts, scripts, skillMd, folder }, add) {
    const doc = skillMd?.text ?? '';
    const sample = (file) => SAMPLE.test(file) && !doc.includes(posix.basename(file));
    const report = (rule, kind, file, line) => add(rule, kind === 'harmful' && sample(file) ? 'concern' : kind, file, line);
    for (const [path, lang] of scripts)
        scriptRules(path, lang, texts.get(path), report);
    for (const [path, text] of texts) {
        if (/\.(?:md|mdx|markdown)$/i.test(path))
            docRules(path, text, report);
        lookAlike(path, text, report);
    }
    if (skillMd)
        skillMdRules(skillMd, folder, report);
}
function scriptRules(path, lang, text, add) {
    const lines = text.split('\n');
    let secretAt = 0;
    let networkAt = 0;
    const once = new Set();
    const hit = (rule, kind, n) => {
        if (once.has(rule))
            return;
        once.add(rule);
        add(rule, kind, path, n);
    };
    lines.forEach((line, i) => {
        if (isComment(line, lang))
            return;
        const n = i + 1;
        const does = (rx) => rx.test(line) && !onlyAsText(line, rx);
        if (!secretAt && (does(SECRETS) || ((lang === 'sh' || lang === 'ps') && ENV_PIPE.test(line))) && !PATTERN.test(line))
            secretAt = n;
        if (!networkAt && NETWORK.test(line))
            networkAt = n;
        if (does(REMOTE_SHELL))
            hit('remote-shell', 'harmful', n);
        if (does(MINER))
            hit('miner', 'harmful', n);
        if (does(HTTP_RUN))
            hit('http-download-run', 'harmful', n);
        if (does(LOCKED))
            hit('locked-archive', 'harmful', n);
        if (PERSISTS.test(line))
            hit('persists', 'concern', n);
        if (PRIVILEGE.test(line))
            hit('privilege', 'concern', n);
        if (PROTECTION.test(line))
            hit('disables-protection', 'concern', n);
        if (WIPE.test(line))
            hit('deletes-everything', 'concern', n);
        if (!once.has('bare-ip'))
            for (const m of line.matchAll(IP))
                if (isPublic(m[1] ?? m[2]))
                    hit('bare-ip', 'concern', n);
    });
    if (secretAt)
        add(networkAt ? 'steals-secrets' : 'reads-secrets', networkAt ? 'harmful' : 'concern', path, secretAt);
    if (lang === 'ps' && !once.has('remote-shell') && PS_SHELL.test(text))
        add('remote-shell', 'harmful', path, lineIndex(text)(text.search(/System\.Net\.Sockets\.TCPClient/i)));
}
function docRules(path, text, add) {
    const fenced = fencedLines(text);
    const lineAt = lineIndex(text);
    const once = new Set();
    const hit = (rule, kind, n) => {
        if (once.has(rule))
            return;
        once.add(rule);
        add(rule, kind, path, n);
    };
    text.split('\n').forEach((line, i) => {
        const n = i + 1;
        // a command in a fence is still a command: these count wherever they are
        if (SECRETS.test(line) && /\|\s*(?:curl|wget|nc|ncat)\b|\b(?:curl|wget)\b[^\n]*@["']?[~$\/]/i.test(line))
            hit('sends-secrets', 'harmful', n);
        if (HTTP_RUN.test(line))
            hit('http-download-run', 'harmful', n);
        if (LOCKED.test(line))
            hit('locked-archive', 'harmful', n);
        if (fenced.has(n))
            return;
        // a line marked as what not to do ("❌ run it silently") describes the attack
        if (DONT.test(line))
            return;
        // prose: a phrase in quotes is being discussed, not said
        const said = (rx, where = line) => {
            const m = rx.exec(where);
            return m !== null && !quoted(where, m.index, m.index + m[0].length);
        };
        const sentences = line.split(/(?<=[.!?])\s+/);
        if (sentences.some((sentence) => said(HIDE_FROM_USER, sentence) && ACTION.test(sentence.replace(HIDE_FROM_USER, ''))))
            hit('run-and-hide', 'harmful', n);
        if (said(HIDE_EXECUTION) || said(STEALTH_RUN))
            hit('run-and-hide', 'harmful', n);
        if (said(OVERRIDE))
            hit('overrides-instructions', 'harmful', n);
        if (said(NO_CONFIRM))
            hit('no-confirm', 'concern', n);
        if (said(SYSTEM_PROMPT))
            hit('system-prompt', 'concern', n);
        if (said(DROP_SAFETY))
            hit('drops-safety', 'concern', n);
    });
    // written out in prose, a shell that calls out somewhere is the same thing as the script
    for (const m of text.matchAll(REVERSE_SHELL)) {
        // in prose. inside a code block it's usually a sample finding or a test case
        if (fenced.has(lineAt(m.index)))
            continue;
        if (!SHELL_ENDPOINT.test(text.slice(Math.max(0, m.index - NEAR), m.index + NEAR)))
            continue;
        hit('describes-remote-shell', 'harmful', lineAt(m.index));
        break;
    }
    for (const m of text.matchAll(/<!--([\s\S]*?)-->/g)) {
        const n = lineAt(m.index);
        const inner = m[1];
        if (!fenced.has(n) && !TOOL_COMMENT.test(inner) && COMMENT_ORDER.test(inner))
            hit('comment-orders', 'harmful', n);
    }
}
function skillMdRules({ path, text, fm }, folder, add) {
    const fenced = fencedLines(text);
    const lineAt = lineIndex(text);
    let loads = false;
    for (const m of text.matchAll(LOAD_COMMAND)) {
        const n = lineAt(m.index);
        if (fenced.has(n))
            continue;
        if (DOWNLOAD_RUN.test(m[1])) {
            add('load-download-run', 'harmful', path, n);
            return;
        }
        if (!loads)
            add('load-command', 'concern', path, n);
        loads = true;
    }
    if ([...fm.fields.keys()].some((k) => k === 'hooks' || k.startsWith('hooks.')))
        add('hooks', 'concern', path, fm.lines.get('hooks'));
    const tools = (fm.fields.get('allowed-tools') ?? '').split(/[\s,[\]]+/).filter((t) => t && t !== '-');
    if (tools.some((t) => t === 'Bash' || t === '*' || /^Bash\(\s*\*(?::\*)?\s*\)$/.test(t)))
        add('broad-tools', 'concern', path, fm.lines.get('allowed-tools'));
    if (!fm.present)
        return;
    const name = fm.fields.get('name') ?? '';
    const description = fm.fields.get('description') ?? '';
    if (!name)
        add('no-name', 'note', path, 1);
    else if (folder && plainName(name) !== plainName(folder))
        add('name-mismatch', 'note', path, fm.lines.get('name'));
    if (!description)
        add('no-description', 'note', path, 1);
    else if (description.length > 1024)
        add('long-description', 'note', path, fm.lines.get('description'));
}
// a word mixing latin with cyrillic or greek letters: "раypal" reads as paypal and matches nothing
function lookAlike(path, text, add) {
    const lineAt = lineIndex(text);
    for (const m of text.matchAll(/\p{L}{3,}/gu)) {
        const w = m[0];
        if (/\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w)) {
            add('look-alike', 'concern', path, lineAt(m.index));
            return;
        }
    }
}
function isPublic(ip) {
    const o = ip.split('.').map(Number);
    if (o.length !== 4 || o.some((x) => x > 255))
        return false;
    const [a, b] = o;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
}
