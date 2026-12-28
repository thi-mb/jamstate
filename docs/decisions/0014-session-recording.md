# 0014. Session recording and replay

- Status: Proposed (implemented in v0.1); extended in v0.7.1, see [Update](#update-v071) and [0027](0027-musician-policies.md)
- Date: 2026-10-31

## Context
Every release from v0.1 on changes how the band plays or decides, and needs a
way to check that a change didn't break anything, and from v0.3 a way to
score bandleaders on real playing. Listening again by hand doesn't scale.

## Decision
Every jam in the page is recorded to a `jamstate-session/0.1` JSON file
(`web/src/core/session.ts`):

- the chart as played, the starting genre and swing, the seed, count-in,
  governor overrides, the leader used;
- the player's notes as `[beat, note, velocity]`, velocity 0 for note off,
  beats from the start of bar 0;
- every outside change to the band: moves (with source and requested bar),
  genre switches and swing switches, each stamped with the last bar the
  engine had prepared when it arrived;
- per bar: section, chords, intensity, level, feel, genre, swing, layers,
  stingers, applied moves, and a hash of the notes the band played.

All randomness in the band is seeded (session seed + place in the song), so
an **exact replay** that feeds the recorded changes back in at the same bars
must give the same hashes. A **leader replay** keeps only the player's notes
and the player's own moves and lets a leader decide again, at the same points
as live (one bar committed ahead), awaiting async leaders.

Sessions can be downloaded from the page or saved on the Spark
(`POST /api/sessions`, files in `~/.local/share/jamstate/sessions`). Replay
runs in the page (Check, Play) or headless: `npm run replay -- file.json
[--leader rules|llm]`.

## Consequences
- Groove changes show up as hash mismatches on old sessions: expected when
  the change is intended, a bug otherwise. Changing a genre pack changes the
  output too.
- The file is small (a few hundred KB for a long jam) and readable.
- Leader replay is offline, so an LLM's latency doesn't shift its moves the
  way it does live; the v0.3 eval set builds on this.
- Live audio (v0.5) will need the audio features, not the audio, in the file.

## Alternatives considered
- **Record the band's MIDI output.** Shows what happened but can't re-run a
  different leader or check determinism.
- **Record only the player and re-derive everything.** Loses manual moves and
  live genre switches, and can't tell a regression from a new leader choice.

## Update (v0.7.1)
The format name stays `jamstate-session/0.1`. Everything above still holds;
musician policies ([ADR-0027](0027-musician-policies.md)) add to it. Every
addition is optional, so a file from before v0.7.1 loads and replays as it
did.

- **Player events** are `[beat, note, velocity, availableBeat?]`. The fourth
  is the beat the band first knew of the event, and is left out when it is
  the beat itself (MIDI as it happens, the computer keys) and in every older
  file. A late pitch estimate from the audio input carries it. What the
  musicians may hear by a bar's cutoff depends on it, so a replay hears what
  the live band heard.
- **`musicians`**: `{version}`, when the musicians played from the first bar
  (policy versions 1 to 4; new jams use 4). Missing: the v0.7 generators.
- **`commits`**: `{format: 1, bars: [...]}`, one record for each bar the
  musicians played, with the plan (performed slots, and the written ones when
  they differ), what each role played (a fallback or a silent role included),
  fallback codes, each role's committed memory, the cutoff, the evidence as a
  count, a hash and the new ids, the hash of the bar's notes and a hash of
  the plan. Left out of a record: what its neighbours say (the bar's id, the
  active roles, and who was heard when everyone was). A reader refuses a
  `format` it doesn't know.
- **Three new controls**, recorded like the others: `musicians`
  (`{on, version?}`), `substitutions` (`{on}`) and `stage` (`{muted, solo}`).
  A Stage change is recorded only while the musicians listen (version 2 or
  later), because for the pass-through band, which hears no one, mute is
  only a mix change.
- **Controls are stamped with a bar, not a beat**: `at` is the last bar the
  engine had prepared when the change was made (−1 before the first bar),
  and it lands on the bar after. That is the rule for every control in this
  record; the new ones follow it.
- **The `softness` control** (`{softness}`, 0 to 1): how far the band is held down
  under a player who plays softer than usual
  ([ADR-0028](0028-following-loudness.md)).
- **`external`** on a bar: `{role: {notes, memory}}`, what a neural musician
  played while the musicians were off. With them on it is in the bar's commit
  record (`notes`). A replay plays these notes; nothing else can give them back.
- **The summary of a bar** gains `performed` (the chords the band played) and
  `reason`, only when the band agreed on chords other than the written ones.

Replay with musicians:

- **Exact replay** plays the commit records in place of the policies, so the
  hashes hold whatever the policies would say now. A bar with no record, a
  damaged one, or one that isn't that bar's is left to the policies.
- **A leader replay** also sets the records aside, since the leader changes
  what the band does, and asks the policies on the player's notes.
- **Comparison replay** (`npm run replay -- file.json --compare
  [--musicians N|off] [--substitutions on|off]`) runs the recording again
  with the policies asked and lists the bars that differ, in notes, in plan
  (the `planHash`), or both. It can say that a bar differs, not why: the
  evidence is a count and a hash, not the notes themselves.
- **Seek, the recap, the MIDI export and the offline render** all step the
  recording with one reader, `SessionPlayer`, so a seek leaves each role's
  memory where playing straight through would, and the export is the band
  that was heard.
