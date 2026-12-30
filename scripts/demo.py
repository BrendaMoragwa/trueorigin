#!/usr/bin/env python3
# draws docs/demo.gif: a terminal typing a few checks, with what the built cli really prints.
# python and not node because drawing text needs a font renderer. needs Pillow and a monospace font.
#   npm run build && python scripts/demo.py [--font path/to/mono.ttf] [--out docs/demo.gif]
import argparse
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
FONTS = ['C:/Windows/Fonts/CascadiaMono.ttf', '/System/Library/Fonts/Menlo.ttc', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf']

W, H = 1200, 675
BAR, PAD, SIZE, LINE = 40, 26, 19, 30
COLUMNS = 92
# the terminal colours of the site (site/style.css)
BG, RULE, INK, DIM = '#221f1b', '#3a352e', '#eee8dd', '#a0978a'
SGR = {31: '#f47c6c', 32: '#6cc777', 33: '#e2b54a'}

args = argparse.ArgumentParser()
args.add_argument('--font', default=next((f for f in FONTS if Path(f).exists()), None))
args.add_argument('--out', default=str(ROOT / 'docs' / 'demo.gif'))
args = args.parse_args()
if not args.font:
    raise SystemExit('no monospace font found, pass one with --font')


def load(bold):
    font = ImageFont.truetype(args.font, SIZE)
    if bold:
        try:
            font.set_variation_by_name('Bold')
        except OSError:
            pass  # not a variable font: bold text is drawn regular
    return font


REGULAR, BOLD = load(False), load(True)
CELL = REGULAR.getlength('M')

# ---- what the cli prints

work = tempfile.TemporaryDirectory()
# the cli only colours its output for a terminal, so tell it stdout is one
shim = Path(work.name) / 'tty.mjs'
shim.write_text("Object.defineProperty(process.stdout, 'isTTY', { value: true });\n" f'process.stdout.columns = {COLUMNS};\n' 'await import(process.env.DEMO_CLI);\n')
env = {k: v for k, v in os.environ.items() if k != 'NO_COLOR' and not k.startswith('TRUEORIGIN_')}
# its own cache and records, so the real ones are left alone
env |= {'DEMO_CLI': (ROOT / 'dist' / 'cli' / 'index.js').as_uri(), 'TRUEORIGIN_CACHE_DIR': f'{work.name}/cache', 'TRUEORIGIN_STATE_DIR': f'{work.name}/state'}


def cli(*words, stdin=''):
    return subprocess.run(['node', str(shim), *words], input=stdin, capture_output=True, text=True, encoding='utf-8', env=env).stdout


def spans(line):
    """a line of output -> [(text, colour, bold)], from the colour codes it was printed with"""
    out, colour, bold, dim = [], INK, False, False
    for part in re.split(r'(\x1b\[\d+m)', line):
        code = re.fullmatch(r'\x1b\[(\d+)m', part)
        if not code:
            if part:
                out.append((part, DIM if dim else colour, bold))
            continue
        n = int(code.group(1))
        if n == 0:
            colour, bold, dim = INK, False, False
        elif n == 1:
            bold = True
        elif n == 2:
            dim = True
        else:
            colour = SGR.get(n, INK)
    return out


def check(subject):
    printed = cli('check', subject).rstrip('\n')
    if not printed:
        raise SystemExit(f'nothing printed for {subject}: is dist/ built?')
    return [spans(line) for line in printed.split('\n')]


def blocked(command):
    """what the claude code hook tells the agent about a command, minus its closing advice"""
    event = {'cwd': work.name, 'hook_event_name': 'PreToolUse', 'tool_name': 'Bash', 'tool_input': {'command': command}}
    reason = json.loads(cli('hook', 'claude-code', stdin=json.dumps(event)))['hookSpecificOutput']['permissionDecisionReason']
    return [[('  ' + line, INK, n == 0)] for n, line in enumerate(reason.split('\n')[:-1])]


# ---- drawing

frames = []  # (image, ms)


def note(text):
    return [(text, DIM, False)]


def prompt(typed):
    return [('$ ', DIM, False), (typed, INK, False)]


def show(lines, ms, cursor=False):
    im = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(im)
    d.text((PAD, 10), 'trueorigin', font=REGULAR, fill=DIM)
    d.line([(0, BAR), (W, BAR)], fill=RULE)
    x, y = PAD, BAR + 18
    for line in lines:
        x = PAD
        for text, colour, bold in line:
            if x + CELL * len(text) > W - PAD:
                raise SystemExit(f'too wide for the picture: {text}')
            d.text((x, y), text, font=BOLD if bold else REGULAR, fill=colour)
            x += CELL * len(text)
        y += LINE
    if cursor:
        d.rectangle([x, y - LINE + 2, x + CELL - 1, y - LINE + SIZE + 4], fill=INK)
    frames.append((im, ms))


def run(screen, command, output, hold):
    """type a command, wait about as long as a check takes, then print its output"""
    for n in range(len(command) + 1):
        show(screen + [prompt(command[:n])], 45, cursor=True)
    show(screen + [prompt(command)], 550, cursor=True)
    screen.append(prompt(command))
    for line in output:
        screen.append(line)
        show(screen, 70)
    show(screen, hold)


# ---- the clip. the checks run first, so a failure costs no drawing

fake, real, skill = check('axois'), check('axios'), check('skill:anthropics/skills#pdf')
stopped = blocked('npm install axois')

screen = [note('# a name one slip away from a real package')]
show(screen, 700)
run(screen, 'npx trueorigin check axois', fake, 2600)
screen += [[], note('# the real one')]
show(screen, 500)
run(screen, 'npx trueorigin check axios', real, 2800)

screen = [note("# an agent skill: is this the company's own copy?")]
show(screen, 700)
run(screen, 'npx trueorigin check "skill:anthropics/skills#pdf"', skill, 2800)
screen += [[], note('# in Claude Code, the plugin checks before the agent installs anything')]
show(screen, 900)
screen.append([('Claude runs: ', DIM, False), ('npm install axois', INK, False)])
show(screen, 900)
for line in stopped:
    screen.append(line)
    show(screen, 70)
show(screen, 3200)
screen += [[], note('# npx trueorigin check <name>      github.com/BrendaMoragwa/trueorigin')]
show(screen, 3000)

# one palette for every frame, so a frame only stores what changed. text is only ever a colour
# mixed into the background, so the palette is those mixes. picking it from a frame loses red:
# too few pixels of it
STEPS = 16
rgb = lambda colour: tuple(int(colour[i : i + 2], 16) for i in (1, 3, 5))
mix = lambda colour, t: [round(b + (c - b) * t) for b, c in zip(rgb(BG), rgb(colour))]
palette = Image.new('P', (1, 1))
palette.putpalette([v for colour in [INK, DIM, RULE, *SGR.values()] for n in range(STEPS) for v in mix(colour, n / (STEPS - 1))])
out = [im.quantize(palette=palette, dither=Image.Dither.NONE) for im, _ in frames]
out[0].save(args.out, save_all=True, append_images=out[1:], duration=[ms for _, ms in frames], loop=0, disposal=1)
print(f'{args.out}: {Path(args.out).stat().st_size / 1024:.0f} KiB, {sum(ms for _, ms in frames) / 1000:.0f} s')
