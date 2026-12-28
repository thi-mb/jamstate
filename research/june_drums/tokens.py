"""June's tokens. One hit is one token (drum x velocity), so a busy bar costs ~40 tokens instead of ~70.

Encoder:  BOS  (BAR_i DRUMS POS HIT.. POS HIT..  BASS POS ON POS ON..  GUITAR.. KEYS.. LEAD..) x up to 4   CONTROLS
Decoder:  CONTROLS  POS HIT.. POS HIT.. EOS

The band is written as onsets (when, how hard, one note or a chord): a drummer plays to rhythm and accents, not pitches,
and leaving the pitches out makes every song valid in every key.
"""

from __future__ import annotations

from typing import Any, Sequence

from kit import AUTO, BAND_ROLES, BPM_EDGES, KIT, N_DRUMS, N_SLOTS, N_VELS, STYLES, SWINGS

MAX_BAND_ONSETS = 16
CONTROL_SIZES = {"dens": 4, "loud": 4, "time": 3, "cym": 2, "fill": 3, "crash": 2}


class JuneTokens:
    def __init__(self) -> None:
        names = ["<PAD>", "<BOS>", "<EOS>", "<TARGET>"]

        def block(items: Sequence[str]) -> list[int]:
            at = len(names)
            names.extend(items)
            return list(range(at, len(names)))

        self.pad, self.bos, self.eos, self.target = range(4)
        self.style = dict(zip(STYLES, block([f"<STYLE:{s}>" for s in STYLES])))
        self.swing = block([f"<SWING:{s}>" for s in SWINGS])
        self.bpm = block([f"<BPM:{i}>" for i in range(len(BPM_EDGES) + 1)])
        self.perf = block(["<PERF:SEQ>", "<PERF:HUMAN>", "<PERF:AUTO>"])
        # The last id of each control block is AUTO, which is what index -1 gives.
        self.ctrl = {c: block([f"<{c.upper()}:{i}>" for i in range(n)] + [f"<{c.upper()}:AUTO>"]) for c, n in CONTROL_SIZES.items()}
        self.bar = block([f"<BAR_{i}>" for i in range(4)])
        self.role = dict(zip(["DRUMS", *BAND_ROLES], block([f"<ROLE:{r}>" for r in ["DRUMS", *BAND_ROLES]])))
        self.pos = block([f"<POS:{i}>" for i in range(N_SLOTS)])
        self.hit0 = len(names)
        block([f"<HIT:{d}:{v}>" for d in KIT for v in range(N_VELS)])
        self.n_hits = N_DRUMS * N_VELS
        self.on0 = len(names)
        block([f"<ON:{v}:{s}>" for v in range(4) for s in range(2)])
        self.names = names

    def __len__(self) -> int:
        return len(self.names)

    def drums(self, hits: Sequence[tuple[int, int, int]]) -> list[int]:
        out, at = [], -1
        for s, d, v in hits:
            if s != at:
                out.append(self.pos[s])
                at = s
            out.append(self.hit0 + d * N_VELS + v)
        return out

    def onsets(self, notes: Sequence[tuple[int, int, int]]) -> list[int]:
        out = []
        for s, v, chord in notes[:MAX_BAND_ONSETS]:
            out += (self.pos[s], self.on0 + v * 2 + chord)
        return out

    def read_drums(self, ids: Sequence[int]) -> list[tuple[int, int, int]]:
        out, at = [], 0
        for i in ids:
            if i == self.eos:
                break
            if self.pos[0] <= i <= self.pos[-1]:
                at = i - self.pos[0]
            elif self.hit0 <= i < self.hit0 + self.n_hits:
                d, v = divmod(i - self.hit0, N_VELS)
                out.append((at, d, v))
        return out

    def controls(self, c: dict[str, Any]) -> list[int]:
        """The bar June is asked for. Anything left out is AUTO: her call."""
        return [
            self.style[c.get("style", "GENERAL")], self.swing[c.get("swing", 0)], self.bpm[c["bpm"]], self.perf[c.get("perf", AUTO)],
            *(self.ctrl[k][c.get(k, AUTO)] for k in CONTROL_SIZES), self.target,
        ]

    def context(self, bars: Sequence[dict], controls: list[int], max_len: int = 640) -> list[int]:
        """Up to four bars, oldest first. Each is {"drums": hits, "band": {role: onsets}}; the oldest go first when it's too long."""
        chunks = []
        for i, b in enumerate(bars[-4:]):
            c = [self.bar[4 - len(bars[-4:]) + i]]
            if b["drums"]:
                c += [self.role["DRUMS"], *self.drums(b["drums"])]
            for r in BAND_ROLES:
                if b["band"].get(r):
                    c += [self.role[r], *self.onsets(b["band"][r])]
            chunks.append(c)
        room = max_len - 1 - len(controls)
        while len(chunks) > 1 and sum(map(len, chunks)) > room:
            chunks.pop(0)
        return [self.bos, *(t for c in chunks for t in c)][: room + 1] + controls
