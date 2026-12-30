import unittest

from paired import live_diagnostic, paired_comparison


def sample():
    cases = [
        (0.8, 1, [0.5, 0.6, 0.73]),
        (0.25, 0, [0.5, 0.4, 0.31]),
        (0.55, 1, [0.5, 0.5, 0.5]),
        (0.3, 0, [0.5, 0.4, 0.35]),
        (0.4, 1, [0.5, 0.6, 0.66]),
        (0.7, 1, [0.5, 0.6, 0.66]),
        (0.9, 1, [0.5, 0.6, 0.83]),
        (0.1, 0, [0.5, 0.4, 0.2]),
    ]
    return [
        dict(tournamentId="T", matchId=str(i), checkpoint=10, status="scored",
             p=p, y=y, baselines=baseline)
        for i, (p, y, baseline) in enumerate(cases)
    ]


class PairedTests(unittest.TestCase):
    def test_one_seed_per_checkpoint_and_shared_whole_match_indices(self):
        rows = sample()
        result = paired_comparison(rows)
        self.assertEqual(result["n"], 8)
        self.assertEqual(result, paired_comparison(rows[::-1]))
        for gain, expected in zip(result["meanGains"], [0.141875, 0.063125, -0.002925]):
            self.assertAlmostEqual(gain, expected, places=12)
        self.assertAlmostEqual(result["lowerBound"], -0.0747125, places=12)

    def test_a_tied_comparator_cannot_qualify(self):
        rows = sample()
        for row in rows:
            row.update(checkpoint=0, p=0.5, baselines=[0.5, 0.5])
        self.assertEqual(paired_comparison(rows)["lowerBound"], 0.0)

    def test_live_diagnostics_cannot_relax_protocol_width(self):
        rows = sample()
        for row in rows:
            row["p"] = row["baselines"].pop()
        with self.assertRaises(ValueError):
            paired_comparison(rows)
        self.assertAlmostEqual(live_diagnostic(rows, "lead")["lowerBound"], 0.0357375)
        for kind in ("blend", "unknown"):
            with self.assertRaises(ValueError):
                live_diagnostic(rows, kind)
        for row in rows:
            row["checkpoint"] = 0
        with self.assertRaises(ValueError):
            live_diagnostic(rows, "lead")
        self.assertEqual(paired_comparison(rows)["n"], len(rows))

    def test_a_match_must_be_unique_scored_and_from_the_same_trial(self):
        rows = sample()
        for override in [
            {"matchId": "0"}, {"checkpoint": 20}, {"tournamentId": "other"},
            {"status": "missed"}, {"p": float("nan")}, {"baselines": [0.5]}
        ]:
            with self.subTest(override=override), self.assertRaises(ValueError):
                paired_comparison([rows[0], {**rows[1], **override}])
