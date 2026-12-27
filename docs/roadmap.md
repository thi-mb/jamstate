# Roadmap

What comes after v0: small releases in four phases, ending in a
public v1.0. Each release has a goal you can hear or see, a scope, and a
"done when" list written like the v0 test plan
([testing/v0.md](testing/v0.md)). A release is finished when its
hands-on test passes, not when the code merges.

Status: v0.1–v0.5 **agreed** (2026-10-31; v0.1–v0.4 done, v0.5 awaiting
hands-on guitar tests). Post-v0.5 sequence (v0.6–v0.9) **proposed**
(2026-11-24). A few smaller open points are at the end.

**Next on Stage** (agreed 2026-12-17) — [direct the camera, polish Side B and redesign the interface](#the-live-band).
[Improving the built-in instruments](#built-in-instrument-sound) is a future
priority. These items have no assigned release numbers yet.

## The shape of it

jamstate is three things: a **band** that plays, a **bandleader** that
listens and decides, and **your music** (what you play and what you play
over). v0 proved the loop works end to end. The roadmap makes each of the
three good, then pushes beyond fixed patterns and charts:

1. **The band sounds like a band** (v0.1–v0.2). Nothing else lands in a demo
   if the band sounds like a sequencer, and everything later is heard
   through it.
2. **The bandleader listens and leads** (v0.3–v0.4). First give it more to
   hear, then make it decide well with that, measured by an eval set.
3. **Your music** (v0.5–v0.7). Play any instrument, play from a real stage
   view, and jam freely without a written chart.
4. **Musical intelligence** (v0.7.1–v0.9; v0.7.1 is built, the rest *proposed*).
   Each instrument first learns to listen to the others. Retrieval over musical vocabulary, stateful
   workflows around the jam, and a custom symbolic transformer can then supply
   ideas and notes under the same commit deadline.

Four things run through every release:
- **The v0 rules hold.** The music never stutters, the browser owns time,
  the bandleader is an advisor that can vanish, every move lands on a boundary
  and carries a reason ([architecture.md](architecture.md#design-principles)).
  New inputs (voice, guitar, tempo) are features or moves through the
  governor, never a second clock.
- **Each release ships its own UI.** v0.6 upgrades the whole stage view
  ahead of Follow Me and later releases, so guitar testing and demos run
  from a playable screen.
- **No server required.** The page runs alone with the rule leader and
  pattern groove; optional server features (LangGraph companion, RAG store,
  GPU neural mid-layer) plug behind the same `BrainProvider` and
  `PartGenerator` contracts and fall back cleanly if absent or late
  ([ADR-0015](decisions/0015-no-server-required.md),
  [ADR-0016](decisions/0016-brain-providers.md),
  [ADR-0017](decisions/0017-one-core-thin-shells.md)).
- **Genres.** A genre is more than a groove: it decides how the band
  composes, who's in it, how it's produced, and how the leader behaves.
  Every release adds its layer to the same genre packs; see
  [Genres](#genres).

## Genres

A **genre pack** is one data file (plus samples) that every layer reads. It
starts small in v0.1 and each release fills in its part, so by v1.0 a genre
changes everything about how the band plays and sounds.

| Layer | What the genre sets | Added in |
|-------|---------------------|----------|
| Composition | Groove vocabulary per part (drum patterns, bass lines, comping), swing and feel, typical forms and progressions, fills and endings, how intensity levels differ | v0.1 |
| Instrumentation | Default lineup and alternatives (jazz trio vs funk band vs rock four-piece vs bossa duo), which parts exist at all | v0.2 |
| Production | Sounds per part, mix and effects (dry and tight vs roomy, tape saturation, reverb size, drum tuning, sidechain), loudness | v0.2 |
| Listening | What counts as "busy" or "outside" for this genre (a bebop solo vs a blues solo), how strictly to keep tempo | v0.3 |
| Leading | The leader's moves and taste: jazz trades fours and stays dynamic, rock builds to big choruses, a ballad stays out of the way, funk locks the groove and changes little | v0.4 |
| Songs | Follow Me, song creator and RAG retrieval know the genre's forms and harmonic transitions ("bossa nova in D" gives a bossa form, chords and lineup) | v0.7–v0.8 |

The pack format is a decision record in v0.1, so genres can be added without
code once the engine supports the layers. The first three genres are
**funk, blues rock and jazz** (2026-10-31): they differ in swing,
harmony, lineup and how a bandleader behaves, so between them they test
every layer. The count stays at those three through v0.5: each release adds its layer to those same genres, and they act as
test cases that keep the engine from assuming one style. The remaining
genres are added before v1.0, when the format is stable and a new genre is
mostly data and samples. Target for v1.0: about five genres
that are clearly different (the first three plus, for example, bossa or
Latin and a ballad/soul style), picked by ear. Community genre packs after
v1.0.

## Where v0 left us

v0 is done and tested (11 of 12 pass). What it handed over:

- The instruments sound like simple digital synths (test 10, parked).
- The band plays straight and on the grid. Bass is quarter or eighth notes on
  the root, with one approach note into the next chord. Three fixed parts.
- Qwen follows the player only loosely; sparse playing gets mixed moves.
- The leader only sees energy, density, trend and silence. It can't hear
  harmony, phrasing, tempo, or a request from the player.
- Input is MIDI or the computer keyboard only. Charts are typed as JSON.
- Ableton Link ([ADR-0004](decisions/0004-ableton-link-deferred.md)) was
  never tested.

## Releases at a glance

| Phase | Release | Theme | Status | You'll notice |
|-------|---------|-------|--------|---------------|
| Band | **v0.1** | Groove | Done | The band swings, breathes, counts you in and ends songs properly |
| Band | **v0.1.1** | Standalone | Done | Nothing changes in the music; the page runs without the Spark and you pick the bandleader's brain |
| Band | **v0.2** | Sound and lineup | Done | Good built-in instruments, more of them, and you pick who plays on each song |
| Bandleader | **v0.3** | Listening | Done | The band hears your phrasing, harmony and tempo, takes cues from the keyboard, and the leader gets a score |
| Bandleader | **v0.4** | Leading | Done | The leader plans the whole song, has a personality, and trades fours with you |
| Your music | **v0.5** | Guitar | Built (testing) | Plug in a guitar (or anything with a mic) instead of MIDI, and talk to the band |
| Your music | **v0.6** | Stage | Proposed | A stage UI you can read from a music stand and film, with musician cards, collapsible studio controls and a session recap |
| Your music | **v0.7** | Follow Me & song creator | Proposed | Start playing with no chart and the band locks onto your tempo, key and chords — or build/edit a chart without touching JSON |
| Intelligence | [**v0.7.1**](v0.7.1-musician-policies.md) | A brain for each musician | Built (testing) | A drummer can answer your riff while bass holds the groove and keys leave the answer room |
| Intelligence | **v0.8** | Musical RAG & LangGraph | Proposed | A transposable vector store of progressions, licks and your past jams, plus an optional LangGraph companion (song architect, live RAG brain, post-jam coach) |
| Intelligence | **v0.9** | Custom neural band | Proposed | A custom symbolic transformer (conditioned on your playing + RAG context) writes musical trading-fours solos and responsive comping under the commit deadline |
| | **v1.0** | Public | Proposed | Repo goes public with ~5 genres, eval benchmarks across every brain, and a demo video |

How they depend on each other:

```mermaid
flowchart LR
  v01[v0.1 Groove<br/>+ record/replay] --> v011[v0.1.1 Standalone<br/>+ brain bake-off]
  v011 --> v02[v0.2 Sound and lineup]
  v01 --> v03[v0.3 Listening<br/>+ eval set]
  v03 --> v04[v0.4 Leading]
  v02 --> v04
  v03 --> v05[v0.5 Guitar]
  v04 --> v06[v0.6 Stage<br/>+ recap]
  v05 --> v06
  v05 --> v07[v0.7 Follow Me<br/>+ song creator]
  v06 --> v07
  v02 --> v07
  v07 --> v071[v0.7.1 Musician policies]
  v07 --> v08[v0.8 Musical RAG<br/>+ LangGraph]
  v04 --> v08
  v08 --> v09[v0.9 Custom<br/>neural band]
  v071 --> v09
  v02 --> v09
  v09 --> v10[v1.0 Public]
```

The key links: session record/replay comes first (v0.1) because every later
release is tested with it; trading fours (v0.4) needs the phrasing signals
(v0.3) and a band instrument to solo on (v0.2); Stage (v0.6) comes right
after v0.5's hands-on guitar pass so Follow Me and demos run on a playable
stage screen; Follow Me (v0.7) needs pitch and chords from your input
(v0.5) and establishes the rolling live chart before adding neural
complexity; Musical RAG & LangGraph (v0.8) builds the transposable
vocabulary store and agent workflows on top of the eval harness; the custom
symbolic transformer (v0.9) conditions on that retrieved vocabulary and
slots behind the existing `PartGenerator` commit-deadline contract.

## Phase 1: the band sounds like a band

### v0.1: Groove

Status: built (2026-10-31), waiting on the hands-on test in
[testing/v0.1.md](testing/v0.1.md).

**Goal:** the band plays like people, not a sequencer. All engine work, in
`web/src/core`. How the instruments *sound* is v0.2.

Scope:
- **Session recording and replay** (foundation): record the player's input
  (events with beat stamps) and the band's state per bar to a file; replay
  it through the engine and any leader offline. Used from here on to check
  that groove changes don't break anything and, from v0.3, to score the
  leader.
- **Parts as data:** generators keyed by part *role* (drums, bass, keys, and
  room for more) instead of three hard-wired parts, so v0.2 can add
  instruments without touching the arranger.
- **Genre packs, composition layer:** the pack format (decision record) and
  the groove vocabularies for funk, blues rock and jazz. A song picks a genre;
  a section can override feel. Chart format v0.1, superseding
  [ADR-0010](decisions/0010-chart-format-v0.md) additively.
- **Feel in the chart and arranger:** `swing` (0 = straight, 0.66 = triplet
  swing), set by the genre and overridable per section.
- **Humanize:** per-part micro-timing (bass slightly behind, hats ahead or
  behind by style), velocity variation, accents. Seeded, so replays match.
- **Bass lines that move:** a vocabulary per style and intensity: root-fifth,
  octaves, chromatic and scale approaches, walking lines over long chords,
  rests and anticipations, ghost and dead notes at higher intensity, with
  variation so a 16-bar verse doesn't loop one bar.
- **Drums:** ghost notes, open-hat lifts, fills that vary by section and
  intensity, ride vs hat by section.
- **Chords:** comping rhythms per style, voice leading between chords.
- **Intros, endings and count-in:** the band counts you in, plays a pickup or
  intro, and ends on cue (ritardando, final hit, ring-out). New `end_song`
  move, landing on the next phrase.

Done when:
- Through MIDI out to Ableton (so the synth isn't judged), the band sounds
  like players.
- The same chart in two genres sounds like two different bands, through the
  same sounds. Swing at 0 and 0.66 are clearly different; the bass doesn't sound like all
  quarter or all eighth notes over a 16-bar section.
- A song starts with a count-in and an "end the song" cue gives a proper
  ending.
- A recorded session replays to the same band output twice.
- Unit tests pin the generators (seeded) and timing offsets stay inside the
  commit deadline ([ADR-0005](decisions/0005-bar-commit-deadline.md)).
- v0 tests 1–9 still pass.

### v0.1.1: Standalone

**Goal:** the page runs on its own and the bandleader is a brain you pick,
before new features land on the old shape
([ADR-0015](decisions/0015-no-server-required.md),
[ADR-0016](decisions/0016-brain-providers.md),
[ADR-0017](decisions/0017-one-core-thin-shells.md)).

- Static build that plays with no jamstate server.
- Prompt building and move checking move from `server/` into the page.
- Brain providers: rules (default), OpenAI-compatible (Qwen, Ollama),
  Claude, Jev. Keys stored on the player's machine.
- Sessions in browser storage, with download and import; saving to the
  Spark becomes optional sync.
- MIDI, audio input, storage and model runtime behind platform interfaces.
- **Brain bake-off** on the Spark: replay recorded sessions through each
  provider, measure latency, a blind test rates the moves; picks the
  default. Laya-in-the-browser spike alongside.

**Done when:**
- The static build plays from any host with the rules brain and no server.
- Each provider returns moves through the governor in a replayed session.
- The bake-off results are written up and the default brain is chosen.
- v0 and v0.1 tests still pass.

### v0.2: Sound and lineup

Status: done (2026-11-08). Signed off after playing it; live on the Spark. Test plan in
[testing/v0.2.md](testing/v0.2.md). Samples from MuseScore General (MIT),
rendered small ([samples.md](samples.md)); lineups as data
([ADR-0018](decisions/0018-lineups-and-sound.md)).

**Goal:** the built-in band sounds good with nothing installed, has more
instruments, and each song says who plays.

Scope:
- **Better built-in instruments (test 10):** sampled instruments (SoundFont/
  SFZ or a small CC0/CC-BY set) with velocity layers, round robins for drums,
  release tails, and a light mix bus (per-part EQ, compression, a shared
  reverb). Loaded lazily from the page's host and cached; the current synth plays
  until samples arrive or if they fail.
- **More instruments:** several sounds per part (bass: electric, upright,
  synth; keys: piano, electric piano, organ; drums: kit, brushes,
  electronic) and new parts with their own generators, built on v0.1's
  groove: rhythm guitar comping, pad/strings, percussion (shaker, congas).
- **Choose who plays on the track:** a `band` (lineup) field in the chart:
  which parts play, with which instrument, at what volume and pan. A lineup
  picker in the page that works live. `add_layer`/`drop_layer` cover every
  part in the lineup, and MIDI out gets one channel per part.
- **Genre packs, instrumentation and production layers:** each genre gets
  a default lineup, its sounds, and a mix preset (effects, room, drum
  tuning, loudness).
- Sample sizes and licenses are written down in `docs/` before a set is
  added.

Done when:
- A 30-second recording through the built-in sound is something you'd
  post (re-run test 10).
- You can pick upright bass + brushes + piano for one song and electric bass +
  kit + organ + guitar for another, and switch a part's instrument mid-song
  without a click or a dropped bar.
- Switching genre changes the lineup and the mix, and each genre's
  default sounds like that genre.
- The default lineup's samples stay under about 10 MB.

## Phase 2: the bandleader listens and leads

### v0.3: Listening

Status: done (2026-11-09). Signed off after playing it; the fretboard got a scale mode from the hands-on test, and real jams for the eval moved to v0.5. Scenarios for the eval are in
[eval/scenarios.md](eval/scenarios.md); test plan in
[testing/v0.3.md](testing/v0.3.md).

**Goal:** the leader hears more than loud/soft and busy/sparse, the player
can tell it things directly, and there's a way to measure whether it
decides well.

Order: the eval set comes first, so today's summary gets a baseline score
and every new signal has to show what it adds.

Scope:
- **Leader eval set** (first): scripted situations ("goes sparse for 8
  bars", "builds to the chorus", "stops", "calls and waits", "rushes"),
  each with the moves a good bandleader must or must not make inside a
  window of bars, checked on what the band actually does through the real
  governor. Built in TypeScript on the bake-off harness
  (`web/scripts/bakeoff.ts`), so it runs on any machine, the Spark
  included. Scores every reachable brain: rules, Jev, Claude, Qwen (and Laya
  when its server answers), per genre. This release gets the baseline;
  v0.4 improves it. Real jams join once a guitar can be played into it
  (v0.5).
- **More signals to the conductor** (added to the summary in
  [bandleader.md](bandleader.md)), one group at a time, each re-scored:
  - Song position: bars to the next section and what it is.
  - Rhythm: on-beat vs syncopated, the player's swing, pushing or laying
    back against the band's grid.
  - Harmony: how well the player's notes fit the chord and key (inside /
    colour / outside), weighted by duration.
  - Phrasing: phrase start/end, call-and-response gaps, held notes, a
    soloist "taking a chorus".
  - Dynamics: crescendo/decrescendo inside a phrase, not just per phrase.

  A **Listening** group under Bandleader has a checkbox per signal group:
  it sets what goes into the summary for every brain, starts where the eval
  says (a group that doesn't raise the score for any LLM brain starts off),
  is kept in the browser and recorded with the session. The overlay always
  shows every signal. The rule leader uses song position, phrasing gaps and
  outside playing.
- **Listening layer in the genre pack:** the scale per chord quality for
  each genre (blues and minor pentatonic for blues rock, dorian/mixolydian
  for funk, chord-scale and bebop scales for jazz) and the genre's "busy"
  thresholds. A decision record.
- **Cues from the player:** keyboard shortcuts 1–6 (next section, break,
  build, take it down, one more chorus, end song), each also a button; the
  **End song** button becomes cue 6. Break, build and take it down land on
  the next bar; next section, one more chorus and end song on the next
  phrase. Cues go through the governor with priority over the leader: for a
  few bars after a cue, leader moves that undo it are rejected. The next
  summary tells the leader about the cue. Cues are recorded in the session.
  Mappable keys, pads, footswitches and MIDI CCs come later.
- **The band follows your tempo** (opt-in): strict tempo is the default;
  **Follow my tempo** lets the band drift with a rushing or dragging player
  within ±5% of the chart tempo, as a smoothed move that lands on the next
  bar, not a new clock. Pushing or laying back (feel) never moves the tempo.
- **Fretboard view:** a guitar neck (standard tuning, frets 0–15) or a
  piano (two octaves following the player's register), toggled guitar /
  piano / off, in two modes (from hands-on test T7, 2026-11-09). Scale: one
  scale for the whole song, from the chart's key and the genre's
  `listening.key_scales` (the one that fits the chords best), held still
  with only the chord tones moving on top. Changes: the scale for the
  current chord, chord tones strong and scale tones faint, with the next
  chord's tones fading in on the last beat before the change. What you play on MIDI shows on it live, coloured
  inside / colour / outside, by the same function as the leader's harmony
  signal. Left-handed and other tunings wait for v0.5.

Moved out: **voice cues** go to v0.5, which brings microphone input anyway.

Done when:
- Hands-on: a call-and-response and a build into a chorus get followed;
  with Follow my tempo on, slowing down a little brings the band along, and
  with it off the band holds; each cue key lands where it should.
- The eval runs from the repo and reports a score for every brain, with a
  baseline (v0.2 summary) and the v0.3 score side by side.
- The fretboard shows the right scale and chord tones for each chord in the
  three genres, on guitar and piano, and changes on the beat of the chord
  change.
- p95 latency for Jev and Qwen stays inside
  [ADR-0006](decisions/0006-bandleader-latency-contract.md) with the bigger
  summary.

### v0.4: Leading

Status: done (2026-11-14). Signed off after playing it; test plan in
[testing/v0.4.md](testing/v0.4.md). Decided before starting:
trading is a mode the player turns on (key 8), not any silence; the Qwen bar
is E1, E2, E7 and E8 (the sparse scenarios) at 0.85 or better, about level
with the rules on the v0.3 set, and ahead of them on the new v0.4 scenarios.
Genre taste, personality and the arc: [ADR-0021](decisions/0021-leading-layer.md);
trading: [ADR-0022](decisions/0022-trading-fours.md); new eval scenarios A1,
P1–P3, G1, T1–T3 in [eval/scenarios.md](eval/scenarios.md#leading-v04).

**Goal:** the leader makes good, varied decisions across a whole song, not
just phrase by phrase. This is where the Qwen tuning lands.

Scope:
- **Prompt and policy tuning for Qwen** against the v0.3 eval set, starting
  with sparse playing (the v0 weak spot).
- **Song-level arc:** the leader gets a short memory of the song so far (what
  each section did, where the peak was) and plans the next sections, so
  chorus 2 isn't a copy of chorus 1. The server stays stateless: the page
  sends the arc with each request.
- **Bandleader personality:** presets (steady, supportive, adventurous) that
  set how often and how boldly it moves, through the prompt and the
  governor's dwell times.
- **Genre taste:** the genre pack's leading layer: which moves the leader
  favours, how often it moves, and how it shapes a song (jazz stays
  dynamic and trades, rock builds to the chorus, funk locks in). Personality
  adjusts within the genre's range.
- **Trading fours:** when you lay out at a phrase boundary, a band
  instrument from the lineup takes a short solo or answers your last phrase,
  then hands back when you come in. Uses v0.3's phrasing signals and a
  simple solo generator.

Done when:
- Qwen beats the rule leader on the eval set, and its sparse-playing score
  clears an agreed bar.
- Over a full song, the second chorus differs from the first in a way that
  makes sense.
- Two runs with different personalities differ clearly in how much the band
  moves.
- A player trades fours with the band for a full chorus.
- Over the same playing, the leader makes recognisably different calls in
  two genres.

## Phase 3: your music

### v0.5: Guitar

Status: built 2026-11-14, waiting on the hands-on tests (T1–T11) and
the fine-tuning pass on a real guitar. Test plan in
[testing/v0.5.md](testing/v0.5.md). Decided before starting:
all five layers including bleed gating; chords by chroma templates first,
with Basic Pitch measured beside them for accuracy and cost
([ADR-0024](decisions/0024-chord-detection.md)); voice cues with Vosk and a
fixed grammar ([ADR-0026](decisions/0026-voice-cues.md)); sessions record
the detected notes, the raw audio opt-in
([ADR-0023](decisions/0023-audio-input.md)); bleed gate against the band's
own output ([ADR-0025](decisions/0025-bleed-gating.md)); left-handed and
other tunings on the fretboard. This first pass is tuned on synthesised
guitar, GuitarSet and synthesised speech; a fine-tuning pass follows
real guitar jams through an audio interface.

**Goal:** play a guitar (or voice, sax, anything with a mic or audio
interface) and the band follows, with no MIDI pickup.

The leader works on per-bar features, not single notes, so audio input
doesn't need low-latency pitch tracking to be useful. Build it in layers,
each usable on its own, all feeding the v0.3 signals:

1. **Audio in + energy/density:** `getUserMedia` (echo cancellation, noise
   suppression and AGC off), an AudioWorklet doing onset detection and RMS.
   Input-gain calibration screen.
2. **Pitch:** monophonic pitch (YIN or similar) for register, lines, harmony
   fit and phrasing. Single-note guitar, bass, voice, horns.
3. **Chords:** polyphonic transcription for strummed guitar. A small model in
   the browser first (e.g. Basic Pitch on WebGPU/WASM); per-bar features to
   a GPU host if it's too heavy.
4. **Bleed:** headphones are the default; gating the band's own output from
   the mic is a stretch goal.
5. **Voice cues** (moved from v0.3): say "take it down" or "one more
   chorus" and it becomes the same cue as the v0.3 keys. Speech to text in
   the page if a small model is good enough (no server required,
   [ADR-0015](decisions/0015-no-server-required.md)), Whisper on a GPU host as
   the lab option. Advisory like any leader output.

**Fretboard, live:** the notes and chords detected from the guitar show on
the v0.3 fretboard as you play, in a likely position on the neck (picked to
stay near where you've been playing), coloured by fit.

Done when:
- Guitar through an audio interface drives the band like the MIDI keyboard
  does in v0 tests 2, 4 and 5, and the v0.3 hands-on tests pass on guitar.
- Audio sessions record and replay like MIDI ones.
- Three guitar jams (one per genre) recorded and labelled as eval
  scenarios: the real-jams set moved here from v0.3, so they are
  played on guitar, not keys.
- Single notes and strummed chords show on the fretboard within about a beat
  and in a plausible position.
- A spoken "take it down" and "one more chorus" land like the v0.3 cue keys.

### v0.6: Stage

Status: **proposed** (2026-11-24). Moved ahead of Follow Me and song creator
so hands-on guitar testing, voice cues and demos run from a real stage UI.

**Goal:** a UI you can play from with a guitar in your hands, read from a
music stand, and film for the demo.

Scope:
- **Stage view (default while playing):** big section, current chord and
  **next-chord preview** with a beat-synced playhead sweep across the bar,
  count-in, and the form as a timeline with the current position.
- **Musician cards:** each active part (drums, bass, keys, guitar, pad,
  percussion) shown as a live card that pulses on hits, dims when laying out,
  highlights when soloing/trading fours, and exposes quick mute/solo/volume.
- **Bandleader thought bubble & voice cue toast:** clear, glanceable display
  of the latest move and reason (instead of a dense scrolling log), plus
  immediate feedback when a spoken cue is heard and when it will land.
- **Fretboard on stage:** full-width guitar neck or piano view anchored cleanly
  on stage, sized to read from a music stand.
- **Collapsible Studio drawer:** inputs (MIDI / audio / keys / mic for voice
  cues + calibration), outputs, song picker, bandleader provider/personality/
  listening toggles, manual test moves and session replay tucked into clean
  tabs so they don't crowd the stage while playing, with settings remembered
  between sessions.
- **Session recap timeline:** after a jam, dual energy/intensity curves over
  the form timeline with clickable bandleader move markers to jump replay,
  short text summary when an LLM brain is configured, and export of the
  band's MIDI and a mixdown.
- Works on a tablet on a music stand (layout only; the engine stays in the
  browser that has the audio).

Done when:
- A guitar + voice-cue jam runs end to end from the Stage view without
  opening the Studio drawer, touching JSON, or using DevTools.
- The demo video is recorded from the Stage view and the recap timeline
  matches the jam.

### v0.7: Follow Me & song creator

Status: **proposed** (2026-11-24). Proves chartless, player-led improvisation
using deterministic/Markov harmonic inference first, before adding RAG and
neural generation.

**Goal:** start playing cold with no chart and have the band lock onto your
tempo, key and chords — or create and edit a chart in under two minutes
without touching JSON.

Scope, in order of value:
- **Follow Me mode (rolling live chart):** replaces the static `chart.form`
  walk with a mutable rolling buffer of upcoming bars, driven by a three-stage
  loop on top of v0.5 pitch/chord detection and v0.3 tempo tracking:
  1. *Latch-in (2–4 bars):* band waits (or taps a light pulse once tempo
     locks from onset IOIs), accumulates pitch classes to infer key/mode, and
     tracks detected chords.
  2. *Loop & lock:* once a 2-, 4- or 8-bar progression or vamp is established,
     the band joins softly predicting the cycle forward, with a live
     key/chord confidence indicator and 1-click "lock loop" control on Stage.
  3. *Harmonic pivots:* replaces the static chart chord prior with a
     genre-aware next-chord transition model (Markov/n-gram first) so moving
     to a new chord triggers a smooth harmonic pivot rather than fighting a
     frozen chart. Handles both **comping** (matching detected strums) and
     **single-note lead** (inferring implied chords from strong-beat pitch
     classes).
- **Save jam as chart:** any Follow Me jam exports directly as a valid
  `chart.json` you can edit, replay or share.
- **Song editor in the page:** sections, bars, chords per bar, form, tempo,
  key, feel and swing (v0.1), lineup (v0.2), validated live against
  `schema/chart.schema.json`. Songs saved in the browser or on the server.
- **Play-in progression:** play a progression once on keys or guitar and it
  becomes a section in the editor.
- **Text to song:** "slow 12/8 blues in G, two verses and a solo, organ
  trio" → a valid chart via an LLM brain with schema-constrained output,
  opened in the editor to tweak. Uses the genre packs' forms, progressions
  and lineups.
- **Audio to chart on a GPU host** (stretch): upload a recording, get tempo,
  key, sections and chords (Demucs, allin1, a chord recogniser). Structure
  only; the recording is never played back. Can slip past v1.0.

Done when:
- You plug in a guitar or MIDI keyboard, pick Follow Me with no chart, play a
  4-bar progression, and the band locks onto tempo, key and chords within a
  phrase, then follows a pivot to a bridge chord.
- A Follow Me jam saves as a valid chart you can reopen and play again.
- A player makes a song from a sentence, edits it and jams on it in under two
  minutes, with invalid charts caught by the schema.

### The live band

**Goal** — Playing in Side B should feel like joining friends. You can
catch a cue from across the room and still follow the song at a glance.
[Toshi](../art/toshi/README.md) now joins June, Dom and Miko in the
[Side B studio](../art/venue/README.md). The guitar part drives his picking,
strumming and fretting. He trades looks with the band, responds to your
phrases and sits out when the lineup drops guitar.

1. **Direct the camera** (first pass in rehearsal). **Fixed** holds the
   whole band in view. **Flow** (default) gently moves between wide shots
   and pairs of players. **Cinematic** adds close-ups of hands and
   instruments. Cuts land on downbeats and follow phrases, fills, solos
   and glances between players. The camera holds still during your turn
   trading fours, in Follow Me and for the ending. Next, play through
   whole songs to tune how often the camera moves at different tempos.
2. **Polish Side B** (first pass in rehearsal). The musicians share the
   room's light. Fine grain, contact shading and selective focus bring out
   faces and hands. Rain trails down the glass at night, dust drifts in
   daylight and the cat stirs at a loud crash. Next, check the grain and
   playback smoothness on a phone and from a music stand.
3. **Redesign the interface around the band.** Bring song selection,
   transport, chord changes, musical feedback and session controls into the
   same visual world. Test from a music stand. You should be able to pick a
   song, start a jam, follow the next chord and section, catch a cue and end
   the session without losing sight of the musicians.

## Phase 4: musical intelligence (v0.7.1 built; v0.8 and v0.9 proposed)

### v0.7.1 · A brain for each musician

Status: built 2026-11-30, waiting on the hands-on tests (T1–T11), starting
with the blind gate (T1–T3). Test plan in
[testing/v0.7.1.md](testing/v0.7.1.md); decision in
[ADR-0027](decisions/0027-musician-policies.md). Each active instrument has a
local policy with its own memory and musical choices. The musicians share the
next bar’s harmony, accents and space for a reply. The player keeps control of
form cues and solo turns. Two Studio switches: **Musicians
listen to each other** (on by default) and **Allow chord substitutions** (off by default). Off is the v0.7
band. Built in three steps: the rhythm section in a funk vamp, then all six
roles, then a charted jazz cadence and a Follow Me pivot. A recorded jam keeps what
each bar decided and replays exactly. Left for later: a pad note tied across
the bar line, and a Follow Me follower that listens to the hearing cutoff.

Done when a player can use the opening keys leave for the drummer, pitched
parts, the conductor and Stage agree on every performed chord, and the
recorded performance replays exactly through a deadline miss, a cue, a Stage
mute or a seek. The automated rehearsals pass. The blind listening gate is the
part still to run.
[Release spec](v0.7.1-musician-policies.md) ·
[Test plan](testing/v0.7.1.md) ·
[ADR-0027](decisions/0027-musician-policies.md)

### v0.8: Musical RAG & LangGraph companion

Status: **proposed** (2026-11-24). Optional backend in `server/` — the static
page keeps playing standalone with rules and local genres
([ADR-0015](decisions/0015-no-server-required.md)).

**Goal:** give the bandleader and song creator a transposable memory of
musical vocabulary and your past jams, orchestrated by stateful LangGraph
workflows that are measured on the same 35-scenario leader eval.

Scope:
- **Musical vector store (RAG):** key-normalized (transposable to any key)
  index of:
  - *Harmonic progressions & turnarounds* tagged by genre, artist vibe, mood
    and energy;
  - *Rhythmic/melodic cells, voicings and arrangement recipes* (comping
    rhythms, bass approaches, breakdown/climax patterns);
  - *Personal Jam Memory* — progressions, riffs and band reactions from your
    own past sessions (weighted by blind-test ratings and bookmarks).
  Supports both **semantic queries** (pre-jam vibe/style prompts) and **fast
  musical-feature vector queries** (<5 ms local lookup on chroma + rhythmic
  grid + contour + dynamics) for live retrieval.
- **LangGraph Song Architect (pre-jam):** stateful graph (`parse_intent` →
  `rag_retrieve` → `draft_chart_and_lineup` → `validate_schema_and_harmony`
  with self-correction retry edge) that turns high-level vibe prompts into
  validated charts and setlists.
- **LangGraph Live Bandleader (`langgraph` brain provider):** plugs into the
  existing `BrainProvider` contract alongside `rules`, `openai`, `claude`,
  `jev` and `laya`. Keeps latency inside
  [ADR-0006](decisions/0006-bandleader-latency-contract.md) by running at most
  one fast model call wrapped in deterministic fast nodes (`extract_state` →
  `vector_lookup` → `conditional_router` for urgent silence/cues vs. creative
  arc → `governor_precheck`), with per-session checkpointing for long-horizon
  musical callbacks.
- **LangGraph Post-Jam Coach:** offline graph that reads a recorded session,
  generates musical feedback for the Stage recap timeline, and indexes
  standout improvised progressions and motifs back into personal Jam Memory.
- **Eval & observability:** runs the `langgraph` + RAG brain through the
  35-scenario leader eval (`npm run eval`) head-to-head against `rules` and
  `qwen`, with traces and latency/score tables published in `docs/eval/`.

Done when:
- A vibe prompt ("smoky late-night jazz moving into a double-time funk
  bridge") produces a schema-valid chart informed by retrieved progressions.
- The `langgraph` brain runs through `npm run eval`, stays within the latency
  contract, and has a documented score/latency comparison against `rules` and
  `qwen`.
- After a jam, the Coach generates a recap and saves a detected motif or
  progression into Jam Memory that can be retrieved in the next session.

### v0.9: Custom neural band (symbolic transformer)

Status: **proposed** (2026-11-24). Realises the generative mid-layer behind
the existing `PartGenerator` commit-deadline contract
([ADR-0005](decisions/0005-bar-commit-deadline.md)); `GrooveGenerator`
remains the zero-latency default and automatic fallback on any missed bar.

**Goal:** replace fixed pattern lookup where musical conversation matters
most with a custom symbolic transformer that picks notes conditioned on your
playing and retrieved RAG vocabulary.

Scope:
- **Tokenization & conditioning format:** compact symbolic representation
  (REMI / compound-word MIDI tokens: bar, position, part, pitch, velocity,
  duration) conditioned on `[genre, intensity, chord, player_last_2_bars,
  band_last_2_bars]` plus retrieved kNN-RAG progression/motif tokens from v0.8
  so new styles can be added to the vector store without retraining.
- **Incremental rollout (narrow first, under `PartGenerator`):**
  1. *Conversational Trading Fours:* replaces mechanical motif reversal in
     `solo.ts` with a 10M–40M parameter causal transformer generating 4-bar
     responses conditioned on the player's phrase and chord changes (forgiving
     1–4 bar latency runway).
  2. *Responsive comping, bass & fills:* generates 1 bar ahead before the
     1-beat commit deadline (~50–150 ms target inference) reacting directly to
     the player's rhythmic gaps and harmonic tension.
  3. *Next-chord neural prior (Follow Me):* upgrades v0.7's Markov transition
     model with transformer next-chord probabilities conditioned on playing
     context + RAG.
- **Training pipeline:** open symbolic datasets (Groove MIDI, Weimar Jazz /
  PiJAMA, Lakh MIDI / Pop909) + synthetic pretraining generated from
  jamstate's own `GrooveGenerator` + fine-tuning on recorded real jamstate
  sessions.
- **Optional fast neural bandleader (research track):** tiny sequence policy
  model (1M–15M params, exportable to ONNX/WebGPU in browser, <10 ms) if
  bandleader control expands beyond the 6 discrete moves into continuous
  groove/tension/density steering.

Done when:
- Trading fours with the custom transformer beats the rule soloist in blind
  listening tests while staying in key/chord and inside the commit deadline.
- Mid-layer neural comping/fills generate bar N+1 before bar N's commit
  deadline (p95 well under 1 beat) and fall back seamlessly to
  `GrooveGenerator` with zero audio glitches if delayed or offline.
- Recorded sessions replay deterministically (seeded sampling or recorded
  generated bars) and pass the existing replay/eval checks.

### v1.0: Public

Status: **proposed** (updated 2026-11-24).

- Repo goes public (Apache 2.0); README, getting started with no install
  (web), with a key or local model, and self-hosted with Docker; a short
  architecture tour.
- About five genre packs that each sound and lead differently.
- Published eval benchmarks across brains (`rules`, `qwen`, `langgraph+rag`,
  custom model) and demo video recorded from Stage view.
- Decision records brought up to date (the Proposed ones accepted or
  superseded).

## After v1.0

Longer-term goals, in rough order. Both reuse the v0.x pieces rather than
starting over.

- **Phone app:** the phone listens to you through its mic and plays the band
  out of a Bluetooth or wired speaker. The engine is already browser
  TypeScript, so it starts as an installable web app (PWA) and becomes a
  native wrapper only if needed. Needs: v0.5's audio input, the band and
  leader running fully on the phone (rule leader on device, LLM optional over
  the network), and output-latency compensation, since Bluetooth adds about
  150–250 ms between the band and your ears. The governor's bar/phrase
  landing already tolerates late *decisions*; this is about scheduling the
  *sound* earlier by the measured output latency, and about the mic hearing
  the speaker (bleed gating from v0.5 becomes required, not a stretch).
- **Singing mode:** your voice guides the track. Builds on v0.5's pitch
  tracking (voice is single-note) and v0.3's phrasing: the band follows the
  sung melody's energy and phrasing, finds verse vs chorus from melody
  repetition, and picks or adjusts chords to fit what you sing (an
  extension of Follow Me from v0.7). Needs a voice-tuned pitch tracker
  (vibrato, slides, breathy onsets) and a "fit chords to melody" step,
  probably on a GPU host first.
- **Desktop app:** the same page in a Tauri or Electron shell, with a
  bundled local brain, its own MIDI port into Ableton, Link and native
  audio in ([ADR-0017](decisions/0017-one-core-thin-shells.md)). May come
  earlier if the public demo and the shell spike say so.
- **Hosted tier:** a small subscription for generative audio, only if it is
  good enough to pay for. A local GPU host prototypes it first.
- **Community genre packs:** the pack format from v0.1, documented for
  others to add genres.

## Later

### Built-in instrument sound

**Future priority, unscheduled.** Make the built-in band more expressive
across soft passages, repeated notes and accents. Audition the
[current instruments](samples.md) solo and in the mix, starting with
drums, bass, keys and guitar. Explore better samples, velocity layers,
alternate attacks, natural releases and genre-specific mixing.

Compare the same recorded jams at matched loudness before and after each
change. Listen for dynamics and realistic articulation in jazz, funk and
blues rock, and check download size, startup time and glitch-free playback
in the standalone browser app.

### Other possibilities

Not scheduled; each can slot in once its question is answered:

- **Ableton Link** through a small local bridge
  ([ADR-0004](decisions/0004-ableton-link-deferred.md)). Untested, and it
  needs a helper app on the player's machine. Check that first. The desktop
  app (ADR-0017) would host Link natively.
- **Audio mode with Magenta RealTime**, after the spike in
  [ADR-0009](decisions/0009-magenta-realtime-spike.md). The spike can run on
  any GPU host. Magenta RealTime 2 (2026) streams in real time on
  Apple Silicon with MIDI steering, which also makes it a desktop-app
  candidate.
- Max for Live device; remote mode where only the human parts cross the
  network.
- Dropped for now (2026-10-31): practice mode (loop and slow down a section)
  and using a phone as a cue remote.

## Open questions

Direction decided 2026-10-31 (ADR-0015 to 0017): no server required,
pluggable brains, one core with thin shells. A **public web demo** with a
short survey follows v0.2, to learn how players actually use it. Still open:
Tauri vs. Electron, whether to build a DAW plugin, hosting and pricing.

1. **Order of phase 1.** Groove before sound is the recommendation: the
   groove work is engine-only and shapes what the new instruments play.
   Sound first would fix test 10 sooner.
2. ~~**Sample set for v0.2:** which one (license and size).~~ Decided
   2026-10-31: MuseScore General 0.2 (MIT), rendered to 11.9 MB of Opus; see
   [samples.md](samples.md). Better single instruments can replace any of it.
3. **Genres:** the first three are decided (funk, blues rock, jazz); the
   other two for v1.0 are open.
4. **Link:** can a local helper app run on locked-down machines at all?
5. **Vector store for v0.8 (proposed):** lightweight embedded store (Chroma /
   Qdrant local / SQLite-vec + in-memory HNSW) to keep self-hosting simple in
   `compose.yaml` with <5 ms live lookups.
6. **Training & inference runtime for v0.9 (proposed):** PyTorch/MLX on local
   GPU vs. ONNX Runtime Web / WebGPU in-browser inference for the symbolic
   transformer.
