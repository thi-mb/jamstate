"""What June reads and answers at the server, without a model.

Usage: .venv/bin/python research/june_drums/test_serving.py
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent.parent)]
import kit  # noqa: E402
from drums_server import Drummer, check, is_settled, loud_snares, read_bar, varies  # noqa: E402
from kit import D  # noqa: E402

ASK = {"level": 2, "feel": "normal", "cymbal": "hat", "fill": 0, "crash": False}


class Serving(unittest.TestCase):
    def test_every_drum_she_writes_is_the_one_she_reads_back(self) -> None:
        for i, note in enumerate(kit.KIT_GM):
            bar = check({"bars": [{"events": [{"start": 1.0, "note": note, "vel": 90, "part": "drums"}]}]})["bars"][0]
            self.assertEqual([d for _, d, _ in read_bar(bar, 8)["drums"]], [i], kit.KIT[i])

    def test_swung_playing_is_straightened_and_the_bands_notes_are_left_alone(self) -> None:
        for unit, straight, played in ((8, 0.5, 0.665), (16, 0.25, 0.3325)):
            for part, start in (("player", played), ("bass", straight)):
                raw = {"bars": [{"swing": 0.66, "events": [{"start": 2 + start, "note": 60, "vel": 90, "part": part}]}], "swing": {"amount": 0.1, "unit": unit}}
                (on,) = read_bar(check(raw)["bars"][0], unit)["band"].values()
                self.assertAlmostEqual(kit.SLOT_BEATS[on[0][0]], 2 + straight, 3, f"{part} {unit}")

    def test_a_muted_strum_is_a_hit_without_a_pitch(self) -> None:
        raw = {"bars": [{"events": [{"start": 1.0, "note": -1, "vel": 90, "part": "player"}, {"start": 2.0, "note": -1, "vel": 90, "part": "drums"}]}]}
        bar = read_bar(check(raw)["bars"][0], 8)
        self.assertEqual([kit.SLOT_BEATS[s] for s, _, _ in bar["band"]["LEAD"]], [1.0])
        self.assertEqual(bar["drums"], [])
        with self.assertRaises(ValueError):
            check({"bars": [{"events": [{"start": 1.0, "note": -2, "vel": 90, "part": "player"}]}]})

    def test_bad_requests_say_what_is_wrong(self) -> None:
        nan, inf = float("nan"), float("inf")
        bad = [
            [], None, "x", {"bpb": 3}, {"bpm": nan}, {"bpm": "fast"}, {"cfg": inf}, {"temp_pos": 0}, {"swing": [1]}, {"swing": {"amount": 2}}, {"swing": {"unit": 12}}, {"genre": 3},
            {"bars": 3}, {"bars": [1]}, {"bars": [{"events": "x"}]}, {"bars": [{"events": [{"start": inf, "note": 36, "vel": 90}]}]}, {"bars": [{"events": [{"start": 0, "note": 200, "vel": 90}]}]},
            {"versions": "abc"}, {"versions": [ASK] * 9}, *({"versions": [{**ASK, **x}]} for x in ({"fill": 9}, {"fill": -4}, {"fill": True}, {"level": 4}, {"level": -1}, {"feel": "x"}, {"cymbal": 1}, {"crash": 1})),
        ]
        for req in bad:
            with self.subTest(req=req), self.assertRaises(ValueError):
                check(req)
        self.assertEqual(check({})["versions"][0]["level"], 1)

    def test_a_fill_is_reported_where_it_is_and_only_when_it_is(self) -> None:
        groove = [(0, D["kick"], 4), (6, D["snare"], 4), (12, D["kick"], 4), (18, D["snare"], 4)]
        toms = [(s, D["tomLo"], 4) for s in (18, 19, 21, 23)]
        longer = [(s, D["snare"], 4) for s in (12, 13, 15, 17)]
        events = lambda hits, fill, before: Drummer.events(None, sorted(hits), {**ASK, "fill": fill}, "FUNK", before)["fill"]  # noqa: E731
        for before in ([groove] * 4, []):
            self.assertIsNone(events(groove, 1, before))
            self.assertEqual(events(groove[:3] + toms, 1, before), {"from": 3, "to": 4})
            self.assertEqual(events(groove[:2] + longer + toms, 2, before), {"from": 2, "to": 4})
        self.assertIsNone(events(groove[:3] + toms, 0, [groove]))

    def test_a_variation_is_close_and_not_the_same(self) -> None:
        groove = [(0, D["kick"], 4), (6, D["snare"], 4), (12, D["kick"], 4), (18, D["snare"], 4)]
        other = sorted(groove + [(15, D["kick"], 3)])
        self.assertFalse(varies(groove + [(9, D["snare"], 0)], [groove]))
        self.assertTrue(varies(other, [groove]))
        self.assertFalse(varies(other, [other, groove]), "back to the other half of a two-bar groove")
        self.assertFalse(varies([(s, D["kick"], 4) for s in (1, 3, 5)], [groove]))
        self.assertEqual([is_settled(x) for x in ([groove] * 3, [groove] * 4, [groove, other] * 3, [groove, other] * 4, [other] + [groove] * 3)], [False, True, False, True, False])
        self.assertEqual(loud_snares(groove + [(9, D["snare"], 0), (21, D["tomHi"], 3)]), 3)


if __name__ == "__main__":
    unittest.main()
