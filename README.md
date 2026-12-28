# jamstate

An open-source AI backing band that follows a song's structure and reacts to
what you play. It borrows adaptive-music tricks from games (vertical
layering, horizontal resequencing, bar-quantized transitions, stingers) and
puts a language model in the bandleader's chair.

It runs in the browser: open the page, plug in a MIDI keyboard (or use the
computer keyboard), press Start and play. The band counts you in and plays
in the song's genre (funk, blues rock or jazz): swung or straight, with
ghost notes, fills, moving bass lines and voice-led comping, on sampled
instruments with a mix per genre. Each song says who plays (a jazz trio on
brushes, upright and piano; a blues band with organ and crunch guitar), and
you can change the lineup or swap a sound while it plays. Go sparse
and the band lays back into half time; dig in and it builds; stop and the
drums drop out; press **End song** and it finishes the phrase and ends.
Every decision shows on screen with its reason, and every jam is recorded
so it can be replayed.

It needs no server and no GPU: the page plays on its own, with a rule-based
bandleader or a language model (Claude with your key, or a local model on
your own machine). All timing stays in the browser, so a slow or missing
model never makes the music stutter.

![jamstate Stage view](docs/images/stage.png)

## Quick start (Docker)

```bash
docker compose up --build                       # the page and the companion server
docker compose --profile local-llm up --build   # plus a local model (Ollama) as bandleader
```

Then open http://localhost:8765 in Chrome or Edge. Relay keys go in `.env`
(see `.env.example`); GPU and model options are in
[deploy/README.md](deploy/README.md).

## Quick start (laptop only, no LLM)

```bash
cd web
npm install
npm run dev
```

Open http://localhost:5173 in Chrome, press **Start**. No keyboard handy? Set
**Pretend player** to *demo script* and watch the band react to a scripted
player going sparse → busy → silent.

Computer keys: `A`–`'` are white keys, `W E T Y U O P` black keys, `Z`/`X`
change octave, hold `Shift` to play loud (energy is velocity plus density).

## Static build, no server

`npm run build` writes a static, relative build to `web/dist`. Copy it to any
web host or folder and it plays with the rule bandleader, keeps your sessions
in the browser, and needs nothing else
([ADR-0015](docs/decisions/0015-no-server-required.md)). Web MIDI needs HTTPS
or localhost. Voice cues need the speech model in the build: run `npm run
fetch-models` before `npm run build` (it isn't in the repo).

## The leader eval

How do you know a bandleader is any good? jamstate scores each brain on
scripted jams. A pretend player goes sparse, stops, comes back, builds, holds
notes, plays outside or rushes. The brain under test leads the real band
engine, and checks on what the band actually does (intensity, layers, feel,
section, tempo) pass or fail.

- **Spec:** [docs/eval/scenarios.md](docs/eval/scenarios.md). 35 scenarios in
  follow, phrasing, harmony and rhythm, tempo, cues, leading (arc,
  personality, genre, trading) and guitar jams, each with its must and
  must-not checks.
- **Runner:** [`web/scripts/eval.ts`](web/scripts/eval.ts), which runs every
  scenario × song (funk, blues rock, jazz) × 3 seeds × brain and writes
  `summary.md` and `results.json`. The checks are encoded in
  [`web/src/core/eval/scenarios.ts`](web/src/core/eval/scenarios.ts).
- **Results:** [docs/eval/results/](docs/eval/results/), one folder per
  release.

Latest results (score = checks passed / checks, mean over runs; *sparse* =
the scenarios where the player lays back):

| Brain | Score | Sparse | p95 latency | Run |
|---|---|---|---|---|
| Rules (in the page) | **0.99** | 0.99 | 0 ms | [v0.4](docs/eval/results/v0.4/summary.md), 606 runs |
| Qwen3-30B-A3B (local GPU, llama.cpp) | **0.95** | 0.85 | 1,021 ms | [v0.4](docs/eval/results/v0.4/summary.md), 606 runs |
| Rules, player heard as guitar audio | **0.98** | | | [v0.5-guitar](docs/eval/results/v0.5-guitar/README.md), 312 runs |

The rule leader was developed alongside these scenarios, so it is the bar
an LLM brain has to clear rather than a neutral baseline. Cloud brains (Claude,
Jev) were compared on recorded sessions in the
[bake-off](docs/bakeoff/README.md).

Run it yourself. You need Node 22, and no GPU or server:

```bash
cd web && npm ci
npm run eval -- --brains rules                                    # about a second, no key
ANTHROPIC_API_KEY=sk-ant-... npm run eval -- --brains rules,claude   # add Claude (cloud)
JAMSTATE_LLM_KEY=... npm run eval -- --brains openai \
  --url https://api.openai.com/v1 --model <model>                    # any OpenAI-compatible endpoint
npm run eval -- --brains openai --url http://127.0.0.1:11434/v1 --model leader   # a local model (Ollama)
npm run eval -- --brains rules --only E1,E5 --songs late-set      # a subset
```

Results land in `web/eval-out/` (`--out` to change). Add `--input audio` to
render the player as a guitar and hear it through the audio listener.
`--seeds`, `--parallel` and `--listening` are described at the top of the
runner.

## The band and its sound

Under **Band**, pick a lineup (the song's, the genre's, or one of the genre's
alternatives) or build your own: each part (drums, bass, keys, guitar, pad,
percussion) on or off, its instrument, volume and pan. Changes land on the
next bar, also mid-song, and are recorded with the jam. Instruments are
samples rendered from MuseScore General (MIT), 2.7 to 3.5 MB per default
lineup, loaded when needed and kept in the browser
([samples.md](docs/samples.md), [ADR-0018](docs/decisions/0018-lineups-and-sound.md)).
MIDI out sends each part on its own channel (keys 3, guitar 4, pad 5,
drums 10, percussion 11). `npm run sound-check` renders songs in headless
Chrome and checks levels, clipping and switches; `--clips <dir>` writes MP3s.

## Picking the bandleader's brain

Under **Bandleader**, pick a brain
([ADR-0016](docs/decisions/0016-brain-providers.md)). Keys are stored in this
browser only and sent only to that provider. **Test** asks it once.

| Brain | Needs | Notes |
|-------|-------|-------|
| Rules | nothing | the fallback, and what plays when Jev can't be reached |
| OpenAI-compatible | an endpoint | a local model through the server's relay (`api/relay/llm`, the default), Ollama (`http://localhost:11434/v1`, with `OLLAMA_ORIGINS` set to the page's origin), or OpenAI |
| Claude | an Anthropic API key | called from the page; model `claude-haiku-5-5` by default, editable |
| Jev | a TypeSafe API key, or the server's | **the default** (won the [bake-off](docs/bakeoff/README.md)). TypeSafe blocks calls from web pages, so it goes through the jamstate server's relay (`api/relay/jev`); with no server the page plays with rules |

Only the LLM brains can write charts from a description (**Write**).

## Leading the band yourself (v0.3)

- **Cues**, keys **1–7** while playing (or the buttons under **Cues**):
  1 next section, 2 drums/perc break, 3 drums/perc only, 4 build, 5 take it
  down, 6 one more chorus, 7 end song. Level cues land on the next bar, form
  cues on the next phrase, and for a phrase after one lands the bandleader
  can't undo it ([ADR-0020](docs/decisions/0020-cues-and-lockout.md)).
- **Follow my tempo** (off by default): the band follows your beat, within
  5% of the chart tempo, at most 1% per bar, changing on bar lines. Off, it
  keeps the chart tempo.
- **Listening** under Bandleader: switch on what the bandleader hears beyond
  your energy (song position, rhythm, harmony, phrasing, dynamics;
  [ADR-0019](docs/decisions/0019-listening-layer.md)). Every brain gets the
  same summary; the overlay's "hearing" line always shows all of it.
- **Fretboard** under You: guitar (frets 0–15), piano (two octaves that
  follow where you play) or off, in two modes. **Scale** (the default) holds
  one scale for the whole song, picked from its key and genre (A blues for
  Blues in A, F minor for Night Shift, B♭ major for Late Set), with the
  current chord's tones lit on top; a ring marks a chord tone outside the
  scale. **Changes** shows each chord's tones strong and the genre's scale
  for that chord faint, the next chord fading in on the beat before it
  changes. Either way your notes show green (chord tone), yellow (colour) or
  red (outside).

## How the bandleader leads (v0.4)

- **Personality** under Bandleader: steady (moves only when you clearly
  change, one thing at a time), supportive (the default: follows you
  closely) or adventurous (adds its own colour: a fill, a part laying out and
  coming back, a feel change). It sits inside what suits the genre, so
  adventurous funk still moves less than adventurous jazz, and it sets the
  governor's waiting times, so every brain is held to it
  ([ADR-0021](docs/decisions/0021-leading-layer.md)).
- **Genre taste:** each genre pack says how its bandleader behaves. Funk
  locks the groove and changes texture (a part in or out) rather than level
  or feel; blues rock builds each time round and marks lifts with crashes;
  jazz stays conversational, lets the piano lay out and come back, and takes
  each chorus up or down.
- **The song arc:** the page remembers what each section did and plans the
  next time through it the genre's way, so the second chorus isn't a copy of
  the first. The overlay's "plan" line shows it. Following you still comes
  first.
- **Trading fours**, key **8** (or **Trade fours** under Cues): play a
  phrase, lay out, and a band instrument answers in the next four bars, on
  your rhythm and the genre's scale (in jazz the drums go first, then the
  piano); come back in and it hands back. Off, laying out means you stopped,
  as before ([ADR-0022](docs/decisions/0022-trading-fours.md)).

## Playing a guitar (v0.5)

Plug a guitar (or a bass, a mic, anything) into an audio interface and pick
it under **You → Audio in**, with the **Channel** it's on (on a Scarlett Solo,
2 is the instrument input and 1 the mic). Wear headphones and listen to your
instrument through the interface's direct monitoring; the page doesn't sound
what it hears (**hear input** routes it through the page for interfaces
without direct monitoring). **Calibrate** once per input: two seconds of
silence (the noise gate), soft playing and hard playing (how hard maps to
velocity), then a note on each of eight clicks (the input delay).

**Hears** picks what the input listens for: single notes (lead lines), chords
(comping) or auto. Under the fretboard, pick your **Tuning** (standard, half
step down, drop D, DADGAD, open G, open D, bass) and **left-handed** for a
mirrored neck; a note you play lights one place on the neck, near where your
hand has been. A strum is heard as a chord (leaning a little to the chart's)
and lights a real shape near your hand; a muted chuck right after it repeats
the chord ([ADR-0024](docs/decisions/0024-chord-detection.md)). Playing to
speakers with a mic? Tick **speakers: gate the band**: the page takes the
band's own sound out of what the input hears, learning your room as the jam
goes ([ADR-0025](docs/decisions/0025-bleed-gating.md)).

**Voice cues** says the cues instead of pressing them: pick the device and
channel your mic is on (a Scarlett Solo's input 1) and say "take it down",
"build it up", "one more chorus", "end the song", "drums only", "next
section", "trade fours" or "stop trading". Recognition runs in the page
(Vosk with a grammar of just these phrases), so nothing leaves the machine;
the 40 MB model loads the first time. A cue lands about a quarter of a
second after you say it and is recorded as said
([ADR-0026](docs/decisions/0026-voice-cues.md)).

What you play becomes notes, like MIDI, so everything the band listens for
works on guitar ([ADR-0023](docs/decisions/0023-audio-input.md)). A hit with
no pitch to hear (a muted strum, a slap) is a note with pitch -1: it counts
for energy, density, rhythm and phrasing, not harmony. Audio jams record and
replay like MIDI ones; tick **keep the audio** under Session to keep what the
input heard (16 kHz WAV, about 2 MB a minute), downloaded and synced to the
server beside the session, so the detector can be re-run over it.

```bash
cd web
npm run guitar -- sim public/charts/night-shift.json "busy:8,silent:4" take.wav --channels 2 --on 2   # a rendered guitar take
npm run audio-check   # headless Chrome with that take as the microphone (after npm run build)
npm run guitar-eval -- pitch   # onsets and pitch on synthesised lines and GuitarSet (~/.local/share/jamstate/guitarset)
npm run guitar-eval -- chords  # chords: the chroma against Basic Pitch on strums and GuitarSet comping
npm run chords-browser         # both chord front ends' cost in headless Chrome
npm run guitar-eval -- bleed   # the bleed gate: the band through a simulated room, gate off and on
npm run fetch-models           # the speech model for voice cues, into public/models/ (before npm run build)
npm run guitar-eval -- voice   # voice cues: Piper phrases over the band and guitar (PIPER, VOSK_PYTHON)
npm run voice-check            # headless Chrome: a synthesised voice on input 1 says cues during a jam
npm run eval -- --brains rules --input audio   # the leader eval with the player heard as guitar audio, J1–J3 included
```

## Stage & session recap (v0.6)

The page opens straight onto a **Stage view** sized to read from a music stand
(desktop or tablet): a beat-synced chord display with **next-chord preview**
and bar playhead sweep, proportional form timeline, live **musician cards**
(with hit pulses, laying-out and soloing states, and inline **M** mute / **S**
solo / volume controls), a glanceable bandleader thought bubble, a floating
toast for voice and keyboard cues, and a full-width fretboard with inline
tuning and mode controls.

Setup, song/lineup editing, bandleader settings and saved sessions live in a
collapsible 4-tab **Studio** drawer (**Song & Band**, **Setup**, **Leader**,
**Sessions**) so they stay out of the way while playing.

After a jam stops, open **View Recap** (or **Recap** on any saved session) for
an interactive SVG timeline of band intensity vs. your energy with move and
cue pins — click any bar or move to jump exact replay to that bar, get an
instant or LLM-written summary, and export the jam as a multi-track **MIDI**
file (`.mid`), a stereo **WAV** mixdown (`.wav`, optionally mixing in kept
guitar audio), or session **JSON**.

| Studio drawer | Session recap |
|---|---|
| ![Studio drawer](docs/images/studio-drawer.png) | ![Session recap timeline](docs/images/recap.png) |

<details>
<summary>Tablet / music-stand portrait layout</summary>

![Tablet Stage view](docs/images/stage-tablet.png)

</details>

## Follow Me & Song Creator (v0.7)

Toggle **Follow Me** on the top bar to jam without a chart. Start playing a
riff, melody or chord progression (MIDI, computer keys, or guitar audio): the
band latches onto your tempo from cold onsets, infers key and per-bar chords
(supporting both polyphonic comping and single-note melody harmonization),
predicts upcoming chords with a genre-aware harmonic transition model, and
automatically detects repeating 2/4/8-bar loops. Press **Lock loop** to hold a
detected progression while you solo freely over it, break out onto a new chord
to pivot, or click **Save as song** to turn the jam into an editable chart.
Every live chord change is stamped into `Engine.controls`, so Follow Me jams
replay deterministically and export cleanly to MIDI and WAV.

Open **Song Creator** (from **Studio → Song & Band**) to build or edit songs
visually with live schema validation: title/tempo/key/genre metadata, an
interactive form builder, 4-column bar chord grids, **Play in chords** over a
click track to capture a progression straight from your instrument, optional
text-to-song drafting, and browser-saved custom songs alongside the bundled
charts.

| Follow Me live strip | Song Creator |
|---|---|
| ![Follow Me on Stage](docs/images/follow-me.png) | ![Song Creator view](docs/images/song-creator.png) |

## Musicians that listen to each other (v0.7.1)

**Musicians listen to each other** (under **Studio → Leader**) is on by
default: every player in the band decides its own bar. They hear you, up to the last beat before the
bar is committed, and they hear each other. If you leave the same beat open at
the end of a riff, pass after pass, the drummer can catch it on the snare and
the keys leave it exposed. With guitar and keys both in, they share the
comping slots the way the genre does (in funk, keys take the beats and
eighths and guitar the sixteenths), so they don't play the same thing twice.
A short rest is a rest, not a solo.

**Allow chord substitutions** is a second switch, off by default, and it
needs the first. With it on, the band may play another chord when you do and
the genre allows it (jazz: a tritone substitute for a dominant that resolves,
such as D♭7 for G7). With it off the band keeps the written root, and the
keys play only the notes both chords share.

What you'll see and hear:

- A mute or solo on Stage still only changes the mix, but the band stops
  leaving room for a part you can't hear, and a recording keeps that.
- When the band plays a chord other than the written one, Stage and the
  recap show the chord it played with the written one beside it, and a
  short reason ("Keys left beat four to the drums").
- Play softer than you usually do and the band comes down with you from the next
  bar, whatever the bandleader has in mind, and back up when you do
  ([ADR-0028](docs/decisions/0028-following-loudness.md)).
- A note you play after the band has committed the next bar first shapes the
  bar after that. Follow Me pivots still land about two bars after you play a new
  chord.
- Both switches take effect from the next bar and are remembered in the
  browser. Recordings keep what each musician decided, so they replay, seek
  and export exactly as played.

([ADR-0027](docs/decisions/0027-musician-policies.md),
[test plan](docs/testing/v0.7.1.md))

With a GPU at hand, Dom and June can also play from models trained on real
bands ([neural musicians](docs/neural-musicians.md)).

## With the jamstate server (optional companion)

```bash
# a model server: any OpenAI-compatible one (Ollama, llama.cpp, vLLM; see deploy/README.md)
ollama pull qwen3:30b-a3b-instruct-2507-q4_K_M && ollama cp qwen3:30b-a3b-instruct-2507-q4_K_M leader

# companion server: serves web/dist, relays the page's brain calls to the model and to Jev
cd web && npm ci && npm run build && cd ..
pip install -e server
python -m jamstate_server --static web/dist --llm-url http://127.0.0.1:11434/v1 --model leader --port 8765
```

Then pick **OpenAI-compatible** under Bandleader (the default endpoint,
`api/relay/llm`, goes through this server to the model). For Jev, set
`TYPESAFE_API_KEY` in the server's environment, or paste your key in the page. Web MIDI needs a secure
context: http://localhost counts, and from another machine use an SSH tunnel
(`ssh -L 8765:127.0.0.1:8765 <host>`) or an HTTPS reverse proxy. The
bandleader model is Qwen3-30B-A3B-Instruct-2507
([ADR-0011](docs/decisions/0011-bandleader-model.md): p95 about 0.85 s, 0.4
bars at 112 bpm, on a GPU); smaller models and CPU-only setups are covered in
[deploy/README.md](deploy/README.md). For development, run `npm run dev` and
point Vite at a server with `JAMSTATE_API=http://<host>:8765 npm run dev`.

If a brain is slow or down, the page falls back to the in-page rule leader
after three failures and switches back as soon as the brain answers again.

## Playing the band through a DAW

Set **MIDI out** to a port your DAW listens to and untick **built-in sound**.
Each part has its own channel on that port:

| Part | Channel | Notes |
|------|---------|-------|
| bass | 2 | low register, about G0–G1 in Ableton's names |
| chords | 3 | voicings per genre: funk stabs about C4–G5, jazz shells about D3–A#4, rock triads about G3–D5 |
| drums | 10 | General MIDI: kick 36, side stick 37, snare 38, clap 39, closed hat 42, pedal hat 44, open hat 46, toms 45/47/50, crash 49, ride 51, ride bell 53 |

Ableton's Drum Rack kits use the General MIDI layout, with the kick on C1.
Your own playing isn't sent to MIDI out.

On macOS, the IAC bus is the easiest port. Open **Audio MIDI Setup**, then
**Window → Show MIDI Studio**, double-click **IAC Driver** and tick **Device
is online**. On Windows, a virtual port from loopMIDI does the same; on
Linux, ALSA's `snd-virmidi`. Quit and reopen Chrome so it sees the new port. In Ableton, turn
on **Track** for the IAC input under Settings → Link, Tempo & MIDI. Then make
three MIDI tracks with MIDI From set to the IAC bus, on channels 2, 3 and 10,
with Monitor set to In. A loopback port echoes the band back in, so with MIDI
in on "all inputs" the page skips any input named like the selected MIDI out.

## How it works

```
 browser                                                         brain (page, cloud or local)
 ──────────────────────────────────────────────────────────      ────────────────────────────
 MIDI in / keys ─► player features (per bar) ─► summary/N bars ─► brain provider
                                                    │   (rules · OpenAI-compatible · Claude · Jev;
                                                    │    prompt + move checks in the page)
 rule leader (fallback) ─────────────────┐          ▼ moves (JSON)
                                         ▼
                           move governor (validate, TTL, dwell, deadband, quantize)
                                         ▼
 SLOW  arranger: form position, section, intensity, layers, feel, stingers
 MID   groove generators: next bar per part from the genre pack, committed a beat early,
       then swing + humanize
 FAST  scheduler on AudioContext.currentTime, 100 ms lookahead, Worker timer
          ├─► built-in Web Audio synth
          └─► Web MIDI out (DAW / hardware)
 overlay: section, bar, chord, intensity, layers, last move + reason
```

- **Fast layer** (`web/src/core/transport.ts`): plays committed bars on the
  audio clock. It never computes music.
- **Mid layer** (`web/src/core/groove.ts`, `feel.ts`): one generator per part
  role, reading its vocabulary from the genre pack (`genres/*.json`): step
  patterns per intensity level with variations, ghost notes, fills, ride or
  hat by section, bass degrees with approaches or a walking line, comping
  rhythms with voice-led voicings. Swing and humanize are applied after, seeded
  so a session replays note for note. Bar N+1 is committed at the start of bar
  N's last beat; a generator that misses the deadline repeats its previous bar.
- **Slow layer** (`web/src/core/engine.ts`, `rules.ts`, `web/src/leader/`):
  the bandleader proposes moves every few bars; the governor decides if and
  when they land.

Design notes and decision records: [docs/architecture.md](docs/architecture.md)
and [docs/decisions/](docs/decisions/README.md).

### Moves

| Move | Argument | Lands on |
|------|----------|----------|
| `set_intensity` | 0–1 | eased over the next bars, max 0.2 per bar |
| `add_layer` / `drop_layer` | drums, bass, chords | next bar (2-bar dwell per part) |
| `jump_to_section` | section name | next phrase boundary, after 4 bars in the section |
| `extend_section` | 1–16 bars | current section (capped at its length) |
| `change_feel` | normal, half_time, double_time | next bar (4-bar dwell) |
| `fire_stinger` | fill, crash, riser | next bar (one per phrase) |
| `end_song` | – | the end of the current phrase: ritardando, final hit on the next downbeat. The player's move only (button); the LLM can't end a song |

Each move carries a `reason` for the overlay. Moves older than 8 bars when
they arrive are dropped. All numbers live in `DEFAULT_GOVERNOR` in
`web/src/core/engine.ts`. The JSON schema is
[schema/moves.schema.json](schema/moves.schema.json).

### Charts

A chart is a song skeleton, never audio
([schema](schema/chart.schema.json), examples in `web/public/charts/`):

```json
{
  "version": "0.1", "title": "Night Shift", "bpm": 112, "time_sig": "4/4", "key": "F minor",
  "genre": "funk", "swing": 0.15, "count_in": 1,
  "sections": [
    { "name": "intro", "bars": 4, "chords": ["Fm", "Db", "Ab", "Eb"], "intensity": 0.3 },
    { "name": "outro", "bars": 4, "chords": ["Fm Eb", "Db C7", "Fm", "Fm"] }
  ],
  "form": ["intro", "outro"]
}
```

Chords cycle one per bar; an entry with a space splits the bar. `intensity`
is an optional per-section hint. `genre`, `swing` and `count_in` are
optional, and a section can set its own `swing` and `cymbal` (`hat` or
`ride`); see [ADR-0013](docs/decisions/0013-chart-format-v0.1.md). In the
page you can pick a bundled chart, load a JSON file, edit the JSON, or ask
the LLM to write one from a description, and switch the genre and swing
live.

### Genres

A genre pack (`genres/*.json`, [schema](schema/genre.schema.json),
[ADR-0012](docs/decisions/0012-genre-pack-format.md)) holds how the band
plays a style: drum, bass and comping patterns per intensity level, swing,
humanize, fills and the ending; from v0.2 the lineups and mix, from v0.3
what the band listens for, from v0.4 how its bandleader leads (`leading`).
v0.1 ships funk, blues rock and jazz. Every
file in the folder is picked up at build time, so a new genre is a new file.
`npm run dump -- public/charts/late-set.json jazz 8 0.7` prints what the band
plays, bar by bar.

### Sessions

Every jam is recorded: the chart, genre, seed, your notes, every move and
genre or swing switch, and a hash of what the band played in each bar
([ADR-0014](docs/decisions/0014-session-recording.md)). After you stop,
**Download** it or **Sync to server** (`~/.local/share/jamstate/sessions` on
the server's host).
Open one under **Replay**: **Check** replays it offline and confirms every
bar plays the same; **Play** plays it back with your recorded notes. With
the musicians on, a session also keeps what each musician decided in each
bar, so a replay is exact even after the policies change. From the command
line:

```bash
cd web
npm run replay -- ~/.local/share/jamstate/sessions/<file>.json                 # exact replay, exit 1 on a mismatch
npm run replay -- <file>.json --leader rules                                    # same playing, rule leader decides again
npm run replay -- <file>.json --compare --musicians off                        # run the musicians again (or another version); lists the bars that differ
npm run replay -- <file>.json --leader openai --url http://127.0.0.1:8080/v1   # or any brain: openai, claude, jev (keys from env)
npm run bakeoff -- <sessions dir> --brains rules,jev,openai --label local       # the brain bake-off (docs/bakeoff/)
npm run blind                                                                   # blind A/B of the musicians' listening from your synced jams (docs/testing/v0.7.1.md)
```

## Repository layout

| Path | What |
|------|------|
| `web/` | the browser app (TypeScript + Vite). Engine in `web/src/core/` is DOM-free and unit tested |
| `server/` | `jamstate_server`: optional Python stdlib companion (static app, brain relays `/api/relay/llm` and `/api/relay/jev`, session sync `/api/sessions`, with a jam's audio at `/api/sessions/<name>/audio`) |
| `genres/` | genre packs (funk, blues rock, jazz), read by the page and the server |
| `schema/` | JSON schemas for charts, genre packs and bandleader moves, shared by both sides |
| `deploy/` | self-hosting: Docker, model servers, latency benchmark, HTTPS, systemd |
| `localbrain/` | small decision models (Laya) that run on the player's machine |
| `docs/` | architecture and decision records |

## Development

```bash
cd web
npm test            # engine, governor, groove generators, feel, sessions, rule leader, transport
npm run typecheck
npm run simulate    # headless run of the demo script, one line per bar
npm run simulate -- public/charts/blues-in-a.json "busy:12,silent:6,sparse:6"

cd ../server
pip install -e '.[test]'
pytest
```

## Status and roadmap

v0 (hands-on tested 2026-10-30, see [docs/testing/v0.md](docs/testing/v0.md)):
browser app, typed or LLM-written chart, drums, bass and chords, rule and LLM
bandleaders reacting to energy, built-in sound and Web MIDI out, overlay.

v0.1 Groove (hands-on test plan in [docs/testing/v0.1.md](docs/testing/v0.1.md)):
genre packs for funk, blues rock and jazz, swing and humanize, moving bass
lines and walking bass, ghost notes, fills and ride/hat by section, comping
with voice leading, count-in and endings, session recording and replay.

v0.2 Sound and lineup (done 2026-11-08, see [docs/testing/v0.2.md](docs/testing/v0.2.md)):
sampled instruments with a mix per genre, guitar, pad and percussion parts,
and a lineup per song you can change while playing.

v0.3 Listening and leading (done 2026-11-09, see [docs/testing/v0.3.md](docs/testing/v0.3.md)):
a leader eval that scores every brain on scripted scenarios
([docs/eval](docs/eval/scenarios.md)), five switchable listening groups,
cues on keys 1–7, opt-in tempo following, and a fretboard / piano view with
a scale mode and a changes mode.

v0.4 Leading (done 2026-11-14, see [docs/testing/v0.4.md](docs/testing/v0.4.md)):
genre taste and a personality for the bandleader, a song arc so a section
played again differs the genre's way, trading fours on key 8, and the Qwen
prompt tuned against the eval.

v0.5 Guitar (built 2026-11-14, waiting on the hands-on tests in
[docs/testing/v0.5.md](docs/testing/v0.5.md)): play a guitar through an
audio interface and the band follows, with no MIDI. Notes and strummed
chords show on the fretboard (left-handed and other tunings), a gate keeps
the band's own sound out of the mic, and spoken cues work like the keys.

v0.6 Stage (built 2026-11-24, automated checks passing, waiting on hands-on
play testing): Stage-first performance view (beat-synced chord & next-chord
display, proportional form timeline, live musician cards with mute/solo/volume
and hit pulses, cue toast, full-width fretboard), collapsible 4-tab Studio
drawer, and post-jam Session Recap with seekable SVG timeline, instant/AI
summary, and MIDI + WAV mixdown export.

v0.7.1 Musicians (built 2026-11-30, waiting on the hands-on test in
[docs/testing/v0.7.1.md](docs/testing/v0.7.1.md)): an opt-in setting where each
instrument has its own memory and policy, hears you and its peers up to the
commit deadline, and the band settles what it shares: a drum catch, keys that
leave it room, a comping split between keys and guitar, and the chord it
plays. Sessions keep each bar's decisions and replay exactly.

The plan for the releases after this is in [docs/roadmap.md](docs/roadmap.md).

Not yet: Ableton Link (needs a local bridge, browsers can't do UDP),
motif-aware reactions. Later: audio → chart on a local GPU
(Demucs, allin1, chord recognition), a generative mid layer under the same
commit deadline, Magenta RealTime audio mode, remote jams.

## License

Apache License 2.0. See [LICENSE](LICENSE).
