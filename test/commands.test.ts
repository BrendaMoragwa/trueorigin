import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commandTargets, installTargets, mcpServerInputs, pinSkillInstall, pipSpecToInput, splitCommands } from '../src/integrations/commands.js';

const inputs = (cmd: string) => installTargets(cmd).inputs;

describe('splitCommands', () => {
  it('splits on separators and respects quotes', () => {
    assert.deepEqual(splitCommands('cd app && npm i "left pad" ; echo done | cat'), [['cd', 'app'], ['npm', 'i', 'left pad'], ['echo', 'done'], ['cat']]);
    assert.deepEqual(splitCommands("echo 'a && b'"), [['echo', 'a && b']]);
  });
});

describe('installTargets', () => {
  it('npm, pnpm, yarn, bun', () => {
    assert.deepEqual(inputs('npm install axios zod@3.0.0 -D'), ['axios', 'zod@3.0.0']);
    assert.deepEqual(inputs('pnpm add react'), ['react']);
    assert.deepEqual(inputs('yarn add lodash'), ['lodash']);
    assert.deepEqual(inputs('bun add hono'), ['hono']);
  });

  it('bare installs read package.json instead', () => {
    for (const cmd of ['npm install', 'npm ci', 'npm clean-install', 'yarn', 'pnpm install', 'bun i']) {
      assert.equal(installTargets(cmd).readsPackageJson, true, cmd);
    }
  });

  it('npx and friends', () => {
    assert.deepEqual(inputs('npx -y create-vite@latest my-app'), ['create-vite@latest']);
    assert.deepEqual(inputs('npx --package=typescript tsc'), ['typescript']);
    assert.deepEqual(inputs('pnpm dlx shadcn init'), ['shadcn']);
  });

  it('pip, uv, poetry, python -m pip', () => {
    assert.deepEqual(inputs('pip install requests==2.31.0 "flask[async]>=3" -r reqs.txt'), ['pypi:requests==2.31.0', 'pypi:flask']);
    assert.deepEqual(inputs('python3 -m pip install numpy'), ['pypi:numpy']);
    assert.deepEqual(inputs('uv add httpx && uv pip install rich'), ['pypi:httpx', 'pypi:rich']);
    assert.deepEqual(inputs('poetry add django'), ['pypi:django']);
  });

  it('cargo', () => {
    assert.deepEqual(inputs('cargo add serde@1.0.200 tokio@1 --features full'), ['cargo:serde@1.0.200', 'cargo:tokio']);
    assert.deepEqual(inputs('cargo add --git https://github.com/serde-rs/serde'), ['https://github.com/serde-rs/serde']);
  });

  it('git clone and gh repo clone', () => {
    assert.deepEqual(inputs('git clone --depth 1 https://github.com/axios/axios.git'), ['https://github.com/axios/axios.git']);
    assert.deepEqual(inputs('gh repo clone axios/axios'), ['github:axios/axios']);
    assert.deepEqual(inputs('git clone https://gitlab.com/x/y'), []);
  });

  it('sees through prefixes and paths', () => {
    assert.deepEqual(inputs('sudo NODE_ENV=dev /usr/local/bin/npm.cmd i axios'), ['axios']);
  });

  it('ignores redirections (they are not package names)', () => {
    for (const cmd of ['npm i axios 2>&1', 'npm i axios > log.txt', 'npm i axios 2>/dev/null', 'npm i axios >>out.log 2>&1 | tee x', 'npm i axios < /dev/null']) {
      assert.deepEqual(inputs(cmd), ['axios'], cmd);
    }
    assert.deepEqual(inputs('pip install requests 1>pip.log'), ['pypi:requests']);
  });

  it('reads powershell commands too', () => {
    const ps = (cmd: string) => installTargets(cmd, 'powershell').inputs;
    assert.deepEqual(ps('npm install react-ai-chat-uix'), ['react-ai-chat-uix']);
    assert.deepEqual(ps('npm view axois 2>$null; npm i axois *>&1'), ['axois']);
    // backslash is a path separator in powershell, not an escape
    assert.deepEqual(ps('& "C:\\Program Files\\nodejs\\npm.cmd" install axois'), ['axois']);
    assert.deepEqual(ps('pip install "requests==2.31.0" | Out-Null'), ['pypi:requests==2.31.0']);
    // backtick is the escape: `" is a literal quote, not the end of a string
    assert.deepEqual(ps('npm i `"axios`"'), ['"axios"']);
  });

  it('leaves everything else alone', () => {
    for (const cmd of ['npm test', 'npm run build', 'ls -la', 'git status', 'cargo build', 'pip list', 'echo npm install axios']) {
      const t = installTargets(cmd);
      assert.deepEqual([t.inputs, t.readsPackageJson], [[], false], cmd);
    }
  });
});

describe('pipSpecToInput', () => {
  it('handles pep 508 specs, urls and local paths', () => {
    assert.equal(pipSpecToInput('requests'), 'pypi:requests');
    assert.equal(pipSpecToInput('requests==2.*'), 'pypi:requests'); // wildcard is a range, not a pin
    assert.equal(pipSpecToInput('git+https://github.com/psf/requests@v2.31.0'), 'https://github.com/psf/requests');
    for (const local of ['./pkg', '../x', 'dist/pkg.whl', 'pkg.tar.gz']) assert.equal(pipSpecToInput(local), undefined, local);
  });
});

// every form here got past the hook before 0.4.2 (found by testing real commands)
describe('installTargets: everyday forms that used to slip through', () => {
  const ps = (cmd: string) => installTargets(cmd, 'powershell').inputs;

  it('finds the subcommand past options in front of it', () => {
    for (const cmd of ['npm -g install axois', 'npm --global install axois', 'npm --prefix app install axois', 'npm --location global install axois', 'npm --foo bar install axois']) {
      assert.deepEqual(inputs(cmd), ['axois'], cmd);
    }
    assert.deepEqual(inputs('pnpm -C app add axois'), ['axois']);
    assert.deepEqual(inputs('pnpm --filter web add axois'), ['axois']);
    assert.deepEqual(inputs('yarn --cwd app add axois'), ['axois']);
    assert.deepEqual(inputs('pip -q install djnago'), ['pypi:djnago']);
    assert.deepEqual(inputs('pip --proxy http://proxy:8080 install djnago'), ['pypi:djnago']);
    assert.deepEqual(inputs('uv --directory app add djnago'), ['pypi:djnago']);
    assert.deepEqual(inputs('cargo +nightly install serde_jsno'), ['cargo:serde_jsno']);
    assert.deepEqual(inputs('python -u -m pip install djnago'), ['pypi:djnago']);
    const repo = 'https://github.com/someone/fake-repo';
    assert.deepEqual(inputs(`git -C /tmp clone ${repo}`), [repo]);
    assert.deepEqual(inputs(`git -c http.sslVerify=false clone ${repo}`), [repo]);
  });

  it('checks run-once tools', () => {
    assert.deepEqual(inputs('npm exec axois'), ['axois']);
    assert.deepEqual(inputs('npm x axois'), ['axois']);
    assert.deepEqual(inputs('bun x axois'), ['axois']);
    assert.deepEqual(inputs('uvx reqeusts'), ['pypi:reqeusts']);
    assert.deepEqual(inputs('uvx ruff@0.5.0 check'), ['pypi:ruff==0.5.0']);
    assert.deepEqual(inputs('uvx ruff@latest check'), ['pypi:ruff']);
    assert.deepEqual(inputs('uvx --from reqeusts tool'), ['pypi:reqeusts']);
    assert.deepEqual(inputs('pipx run djnago'), ['pypi:djnago']);
    assert.deepEqual(inputs('uv tool install djnago'), ['pypi:djnago']);
    assert.deepEqual(inputs('uv tool run djnago'), ['pypi:djnago']);
  });

  it('reads scripts handed to a shell, however the flag is written', () => {
    for (const cmd of ['bash -lc "npm i axois"', 'sh -xec "npm i axois"', 'zsh -ic "npm i axois"']) assert.deepEqual(inputs(cmd), ['axois'], cmd);
    for (const cmd of ['powershell -Command "npm i axois"', 'pwsh -c "npm i axois"', 'powershell -com npm i axois', 'cmd /c npm i axois', 'cmd /k npm i axois', 'iex "npm i axois"']) {
      assert.deepEqual(ps(cmd), ['axois'], cmd);
    }
    // -EncodedCommand is base64 of utf-16 text, a common way to hide a command
    const hidden = Buffer.from('npm install axois', 'utf16le').toString('base64');
    for (const flag of ['-EncodedCommand', '-enc', '-e', '-ec']) assert.deepEqual(ps(`powershell ${flag} ${hidden}`), ['axois'], flag);
  });

  it('looks inside shell keywords and blocks', () => {
    assert.deepEqual(inputs('if true; then npm install axois; fi'), ['axois']);
    assert.deepEqual(inputs('for p in x; do npm install axois; done'), ['axois']);
    assert.deepEqual(inputs('{ npm install axois; }'), ['axois']);
    assert.deepEqual(ps('if ($true) { npm install axois }'), ['axois']);
  });

  it('still leaves everything else alone', () => {
    for (const cmd of ['npm run build', 'npm -g ls', 'git -C repo status', 'cmd /c echo hi', 'bash -lc "ls -la"', 'echo ${HOME}', 'npm --prefix app run test']) {
      assert.deepEqual(installTargets(cmd).inputs, [], cmd);
      assert.equal(installTargets(cmd).readsPackageJson, false, cmd);
    }
  });

  it('applies to the install wrapper too, which shares the parser', () => {
    assert.deepEqual(commandTargets(['npm', '-g', 'install', 'axois']).inputs, ['axois']);
    assert.deepEqual(commandTargets(['git', '-C', 'dir', 'clone', 'https://github.com/a/b']).inputs, ['https://github.com/a/b']);
  });
});

describe('claude mcp add and plugin marketplaces', () => {
  it('stdio servers: the package the command runs', () => {
    assert.deepEqual(inputs('claude mcp add github -s user -e GITHUB_TOKEN=x -- npx -y @modelcontextprotocol/server-github'), ['@modelcontextprotocol/server-github']);
    assert.deepEqual(inputs('claude mcp add fetch uvx mcp-server-fetch'), ['pypi:mcp-server-fetch']);
    assert.deepEqual(inputs('claude mcp add --transport stdio local -- node ./server.js'), []);
    assert.deepEqual(inputs('claude mcp add -t stdio pg -- docker run -i mcp/postgres'), []);
  });

  it('http and sse servers: the site, not the whole path', () => {
    assert.deepEqual(inputs('claude mcp add --transport http notion https://mcp.notion.com/mcp'), ['https://mcp.notion.com']);
    assert.deepEqual(inputs('claude mcp add -t sse -H "Authorization: Bearer x" linear https://mcp.linear.app/sse'), ['https://mcp.linear.app']);
    assert.deepEqual(inputs('claude mcp add --transport=http dev http://localhost:3000/mcp'), ['http://localhost:3000']);
  });

  it('add-json reads the server out of the json', () => {
    assert.deepEqual(inputs(`claude mcp add-json weather '{"type":"stdio","command":"npx","args":["-y","weather-mcp"]}'`), ['weather-mcp']);
    assert.deepEqual(inputs(`claude mcp add-json api '{"type":"http","url":"https://api.example.com/mcp"}'`), ['https://api.example.com']);
    assert.deepEqual(inputs(`claude mcp add-json broken '{not json'`), []);
  });

  it('plugin marketplaces by owner/repo or github url, and nothing for local paths', () => {
    assert.deepEqual(inputs('claude plugin marketplace add anthropics/claude-code'), ['plugin:anthropics/claude-code']);
    assert.deepEqual(inputs('claude plugin marketplace add owner/market@v2'), ['plugin:owner/market@v2']);
    assert.deepEqual(inputs('claude plugin marketplace add owner/market#dev --scope user'), ['plugin:owner/market@dev']);
    assert.deepEqual(inputs('claude plugin marketplace add https://github.com/owner/market.git'), ['plugin:https://github.com/owner/market.git']);
    assert.deepEqual(inputs('claude plugin marketplace add ./my-market'), []);
    assert.deepEqual(inputs('claude plugin marketplace add https://gitlab.com/owner/market.git'), []);
    // installing straight from a marketplace names it too
    assert.deepEqual(inputs('claude plugin install formatter --marketplace owner/market'), ['plugin:owner/market']);
    assert.deepEqual(inputs('claude plugin install formatter --marketplace=owner/market'), ['plugin:owner/market']);
    // by name alone, the marketplace was added (and checked) earlier
    assert.deepEqual(inputs('claude plugin install formatter@market'), []);
    assert.deepEqual(inputs('claude mcp list && claude mcp remove github'), []);
  });

  it('mcpServerInputs covers the url spellings the config files use', () => {
    assert.deepEqual(mcpServerInputs({ command: 'npx', args: ['-y', '@scope/srv'] }), ['@scope/srv']);
    assert.deepEqual(mcpServerInputs({ serverUrl: 'https://x.example.com/a/b' }), ['https://x.example.com']);
    assert.deepEqual(mcpServerInputs({ url: 'ws://x.example.com' }), []);
    assert.deepEqual(mcpServerInputs({ command: 'npx', args: [1, true] }), []);
  });
});

describe('skill installs', () => {
  it('reads every source form the skills cli takes', () => {
    assert.deepEqual(inputs('npx skills add anthropics/skills'), ['skills', 'skill:anthropics/skills']);
    assert.deepEqual(inputs('npx -y skills@latest add anthropics/skills --skill pdf docx -a claude-code'), ['skills@latest', 'skill:anthropics/skills#pdf', 'skill:anthropics/skills#docx']);
    assert.deepEqual(inputs('npx skills add anthropics/skills@pdf'), ['skills', 'skill:anthropics/skills#pdf']);
    assert.deepEqual(inputs('npx skills add anthropics/skills@v1.2.0'), ['skills', 'skill:anthropics/skills@v1.2.0']);
    assert.deepEqual(inputs('npx skills add anthropics/skills#main@pdf'), ['skills', 'skill:anthropics/skills@main#pdf']);
    assert.deepEqual(inputs('npx skills add anthropics/skills/skills/pdf'), ['skills', 'skill:anthropics/skills#skills/pdf']);
    assert.deepEqual(inputs('npx skills add https://github.com/anthropics/skills/tree/main/skills/pdf'), ['skills', 'skill:anthropics/skills@main#skills/pdf']);
    assert.deepEqual(inputs('npx skills add github:anthropics/skills -s=pdf'), ['skills', 'skill:anthropics/skills#pdf']);
    assert.deepEqual(inputs('npx skills add ./my-skills'), ['skills', 'skill:./my-skills']);
    assert.deepEqual(inputs('pnpm dlx skills a git@github.com:anthropics/skills.git'), ['skills', 'skill:anthropics/skills']);
    assert.deepEqual(inputs('skills add anthropics/skills --skill "*"'), ['skill:anthropics/skills']);
  });

  it('leaves alone what installs nothing', () => {
    assert.deepEqual(inputs('npx skills add anthropics/skills --list'), ['skills']);
    assert.deepEqual(inputs('npx skills install'), ['skills']); // restores skills-lock.json
    assert.deepEqual(inputs('npx skills find pdf'), ['skills']);
  });

  it('passes on a source it cannot read, so the check can refuse it', () => {
    assert.deepEqual(inputs('npx skills add https://gitlab.com/a/b'), ['skills', 'skill:https://gitlab.com/a/b']);
    assert.deepEqual(inputs('npx skills add docs.example.com --skill pdf'), ['skills', 'skill:docs.example.com']);
    assert.deepEqual(inputs('skills add git@gitlab.com:a/b.git'), ['skill:git@gitlab.com:a/b.git']);
    // a clone into a skills folder is an install. anywhere else it's just a clone we can't check yet
    assert.deepEqual(inputs('git clone https://gitlab.com/a/b .claude/skills/b'), ['skill:https://gitlab.com/a/b']);
    assert.deepEqual(inputs('git clone https://gitlab.com/a/b src/b'), []);
  });

  it('reads gh skill install and clones into a skills folder', () => {
    assert.deepEqual(inputs('gh skill install anthropics/skills pdf'), ['skill:anthropics/skills#pdf']);
    assert.deepEqual(inputs('gh skill install anthropics/skills pdf@v1.0.0 --agent claude-code'), ['skill:anthropics/skills@v1.0.0#pdf']);
    assert.deepEqual(inputs('gh skills add anthropics/skills --pin abc123'), ['skill:anthropics/skills@abc123']);
    assert.deepEqual(inputs('git clone https://github.com/a/b .claude/skills/b'), ['https://github.com/a/b', 'skill:a/b']);
    assert.deepEqual(inputs('git clone -b dev https://github.com/a/b ~/.agents/skills/b'), ['https://github.com/a/b', 'skill:a/b@dev']);
    assert.deepEqual(inputs('git clone https://github.com/a/b src/b'), ['https://github.com/a/b']);
  });

  it('pins the install to the commit that was checked', () => {
    const sha = 'a'.repeat(40);
    assert.deepEqual(pinSkillInstall(['npx', 'skills', 'add', 'anthropics/skills', '-s', 'pdf'], sha), ['npx', 'skills', 'add', `anthropics/skills#${sha}`, '-s', 'pdf']);
    assert.deepEqual(pinSkillInstall(['npx', '-y', 'skills', 'add', 'anthropics/skills@pdf'], sha), ['npx', '-y', 'skills', 'add', `anthropics/skills#${sha}@pdf`]);
    assert.deepEqual(pinSkillInstall(['npx', 'skills', 'add', 'o/r/sub/dir'], sha), ['npx', 'skills', 'add', `o/r/sub/dir#${sha}`]);
    assert.deepEqual(pinSkillInstall(['npx', 'skills', 'add', 'https://github.com/o/r/tree/main/skills/x'], sha), ['npx', 'skills', 'add', `https://github.com/o/r/tree/${sha}/skills/x`]);
    assert.deepEqual(pinSkillInstall(['gh', 'skill', 'install', 'o/r', 'x'], sha), ['gh', 'skill', 'install', 'o/r', 'x', '--pin', sha]);
    // already held to something, or nothing to hold
    assert.equal(pinSkillInstall(['gh', 'skill', 'install', 'o/r', 'x@v1.0.0'], sha), undefined);
    assert.equal(pinSkillInstall(['npx', 'skills', 'add', `o/r#${sha}`], sha), undefined);
    assert.equal(pinSkillInstall(['npx', 'skills', 'add', './local'], sha), undefined);
    assert.equal(pinSkillInstall(['npm', 'install', 'skills'], sha), undefined);
  });
});
