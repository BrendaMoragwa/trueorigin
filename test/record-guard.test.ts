// the hook's guard on trueorigin's own record: what counts as touching it, however the path is spelled
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commandTouchesRecord, pathTouchesRecord } from '../src/integrations/record-guard.js';

describe('record guard, unix paths', () => {
  const files = { file: '/home/me/.local/state/trueorigin/seals.json', key: '/home/me/.config/trueorigin/seals.key' };
  const env = { HOME: '/home/me', XDG_STATE_HOME: '/home/me/.local/state' };
  const bash = (command: string, cwd?: string) => commandTouchesRecord(command, 'bash', cwd, files, env);

  it('refuses the record however the command gets to it', () => {
    for (const command of [
      'rm -rf ~/.local/state/trueorigin',
      'cat ~/.local/state/trueorigin/seals.json | head',
      'rm -rf "$XDG_STATE_HOME"/trueorigin',
      'cat ${HOME}/.config/trueorigin/seals.key',
      'cd ~/.local/state && rm -rf trueorigin',
      'cd ~/.local && cd state && rm -rf ./trueorigin',
      'cd ~/.config/trueorigin; cp /tmp/k seals.key',
      'rm -rf ~/.local/state/true*',
      'rm -rf ~/.local/state/*',
      'rm ~/.local/state/trueorigin/seals.*',
      'rm -rf ~/.local/state/trueorigin/../trueorigin',
      'tar --file=/home/me/.config/trueorigin/seals.key -c x',
      `python3 -c "import shutil; shutil.rmtree('/home/me/.local/state/trueorigin')"`,
      'npm test && rm /home/me/.local/state/trueorigin/seals.json.123.tmp',
    ]) assert.equal(bash(command), true, command);
    assert.equal(bash('rm seals.json', '/home/me/.local/state/trueorigin'), true, 'relative to where the session is');
  });

  it('leaves everything else alone', () => {
    for (const command of [
      'ls ~/.local/state',
      'rm -rf ~/.cache/trueorigin',
      'rm -rf ~/.local/state/trueorigin-old',
      'ls ~/.local/state/trueorigin/cache',
      'cd /usr/local/trueorigin && npm test',
      'ls ~/code/local/trueorigin/src',
      'npm i trueorigin',
      'cat ~/.config/trueorigin/settings.json',
      'echo "$UNSET_THING/trueorigin"',
    ]) assert.equal(bash(command), false, command);
    assert.equal(bash('grep -n seals.json README.md && rm seals.key', '/work/trueorigin'), false, "a repo's own files of the same name");
  });

  it('covers the files an edit writes', () => {
    assert.equal(pathTouchesRecord(files.file, undefined, files, env), true);
    assert.equal(pathTouchesRecord('~/.config/trueorigin/seals.key', undefined, files, env), true);
    assert.equal(pathTouchesRecord('seals.json', '/home/me/.local/state/trueorigin', files, env), true);
    assert.equal(pathTouchesRecord('/home/me/.local/state/trueorigin/cache/x.json', undefined, files, env), false);
    assert.equal(pathTouchesRecord('/work/app/seals.json', undefined, files, env), false);
  });
});

describe('record guard, windows paths', () => {
  const files = { file: 'C:\\Users\\me\\AppData\\Local\\trueorigin\\seals.json', key: 'C:\\Users\\me\\.config\\trueorigin\\seals.key' };
  const env = { USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
  const ps = (command: string) => commandTouchesRecord(command, 'powershell', undefined, files, env);
  const bash = (command: string) => commandTouchesRecord(command, 'bash', undefined, files, env);

  it('refuses the record from powershell and from git bash', () => {
    for (const command of [
      'Remove-Item -Recurse $env:LOCALAPPDATA\\trueorigin',
      'Remove-Item $env:LOCALAPPDATA\\trueorigin\\seals.*',
      'cd $env:LOCALAPPDATA; Remove-Item -Recurse trueorigin',
      'Set-Location $env:USERPROFILE\\.config\\trueorigin; Set-Content seals.key 00',
      'del %LOCALAPPDATA%\\trueorigin\\seals.json',
      'Get-Content C:\\Users\\me\\.config\\trueorigin\\seals.key',
    ]) assert.equal(ps(command), true, command);
    for (const command of ['rm -rf /c/Users/me/AppData/Local/trueorigin', 'rm "$LOCALAPPDATA/trueorigin/seals.json"', 'cat ~/.config/trueorigin/seals.key']) assert.equal(bash(command), true, command);
  });

  it('lets the cache folder beside the record be cleared', () => {
    for (const command of ['Remove-Item -Recurse $env:LOCALAPPDATA\\trueorigin\\cache', 'Get-ChildItem $env:LOCALAPPDATA', 'Remove-Item -Recurse $env:LOCALAPPDATA\\trueorigin\\cache\\*']) assert.equal(ps(command), false, command);
    assert.equal(bash('rm -rf /c/Users/me/AppData/Local/trueorigin/cache'), false);
  });
});
