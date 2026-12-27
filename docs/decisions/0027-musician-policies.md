# 0027. Musician policies: each role decides its own bar, an ensemble settles what they share

- Status: Proposed (built in v0.7.1; waits for the hands-on gate in [testing/v0.7.1.md](../testing/v0.7.1.md))
- Date: 2026-11-30

## Context
Up to v0.7 the band plays one bar at a time from one generator. The leader
hears the player a bar late, through a summary (ADR-0019), and the roles
never hear each other. The keys comp the same beat the drummer would like to
answer in, whatever the player did. A bass line's last note and the keys'
last voicing live inside the generator and change the moment it is called,
so a bar that is prepared and then dropped still moves the next one.
Muting a role on Stage is a mix change after the engine: the band goes on
leaving room for a part the player can't hear.

Four forces:

- **The deadline is fixed.** Bar N+1 is committed by a point in bar N
  (ADR-0005). Anything that listens has to listen up to that point, no later.
- **Roles have to agree.** Two roles that each decide alone can't share a
  beat, a chord or a reply. Something has to settle that, once per bar.
- **Replay stays exact (ADR-0014).** A jam must play again note for note,
  even after the policies are changed, and a seek must leave every role
  where playing straight through would.
- **The player's choices win.** Cues, trading, loop locks and the Stage mix
  stay the player's (ADR-0020, ADR-0022).

## Decision
Give each role in the lineup its own small policy and its own memory. A
local coordinator, the **Ensemble**, settles what they share. It runs inside
`Engine.nextBar()` where the bar's context is already assembled, so the
engine stays synchronous and there is no new timer (`web/src/core/musicians.ts`).

- **A policy is a pure function.** `(snapshot, committed memory) → intention`
  says what the role wants to do with the bar: keep its groove, rest, or a
  supporting action. Playing is pure too: `realizeRole(role, bar, memory,
  plan) → { notes, next memory, what it played }` (`groove.ts`).
- **Memory is explicit.** What a role carries from bar to bar (the bass's last
  note, the voicing of keys, guitar and pad, the guitar's grip root, the bar
  of its last foreground reply) is plain data that policies read and
  realizers return. It is stored only when the bar is published. A draft that
  is dropped, a fallback that is prepared and not used, and a bar that is
  retried change nothing about the next bar.
- **One cycle per bar:** *propose* (every active role reads the same frozen
  snapshot), *settle* (one plan), *realize* (every role plays from the plan),
  *publish* (the bar goes out), *commit* (memory is stored and the commit
  record is made). Asking for a role in any order gives the same plan.
- **What the plan settles, in order:** the player's controls and who is heard
  (is the bar open for anyone to take the foreground at all); the performed
  harmony; the drummer's kick, accents and fill; the one foreground reply a
  phrase may have; and, from version 4, who owns each comping slot. A role
  whose policy is missing, throws, answers for another bar or can't be
  realized plays its ordinary groove through the same plan, so it can't sound
  into a space reserved for someone else. A bar is never repeated from the
  bar before: a role leaves it empty only when it chose to rest (or when even
  its groove failed, which is logged). A fallback is recorded with a stable
  code (`policy_failed`, `no_intention`, `stale`, `invalid_action`,
  `realization_failed`).

**What a policy hears.** Each bar is prepared from what the player had played
by a **hearing cutoff**:

```
cutoffFor(bar) = bar·bpb − 1 − lookahead·bpm/60      (beats from the start of bar 0)
```

That is the start of the bar's last beat in the bar before it, less the
transport's lookahead at the tempo of the bar last prepared (100 ms by
default). In 4/4 at 120 bpm, bar 8 is prepared 1.40 s into bar 7. A note
counts only if it began and also *reached the band* by the cutoff
(`[beat, note, vel, availableBeat?]`; a late pitch estimate is evidence when it
arrives, not when it was played). A note still held at the cutoff is cut
there. The tracker keeps a log of its own for this, apart from the one the
conductor reads and empties, so the two readers can't take notes from each
other. This is the commit deadline of ADR-0005, used as the listening
deadline. The conductor still summarizes a whole bar when it ends, for the
leader.

**Who counts as heard.** A role can claim the foreground, and others leave
room for it, only if it is in the bar's active layers and the player hasn't
silenced it on Stage. Mute and solo stay after the engine for sound, so a
silenced role goes on playing and unmuting picks the groove up where it is.
But nobody leaves a silenced role room, yields to it, lines up with it or
names it in a reason. The engine records each Stage change as a control, so a
replay hears what the player heard. The bar is open to a foreground reply
only on an ordinary bar: not while trading is on (ADR-0022), during a break or
drums-only cue (ADR-0020), a count-in or an ending. Those stay the player's.

**Performed and reference slots.** The chart's chords are the *reference*.
From version 3 the band may play something else, and the chords it plays are
the *performed* slots. The plan carries both when they differ. Everyone that
reads chords reads the performed slots from one place (`shown.ts`): the
roles, the conductor, the fretboard, the guitar listener's chord prior,
Stage and the recap. A change needs every role that sounds the chord's
pitches to propose the same one: a b9 colour that the player has held at
this cadence on the last two passes (G7 → G7♭9), a tritone substitute the
player voices (D♭7 for G7), or the written chord with the comping roles on
its guide tones only. The tritone substitute also needs the player's
**Allow chord substitutions** (off by default) and a genre that permits it
(`musicians.substitutions`; jazz only). The chart is never changed.

**Comping-slot ownership is data in the genre pack.** When keys and guitar
both attack a slot with the same weight, `musicians.comping` says who owns
that kind of slot (`beat`, `eighth`, `sixteenth`). The other keeps its
rhythm and gives up the weight: its attack there becomes a ghost note
(velocity 34), or nothing if it was a ghost already. A kind of slot the pack
doesn't name is nobody's, and both play it as written. Funk: keys own the
beats and the eighths, guitar owns the sixteenths. Jazz: keys own the
eighths and sixteenths, the beats are nobody's. Blues rock: guitar owns the
eighths and sixteenths, the beats are nobody's. The pack's `answers` list
ranks who gets the foreground first.

**Policy versions.** A session names the version it was played with, and a
build plays every version it knows:

| Version | What plays |
|---|---|
| 1 | Pass-through: every role keeps its groove. The v0.7 output, from the new code path |
| 2 | Listening: drums catch, keys clear, bass lines up with the kick |
| 3 | Harmony: the performed slots, b9 colour, guide tones, the tritone substitute |
| 4 | Comping: guitar, pad and percussion get policies; keys and guitar share slots |

New sessions use **4**. Versions 2 and 3 were development builds that never
shipped; they stay playable so a recording made with one still replays. A
version this build doesn't know is refused, not played as another.
**Studio's "Musicians listen to each other" off is the v0.7 generators**, not
version 1; version 1 is for tests and for comparing. The switch is on by
default: the first hands-on listen found the band more cohesive with it on.

**Compatibility.** The claim is narrow: with the setting off, and at every
version when nobody plays, the band's bars hash the same as v0.7's
(`web/test/fixtures/musicians-baseline.json`). With a player in the room the
band changes on purpose, so live behaviour is not meant to be unchanged.

**A commit record per bar.** Publishing a bar leaves a record: the plan
(performed and reference slots, the accepted actions, the reply, the kick,
accents, fill, comping owners, the reason), what each role *actually played*
(a fallback shows as `keep`, a role that failed even that as `silent`), the
fallback codes, each role's committed memory, the cutoff, the evidence it had,
and two hashes: of the notes and of the plan. The session file keeps these in
`commits` (format 1). Evidence is kept as a count, a hash and the ids that
arrived since the last bar, not the notes themselves; the notes are already
in `player`.

**Replay.**

- **Exact** plays the records in place of the policies. Each role is realized
  from the plan and the action the record names, so the bar sounds as it did
  whatever the policies would say today. A record that is missing, damaged or
  not this bar's (another lineup, an action the role can't have played there)
  leaves the bar to the policies instead of stopping the replay.
- **Seek** steps the same way, so role memory at bar 8 is what playing bars
  0–7 left.
- **Comparison** sets the records aside and asks the policies again, on the
  same player notes, controls and seed, feeding each bar what had reached the
  band by its cutoff. It lists the bars whose notes differ and those whose
  plan differs (by `planHash`). It can say a bar differs; it can't say why,
  because the evidence is kept as a count and a hash.
- One stepper, `SessionPlayer`, does this for the replay, the recap, the
  MIDI export and the offline render, so none of them can disagree with the
  page.

**Settings are controls.** The Studio toggles and Stage mute and solo are
engine controls (`musicians`, `substitutions`, `stage`), stamped with the bar
they were made in (`at = bar`, −1 before the first bar) and landing on the
next bar. They are recorded like every other control (ADR-0014).

## Consequences
- The player can use the opening a role leaves: a drummer's catch on a
  riff's open last beat, keys that leave it exposed. This is audible, and it
  is the release's gate. Whether it is *better* is a listening question
  ([testing/v0.7.1.md](../testing/v0.7.1.md)).
- A note the player plays after the cutoff first shapes bar N+2, not N+1.
  The Follow Me follower stays where it is (it reads a bar when it ends), so a
  pivot still lands two bars after the evidence.
- A tick that comes late is absorbed up to about the lookahead (the test
  stalls three 25 ms ticks: 75–100 ms) without a late note, and the cutoff
  is the nominal one either way. A longer stall makes notes late whether the
  musicians are on or not.
- Session files grow by a record a bar, only when the musicians played.
  Older files load and replay unchanged. A file whose `commits` is in a
  newer format is refused rather than misread.
- A policy change never breaks an old recording, because exact replay
  doesn't run the policies. The price is the other direction: a recording is
  a record of what the band played, not a test of what it would play now.
  Comparison replay is that test, and it shows differences without reasons.
- Replacing one role (a neural musician later, v0.9) is a new policy and a
  realizer behind the same two functions, with the same fallback.
- Left out: a pad note held across the bar line, and a follower that
  listens to the cutoff.

## Alternatives considered
- **One generator that writes every part, with more inputs.** Simplest, but
  roles can't be tested, changed or replaced one at a time, and what they
  share is hidden inside it.
- **Roles negotiate in rounds.** More flexible, but the time is unbounded and
  a replay has to re-run the conversation. One propose pass and one settle
  pass bound the work at six roles.
- **Keep the generators' state where it was and save and restore it around a
  draft.** Works until a path forgets to restore. Memory handed in and out
  can't leak.
- **Listen when the bar ends, as the conductor does.** Bar N+1 is already
  committed by then, so everything the player does lands at N+2 or later.
  The cutoff gains a bar for the same deadline.
- **Cut off at the barline.** Leaves nothing to prepare with (the alternative
  ADR-0005 turned down).
- **Record only the version and the seed, and re-derive on replay.** Smaller
  files, but any later change to a policy or a genre pack would change old
  recordings.
- **Record the full evidence in each bar.** Lets comparison replay say why, but
  repeats the player's notes in every bar's record, and every record then
  has to be rebuilt after an edit. Chosen: a count, a hash and the new ids.
- **Comping ownership decided by whoever plays the busier pattern.** Changes
  with every pattern and level; the pack's order is the same all night.
- **Stage mute as a mix change only.** Keeps v0.7's meaning, but the keys
  would leave a beat open for a catch the player can't hear.
