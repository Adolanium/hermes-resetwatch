"""Claude's model-scoped weekly limits must appear in both Desktop probes."""
import json
import unittest
from typing import Any
from unittest.mock import patch

import httpx

from test_probe_runtime import probes


RESET = "2026-12-10T12:00:00+00:00"


def scoped_limit(model: Any = "Fable", **fields):
    return {
        "kind": "weekly_scoped", "percent": 92, "percent_precise": 91.7,
        "resets_at": RESET, "scope": {"model": {"display_name": model}},
        "severity": "critical", "is_active": True, **fields,
    }


def row(label, used):
    return {
        "label": label, "used_percent": used, "remaining_percent": 100.0 - used,
        "reset_at": RESET, "detail": None,
    }


class ClaudeUsageTests(unittest.TestCase):
    def fetch(self, probe, payload, profile=None):
        def respond(request):
            self.assertEqual(request.method, "GET")
            if str(request.url) == probe.CLAUDE_OAUTH_USAGE_URL:
                # Exercise the parser's NaN/Infinity guard too (invalid JSON numbers
                # that Python's decoder accepts); no real HTTP transport is used.
                return httpx.Response(200, content=json.dumps(payload).encode())
            self.assertEqual(str(request.url), probe.CLAUDE_OAUTH_PROFILE_URL)
            return httpx.Response(200, json=profile or {})

        client = httpx.Client(transport=httpx.MockTransport(respond))
        self.addCleanup(client.close)
        with patch.object(httpx, "Client", return_value=client), \
             patch.object(probe, "_anthropic_ratelimit_remaining", return_value=0), \
             patch.object(probe, "_clear_anthropic_ratelimit"):
            return probe._fetch_claude_usage("fake-test-token")

    def test_plan_display_label_overrides_legacy_tier(self):
        profile = {"organization": {"plan_display_label": " Ultra plan ",
                                    "rate_limit_tier": "default_claude_max_20x"}}
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertEqual(probe.infer_claude_plan_name(profile), "Ultra")
                snap = self.fetch(probe, {"limits": [scoped_limit()]}, profile)
                self.assertEqual(snap["plan"], "Ultra")

    def test_scoped_week_uses_precise_percent_beside_all_model_week(self):
        payload = {
            "seven_day": {"utilization": 73, "resets_at": RESET},
            "seven_day_opus": None, "seven_day_sonnet": None,
            "limits": [scoped_limit()],
        }
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertEqual(self.fetch(probe, payload)["windows"],
                                 [row("Current week", 73.0), row("Fable week", 91.7)])

    def test_scoped_week_deduplicates_legacy_and_repeated_model_labels(self):
        payload = {
            "seven_day_opus": {"utilization": 40, "resets_at": RESET},
            "seven_day_sonnet": {"utilization": 30, "resets_at": RESET},
            "limits": [scoped_limit(" opus "), scoped_limit("SONNET"),
                       scoped_limit(), scoped_limit("fable", percent_precise=80)],
        }
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertEqual(self.fetch(probe, payload)["windows"],
                                 [row("Opus week", 40.0), row("Sonnet week", 30.0),
                                  row("Fable week", 91.7)])

    def test_scoped_week_falls_back_to_percent_when_precision_is_absent(self):
        limit = scoped_limit(percent=0)
        del limit["percent_precise"]
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertEqual(self.fetch(probe, {"limits": [limit]})["windows"],
                                 [row("Fable week", 0.0)])

    def test_scoped_week_skips_missing_or_invalid_percent(self):
        limits = [scoped_limit()]
        del limits[0]["percent"]
        del limits[0]["percent_precise"]
        for value in (None, True, False, "92", [], {}, float("nan"),
                      float("inf"), float("-inf")):
            limits.append(scoped_limit(percent=value, percent_precise=value))
        # An explicitly invalid precise value is not replaced with rounded data.
        limits.append(scoped_limit(percent_precise=None))
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertIsNone(self.fetch(probe, {"limits": limits}))

    def test_scoped_week_clamps_finite_percent(self):
        for source, probe in probes():
            for pct, expected in ((-1, 0.0), (101, 100.0)):
                with self.subTest(source=source, pct=pct):
                    self.assertEqual(self.fetch(probe, {"limits": [
                        scoped_limit(percent_precise=pct)]})["windows"],
                        [row("Fable week", expected)])

    def test_scoped_week_sanitizes_and_bounds_model_names(self):
        for source, probe in probes():
            for name, expected in (("  Fable\t5.2\n+ preview!\x1b\u202e", "Fable 5.2 + preview"),
                                   ("X" * 40, "X" * 24)):
                with self.subTest(source=source, name=name):
                    self.assertEqual(self.fetch(probe, {"limits": [scoped_limit(name)]})["windows"],
                                     [row(f"{expected} week", 91.7)])

    def test_scoped_week_skips_malformed_scopes_and_unrelated_kinds(self):
        limits = [None, "weekly_scoped", [], scoped_limit(kind="weekly"),
                  scoped_limit(kind="daily_scoped")]
        limits += [scoped_limit(scope=scope) for scope in
                   (None, [], "Fable", {}, {"model": None}, {"model": "Fable"})]
        limits += [scoped_limit(name) for name in (None, 123, True, {}, [], "", "\n!<>")]
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertIsNone(self.fetch(probe, {"limits": limits}))

    def test_non_array_limits_leave_legacy_payload_unchanged(self):
        for source, probe in probes():
            for limits in (None, {}, "weekly_scoped", 42, True):
                with self.subTest(source=source, limits=limits):
                    snap = self.fetch(probe, {
                        "seven_day": {"utilization": 72, "resets_at": RESET},
                        "limits": limits,
                    })
                    self.assertEqual(snap["windows"], [row("Current week", 72.0)])

    def test_plan_display_label_strips_only_trailing_plan_and_is_bounded(self):
        cases = (("Ultra PLAN", "Ultra"), ("Ultra", "Ultra"),
                 ("Business plan plus", "Business plan plus"),
                 ("X" * 40 + " plan", "X" * 40))
        for source, probe in probes():
            for label, expected in cases:
                with self.subTest(source=source, label=label):
                    self.assertEqual(probe.infer_claude_plan_name({
                        "organization": {"plan_display_label": label}}), expected)

    def test_invalid_plan_display_label_falls_back_to_legacy_tier(self):
        for source, probe in probes():
            for label in (None, "", "   ", "X" * 41, 123, [], {},
                          "Ultra\nplan", "Ultra\x1b plan"):
                with self.subTest(source=source, label=label):
                    self.assertEqual(probe.infer_claude_plan_name({"organization": {
                        "plan_display_label": label, "rate_limit_tier": "default_claude_max_20x",
                    }}), "Max 20x")

    def test_legacy_payload_keeps_existing_windows_plan_and_extra_usage(self):
        payload = {
            key: {"utilization": used, "resets_at": RESET}
            for key, used in (("five_hour", 7), ("seven_day", 72),
                              ("seven_day_opus", 90), ("seven_day_sonnet", 0))
        }
        payload["extra_usage"] = {"is_enabled": True, "used_credits": 1,
                                  "monthly_limit": 10, "currency": "USD"}
        for source, probe in probes():
            with self.subTest(source=source):
                self.assertEqual(self.fetch(probe, payload), {
                    "provider": "anthropic", "plan": "Max", "windows": [
                        row("Current session", 7.0), row("Current week", 72.0),
                        row("Opus week", 90.0), row("Sonnet week", 0.0),
                    ], "details": ["Extra usage: 1.00 / 10.00 USD"],
                })

    def test_legacy_plan_inference_is_unchanged_without_display_label(self):
        cases = [
            ({"organization": {"rate_limit_tier": "default_claude_max_20x"}}, {}, "Max 20x"),
            ({"organization": {"rate_limit_tier": "default_claude_max_5x"}}, {}, "Max 5x"),
            ({"account": {"has_claude_max": True}}, {}, "Max"),
            ({"account": {"has_claude_pro": True}}, {}, "Pro"),
            ({"organization": {"organization_type": "claude_team"}}, {}, "Team"),
            ({"organization": {"organization_type": "claude_enterprise"}}, {}, "Enterprise"),
            ({}, {"seven_day_opus": {"utilization": 10}}, "Max"),
            ({}, {"extra_usage": {"is_enabled": True}}, "Max"),
            ({}, {"seven_day": {"utilization": 10}}, "Pro"),
            ({}, {}, None),
        ]
        for source, probe in probes():
            for profile, payload, expected in cases:
                with self.subTest(source=source, profile=profile, payload=payload):
                    self.assertEqual(probe.infer_claude_plan_name(profile, payload), expected)


if __name__ == "__main__":
    unittest.main()
