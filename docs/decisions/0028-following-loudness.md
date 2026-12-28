# 0028. The band follows the player's loudness in the engine; a late answer is dropped

- Status: Proposed
- Date: 2026-12-28

Changes two lines of [ADR-0006](0006-bandleader-latency-contract.md): the
timeout is two bars, not a phrase, and an answer more than four bars old is
dropped before its moves reach the governor.

## Context
On recorded guitar jams the band stayed at full level through quiet passages of
four to eight bars. The bandleader heard them, but it is asked once a phrase,
about the phrase that has ended, and its answer lands a bar or two later. By
then the player was often back up, and the band came down under the loud part.
Counting loudness for more in `player.energy`, and asking early when the
energy changes, were both tried on three recorded jams with Jev leading: neither
made the band's level follow the player's.

In the same jams a request that timed out after a whole phrase was answered by
the rules, five bars after the bar it was about, and took the band up in the
wrong section.

## Decision
- **Loudness is followed below the leader**, every bar, in the engine
  (`dynamics.ts`). When a bar is due, what the player played in the last four
  beats before the commit deadline is compared with their own usual loudness
  (the upper quartile of the song so far). Below 80% of it the band starts to
  come down, and at 40% it is fully down.
- **It is a ceiling, not a move.** Fully down, the band's intensity is at most
  0.35 (level 1) and its velocities are multiplied by 0.7. The leader's target
  stays where it was, so the band is back up as soon as the player is. A
  leader's own move down to somewhere above the ceiling is rejected ("already
  down with you"): the band is there, and the move would keep it there.
- **It only takes the band down.** Going past what the leader wants is the
  leader's call. A rest and a held chord say nothing about loudness, so the
  ceiling stays as it was.
- **The player's word wins**: a Build cue lifts the ceiling while it is locked
  in, and so does a level set by hand until the leader sets another.
- **It is recorded** as a control, `softness` (0 to 1), so a replay has the same
  bars. Recordings from before have none and play as they did.
- **Timeout: two bars** (at least 2.5 s), then the rules answer. An answer that
  arrives when the first bar it can change is more than four after the bar it
  was asked about is dropped and noted in the overlay.

## Consequences
- The band is softer in the bar after the player comes down, and at a quiet
  level the one after that.
- On the recorded jam with the most dynamics (89 bars), under the same leader,
  the bars at full level while the player was quiet went from 7 in 20 to 2, and
  the correlation of the band's level with the player's loudness from 0.28 to
  0.66. On two jams with little change in loudness the band changes little.
- The rule leader's eval scores hold (four more failed checks in 1,248 runs, each
  in one seed of twelve).
- Someone whose keyboard has no velocity sees no change.
- A brain that takes longer than two bars now leaves its turn to the rules.

## Alternatives considered
- **Ask the leader every bar.** ADR-0006 turned that down, and it would still be
  a bar or two behind.
- **Turn the band's volume down.** The mix would follow, but a band that plays
  the same busy groove more quietly is not a band coming down.
- **Let the softness lower the leader's target.** Then something has to raise it
  again, which is the lag this removes.
