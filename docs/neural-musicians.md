# Neural musicians

Dom (bass) and June (drums) can play from small transformers trained on
multitrack MIDI: hold one player out, give the model everyone else, and ask for
the part that player played. Both are optional. They need a machine with a GPU
running the model servers; without one, or whenever an answer is late, the
rule-based musician plays the bar.

| | Dom | June |
|---|---|---|
| Hears | the last bars of the band and of his own part, the chords, the next chord | the last four bars of the band's rhythm and of her own part (no pitches, no chords) |
| Writes | the next bar of bass | the next bar on a 13-piece kit, in up to six versions |
| Told | style, energy, movement | style, swing, level, feel, hat or ride, fill, crash |
| Size | 5.4M parameters | 6.4M parameters |
| Server | `research/bass_server.py` (8091) | `research/drums_server.py` (8092) |
| In the page | `web/src/core/neural-bass.ts` | `web/src/core/neural-drums.ts` |

## Running them

```bash
.venv/bin/python research/bass_server.py  --port 8091 --checkpoint research/runs/encdec_phase2_genres/best.pt
.venv/bin/python research/drums_server.py --port 8092 --checkpoint research/runs/june_v1/best.pt
python -m jamstate_server --static web/dist --bass-url http://127.0.0.1:8091 --drums-url http://127.0.0.1:8092
```

Then turn them on in Studio, Song & Band, Band. Checkpoints are not in the
repository.

## How June fits the engine

She is a `RoleRealizer` in the Ensemble ([ADR-0027](decisions/0027-musician-policies.md)),
like Dom. Their bars are saved with the session, in the commit records or, when
the musicians don't listen to each other, with the bar itself (`external`), so a
jam replays note for note with no server.

The bandleader settles the level, fills and crashes of a bar when the bar is
due, after June has been asked for it. So she writes several versions at once
(as expected, with a fill, with a crash, one level up, one level down) and the
one that fits is played. A riser, a catch, the final hit and a crash she left
out are added with the rule-based drummer's own hits. The rule-based June plays
the bar when no version fits: a fill that isn't in the notes, a jump that
couldn't be seen coming, or another feel, genre or style than she was asked for.

**When the server is late** (a stalled connection, usually) both hold on for up
to three bars before the rules take over: June plays the groove of her last bar,
with the fills and crashes the song asks for, and Dom the line he last played
over the same chords. The status lines in Studio count these as "held". They are
recorded like any other bar.

What the server does on top of the model:

- It writes each version two to four times and keeps the one that does most of
  what was asked. A bar in the wrong half or double time is not sent.
- After four bars on one kick and backbeat pattern, or eight on a two-bar one,
  June remembers only her last bar and a close variation is preferred.
- Outside fills, loud snare and tom hits past the fourth in a bar are held back.
- The average loudness of kick, backbeat and cymbals is moved to what the mix
  was balanced for; accents and ghost notes stay hers.
- The player's notes are straightened by the song's swing before she hears them.

She writes on a straight grid of 24 slots a bar and the engine adds the swing,
so swung songs were straightened before training.

## Training June

```bash
.venv/bin/python research/june_drums/preprocess.py
.venv/bin/python research/june_drums/train.py --out research/runs/june_v1
.venv/bin/python research/june_drums/evaluate.py --part served   # also: controls, listen, rollout, jam
.venv/bin/python research/june_drums/test_serving.py
cd web && npm run neural-jam -- <session.json|chart.json> jam.json   # the real engine, offline
.venv/bin/python research/june_drums/render.py jam.json jam.wav
```

- Every control is read off the bars themselves, so nothing was labelled by hand.
- Bars that repeat the bar before are drawn 0.3 times as often as others. Dom
  had none of this and could lock onto one rhythm for a minute.
- Songs whose velocities are all alike teach which drum, not how hard.
- Songs shared between training and testing: a song's fingerprint is the set of
  its different bars (exact drums and band, at least four drum hits). 353
  training songs that had more than a quarter of theirs in one held-out song
  were dropped. Another arrangement or other velocities can still slip through.
  Dom's splits had no such check, so Dom's test scores may be flattering.

## How well she plays

Epoch 8 of 12, on held-out Slakh and Lakh songs. "Original" is the drum part in
the MIDI file, often programmed rather than played. All numbers are in
[eval.json](../research/runs/june_v1/eval.json).

**She does what she's asked.** Through the server, 64 bars of each request:

| Asked for | Done, carrying on a groove | Done, starting a new one |
|---|---|---|
| Fill on the last beat / longer | 95% / 97% | 94% / 95% |
| Crash, ride | 100% | 100% |
| Half time | 95% | 100% |
| Double time | 91% | 100% |

91% of the fills have the length asked for. Levels 0 to 3 give 11, 13, 16 and 19
hits a bar. An answer takes 66 ms (97 ms at the 95th percentile).

**Left alone, the model locks up.** Told nothing about the original part, the
longest run on one kick and backbeat pattern in 64 bars has a median of 36 bars,
against 6.5 for the originals, and 27% of songs never change. She rarely plays a
fill on her own (1% of bars, 12% in the originals).

In jamstate the arrangement and the server's variations keep her moving. In 16
jams through the engine (64-bar vamps at two levels in three genres, and two
songs, each with two seeds) the longest run was 11 bars, or 17 counting two-bar
patterns. One in ten originals has a run longer than 22.

**She hears how busy the band is, not what the bass plays.** With no level given
she plays 11 hits a bar over a sparse band and 15 over a busy one. But her kicks
land with this song's bass 57% of the time and 56% when only the bass is swapped
for another song's (a difference of 1.6 points, 95% interval -6 to 9; originals
75%).

**Known limits.** In loud jazz she plays more snare than the originals and
hardly repeats herself. Told the original part's density, fills and so on for
each bar, her averages match it closely; that shows control, not judgement.

## Data

- [Groove MIDI Dataset](https://magenta.tensorflow.org/datasets/groove), Google
  LLC, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/): human
  drummers, for June's dynamics.
- [Slakh2100](http://www.slakh.com/) and the
  [Lakh MIDI Dataset](https://colinraffel.com/projects/lmd/): full bands.

The MIDI was quantized, straightened and reduced to a 13-piece kit. The datasets
and checkpoints are not redistributed here.
