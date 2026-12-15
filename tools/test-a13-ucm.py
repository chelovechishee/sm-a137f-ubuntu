#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of the sound card's ALSA UCM (image/overlay/usr/share/alsa/
ucm2, Samsung/sm-a137f): its sequences run on a model of the card's
mixer, as alsa-lib would run them on the phone, from a new install's
mixer state (every route off) and from a stale saved one (everything on).

PipeWire's ACP checks a profile by setting the verb and opening the PCMs
with no device enabled; the AFE refuses (EINVAL) a stream that reaches no
back end. So:
  - the verb alone joins every PCM a device uses to a back end;
  - each device joins its own back end and gives the verb's back when
    disabled, never leaving a running stream without one in between,
    also moving from one device to a conflicting one;
  - a device's outputs are the only ones on (a stale state is cleaned);
  - the verb's DisableSequence takes back what its EnableSequence set;
  - the calls' routes (PCM 2, a13-speechd) are never touched.
The PCM numbers come from the machine driver (mainline/patches, the order
of its links). When alsaucm is installed, alsa-lib parses the files too
(a card-less "virtual" open, ${CardId} written out) and its devices and
PCMs must be the ones read here.

    python3 -IB tools/test-a13-ucm.py [-v]
"""
import glob
import itertools
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TOP = os.path.join(HERE, '..')
UCM = os.path.join(TOP, 'image/overlay/usr/share/alsa/ucm2')
CARD_CONF = os.path.join(UCM, 'conf.d/SM-A137F/SM-A137F.conf')
verbose = '-v' in sys.argv[1:]

fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)
    elif verbose:
        print('ok  ', what)
    return cond


# ---- the UCM files: alsa-lib's configuration syntax, what these use ----

def tokens(text, where):
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c.isspace():
            i += 1
        elif c == '#':
            while i < n and text[i] != '\n':
                i += 1
        elif c in '{}[]=;,':
            yield c
            i += 1
        else:
            # a word, quoted parts joined on (SectionDevice."Speaker")
            word, quoted = '', False
            while i < n and not text[i].isspace() and text[i] not in '{}[]=;,#':
                if text[i] in '"\'':
                    q, j = text[i], i + 1
                    while j < n and text[j] != q:
                        j += 2 if text[j] == '\\' else 1
                    if j >= n:
                        raise SyntaxError('%s: an unclosed string' % where)
                    word += re.sub(r'\\(.)', r'\1', text[i + 1:j])
                    quoted = True
                    i = j + 1
                else:
                    word += text[i]
                    i += 1
            yield ('s' if quoted else 'w', word)


def parse(text, where):
    """[(key, value)], value: a str, a list (an array) or [(k, v)] (a
    compound) told apart by parse_value's tag"""
    toks = list(tokens(text, where))
    pos = 0

    def value():
        nonlocal pos
        t = toks[pos]
        pos += 1
        if t == '{':
            return ('compound', members('}'))
        if t == '[':
            items = []
            while toks[pos] != ']':
                if toks[pos] in (',', ';'):
                    pos += 1
                    continue
                items.append(value())
            pos += 1
            return ('array', items)
        if isinstance(t, tuple):
            return ('str', t[1])
        raise SyntaxError('%s: %r where a value belongs' % (where, t))

    def members(end):
        nonlocal pos
        out = []
        while pos < len(toks) and toks[pos] != end:
            t = toks[pos]
            if t in (',', ';'):
                pos += 1
                continue
            if not isinstance(t, tuple):
                raise SyntaxError('%s: %r where a key belongs' % (where, t))
            pos += 1
            if toks[pos] == '=':
                pos += 1
            out.append((t[1], value()))
        if end:
            if pos >= len(toks):
                raise SyntaxError('%s: no closing %s' % (where, end))
            pos += 1
        return out

    return members(None)


def get(members, key):
    """the value of a key; "A.B" also as a compound A holding B"""
    found = None
    for k, v in members:
        if k == key:
            found = v
        elif key.startswith(k + '.') and v[0] == 'compound':
            sub = get(v[1], key[len(k) + 1:])
            found = sub if sub is not None else found
    return found


def sections(members, kind):
    """{name: compound members} of SectionDevice."X" and the like"""
    out = {}
    for k, v in members:
        if k.startswith(kind + '.') and v[0] == 'compound':
            out[k[len(kind) + 1:]] = v[1]
        elif k == kind and v[0] == 'compound':
            for name, sub in v[1]:
                out[name] = sub[1]
    return out


def sequence(members, key, where):
    """[(control name, value)] of a sequence's cset commands"""
    v = get(members, key)
    if v is None:
        return []
    items = [x[1] for x in v[1]]
    out = []
    for cmd, arg in zip(items[0::2], items[1::2]):
        if cmd != 'cset':
            check(False, '%s %s: "%s" (the test knows only cset)' % (where, key, cmd))
            continue
        m = re.fullmatch(r"name='([^']+)'\s+(.+)", arg.strip())
        if not check(m is not None, '%s %s: cset "%s" reads as name=\'...\' value' % (where, key, arg)):
            continue
        out.append((m.group(1), m.group(2).strip()))
    check(len(items) % 2 == 0, '%s %s: commands in pairs' % (where, key))
    return out


def values(members):
    v = get(members, 'Value')
    return {k: x[1] for k, x in v[1]} if v else {}


with open(CARD_CONF) as f:
    card = parse(f.read(), CARD_CONF)
check(get(card, 'Syntax') is not None, 'the card file names its syntax')
verbs = sections(card, 'SectionUseCase')
check(list(verbs) == ['HiFi'], 'one verb, HiFi')
verb_file = os.path.join(UCM, get(verbs['HiFi'], 'File')[1].lstrip('/'))
with open(verb_file) as f:
    hifi = parse(f.read(), verb_file)
boot = sequence(card, 'BootSequence', 'card')
verb = get(hifi, 'SectionVerb')[1]
verb_on = sequence(verb, 'EnableSequence', 'verb')
verb_off = sequence(verb, 'DisableSequence', 'verb')
devices = {}
for name, d in sections(hifi, 'SectionDevice').items():
    conf = get(d, 'ConflictingDevice')
    devices[name] = {
        'on': sequence(d, 'EnableSequence', name),
        'off': sequence(d, 'DisableSequence', name),
        'values': values(d),
        'conflicts': [x[1] for x in conf[1]] if conf else [],
    }
check(set(devices) == {'Speaker', 'Earpiece', 'Headphones', 'Mic', 'Headset'},
      'the devices: %s' % ', '.join(devices))

# ---- the card: PCM numbers and their front ends (the machine driver) ----

patch = glob.glob(os.path.join(TOP, 'mainline/patches/*ASoC-mediatek-the-MT6768-sound-card*.patch'))
check(len(patch) == 1, 'the machine driver patch')
pcm_fe = {}		# PCM device number -> (front end DAI, 'p' or 'c')
if patch:
    with open(patch[0]) as f:
        src = ''.join(l[1:] for l in f if l.startswith('+'))
    cpu = dict(re.findall(r'SND_SOC_DAILINK_DEFS\((\w+),\s*DAILINK_COMP_ARRAY\(COMP_CPU\("([^"]+)"\)\)', src))
    table = re.search(r'snd_soc_dai_link mt6768_mt6358_links\[\] = \{(.*?)\n\};', src, re.S)
    if check(table is not None, 'the links table'):
        # the links in order: an FE macro, or a { } block (dynamic or a back end)
        links = re.findall(r'MT6768_FE\("[^"]+",\s*(\w+),\s*(\d)\)|\{(.*?)\n\t\}', table.group(1), re.S)
        for i, (fe_link, playback, block) in enumerate(links):
            if fe_link:
                pcm_fe[i] = (cpu[fe_link], 'p' if playback == '1' else 'c')
check(pcm_fe.get(0) == ('DL1', 'p') and pcm_fe.get(2) == ('UL1', 'c'),
      'PCM 0 plays DL1, PCM 2 captures UL1: %s' % pcm_fe)

# ---- a model of the mixer ----

ROUTE = re.compile(r'(\w+)_CH(\d) (\w+)_CH(\d)')
OUTPUTS = {'Speaker': 'Speaker Switch', 'Earpiece': 'Earpiece Switch',
           'Headphones': 'Headphones Switch'}
# each device's own back end (of its PCM's front end)
OWN_BE = {'Speaker': 'I2S1', 'Earpiece': 'ADDA_DL', 'Headphones': 'ADDA_DL',
          'Mic': 'ADDA_UL', 'Headset': 'ADDA_UL'}
ON = {'1', 'on', 'true', 'yes'}


def norm(v):
    return '1' if v.lower() in ON else '0' if v.lower() in ('0', 'off', 'false', 'no') else v


every = boot + verb_on + verb_off + [x for d in devices.values() for x in d['on'] + d['off']]
controls = sorted({n for n, _ in every})
routes = [n for n in controls if ROUTE.fullmatch(n)]


def back_ends(mixer, fe, direction):
    """{back end: set of channels joined} of a front end"""
    out = {}
    for n in routes:
        if norm(mixer.get(n, '0')) != '1':
            continue
        a, ca, b, cb = ROUTE.fullmatch(n).groups()
        if direction == 'p' and b == fe:	# "<BE>_CHn <FE>_CHm"
            out.setdefault(a, set()).add(ca)
        elif direction == 'c' and a == fe:	# "<FE>_CHn <BE>_CHm"
            out.setdefault(b, set()).add(cb)
    return out


def front_end(dev):
    v = devices[dev]['values']
    pcm = v.get('PlaybackPCM') or v.get('CapturePCM') or ''
    m = re.fullmatch(r'hw:\$\{CardId\},(\d+)', pcm)
    check(m is not None, '%s: its PCM is hw:${CardId},N (%s)' % (dev, pcm))
    return pcm_fe.get(int(m.group(1)) if m else -1, (None, None))


DEV_FE = {dev: front_end(dev) for dev in devices}
pcm_of = DEV_FE.__getitem__


def run(mixer, seq, what, watch=()):
    """the sequence, step by step; the watched front ends must keep a back
    end after every step (a stream may be running)"""
    for n, v in seq:
        mixer[n] = norm(v)
        for fe, d in watch:
            if not back_ends(mixer, fe, d):
                check(False, '%s: %s has no back end after %s=%s' % (what, fe, n, v))
                return


def fresh():
    """a new install: every route and output off, as the kernel starts"""
    return {n: '0' for n in routes} | {s: '0' for s in OUTPUTS.values()}


def stale():
    """a saved state from anything before: every route and output on"""
    return {n: '1' for n in routes} | {s: '1' for s in OUTPUTS.values()}


def booted():
    m = fresh()
    run(m, boot, 'boot')
    return m


STARTS = {'a new install': fresh, 'a stale saved state': stale, 'the BootSequence': booted}
FES = sorted({pcm_of(d) for d in devices})
check(None not in [fe for fe, _ in FES], 'every device has a front end: %s' % FES)


def expect(mixer, dev, what):
    fe, d = pcm_of(dev)
    be = back_ends(mixer, fe, d)
    check(be == {OWN_BE[dev]: {'1', '2'}},
          '%s: %s joins only %s, both channels (%s)' % (what, fe, OWN_BE[dev], be))
    if dev in OUTPUTS:
        on = sorted(k for k, s in OUTPUTS.items() if mixer.get(s) == '1')
        check(on == [dev], '%s: only the %s output on (%s)' % (what, dev, on))


for start, make in STARTS.items():
    # the verb alone, as ACP's probe sees it
    m = make()
    run(m, verb_on, 'verb from ' + start)
    for fe, d in FES:
        check(bool(back_ends(m, fe, d)), 'verb from %s: %s has a back end (%s)' % (start, fe, back_ends(m, fe, d)))
    check(back_ends(m, 'DL1', 'p') == {'I2S1': {'1', '2'}},
          'verb from %s: DL1 only to I2S1 (%s)' % (start, back_ends(m, 'DL1', 'p')))
    verb_state = {n: m[n] for n in routes}

    # each device on and off again
    for dev in devices:
        what = '%s from %s' % (dev, start)
        fe, d = pcm_of(dev)
        x = dict(m)
        run(x, devices[dev]['on'], what + ', enabled', [(fe, d)])
        expect(x, dev, what)
        run(x, devices[dev]['off'], what + ', disabled', [(fe, d)])
        check({n: x[n] for n in routes} == verb_state, what + ': disabled, the verb\'s routes again')
        if dev in OUTPUTS:
            check(all(x.get(s) != '1' for s in OUTPUTS.values()), what + ': disabled, no output on')
        run(x, verb_off, what + ', verb off')
        check(all(x[n] == '0' for n in routes), what + ': verb off, every route off')

    # from a device to a conflicting one (ACP disables, then enables)
    for a, b in itertools.permutations(devices, 2):
        if b not in devices[a]['conflicts'] and a not in devices[b]['conflicts']:
            continue
        what = '%s to %s from %s' % (a, b, start)
        fe, d = pcm_of(b)
        x = dict(m)
        run(x, devices[a]['on'], what, [(fe, d)])
        run(x, devices[a]['off'] + devices[b]['on'], what, [(fe, d)])
        expect(x, b, what)

# the verb's DisableSequence takes back each route its EnableSequence set
set_on = {n for n, v in verb_on if norm(v) == '1' and n in routes}
set_off = {n for n, v in verb_off if norm(v) == '0' and n in routes}
check(set_on == set_off, 'the verb\'s routes on = its routes off (%s / %s)' % (sorted(set_on), sorted(set_off)))
# the BootSequence starts with no route on
m = booted()
check(all(m[n] == '0' for n in routes), 'the BootSequence: every route off')
# the calls' own routes stay a13-speechd's
check(not [n for n in controls if 'PCM_2' in n], 'no PCM 2 (call) route in the UCM')
# the amplifier's level in range (AW88230_VOL_STEPS)
aw = glob.glob(os.path.join(TOP, 'mainline/patches/*ASoC-codecs-add-the-Awinic-AW88230*.patch'))
steps = None
if aw:
    with open(aw[0]) as f:
        s = re.search(r'#define AW88230_VOL_STEPS\s+(\d+)', f.read())
        steps = int(s.group(1)) if s else None
for n, v in set(every):
    if n == 'Speaker Volume':
        check(steps is not None and 0 <= int(v) <= steps, 'Speaker Volume %s in 0..%s' % (v, steps))

# ---- alsa-lib's own parser, when alsaucm is there ----

alsaucm = shutil.which('alsaucm')
if not alsaucm:
    print('test-a13-ucm: (no alsaucm: alsa-lib\'s parse skipped)')
else:
    with tempfile.TemporaryDirectory() as tmp:
        os.makedirs(os.path.join(tmp, 'conf.virt.d'))
        os.makedirs(os.path.join(tmp, 'Samsung/sm-a137f'))
        with open(os.path.join(tmp, 'ucm.conf'), 'w') as f:
            f.write('Syntax 4\nUseCasePath.virt {\n\tDirectory "conf.virt.d"\n\tFile "${OpenName}.conf"\n}\n')
        shutil.copy(CARD_CONF, os.path.join(tmp, 'conf.virt.d/SM-A137F.conf'))
        with open(verb_file) as f, open(os.path.join(tmp, 'Samsung/sm-a137f/HiFi.conf'), 'w') as g:
            g.write(f.read().replace('${CardId}', 'SMA137F'))
        env = dict(os.environ, ALSA_CONFIG_UCM2=tmp)
        r = subprocess.run([alsaucm, '-c', 'SM-A137F', 'dump', 'text'], env=env,
                           capture_output=True, text=True, timeout=20)
        if check(r.returncode == 0 and 'Verb.HiFi' in r.stdout,
                 'alsa-lib parses the UCM (%s)' % r.stderr.strip().replace('\n', ' / ')):
            got = dict(re.findall(r'Device\.(\w+) \{.*?(?:Playback|Capture)PCM (\S+)', r.stdout, re.S))
            want = {k: (v['values'].get('PlaybackPCM') or v['values'].get('CapturePCM')).replace('${CardId}', 'SMA137F')
                    for k, v in devices.items()}
            check(got == want, 'alsa-lib\'s devices and PCMs are the ones read here (%s)' % got)

print('test-a13-ucm: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
