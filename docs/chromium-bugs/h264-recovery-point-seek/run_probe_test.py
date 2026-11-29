#!/usr/bin/env python3

import json
import unittest
import urllib.parse

from run_probe import (
    ProbeError,
    build_probe_query,
    outcome_exit_code,
    parse_drop_relative,
    stable_json,
    validate_probe_options,
    validate_probe_result,
)


class DropRelativeTest(unittest.TestCase):
    def test_parses_repeated_and_comma_separated_values(self) -> None:
        self.assertEqual(parse_drop_relative(["1,2", "7"]), (1, 2, 7))

    def test_empty_input_is_empty_tuple(self) -> None:
        self.assertEqual(parse_drop_relative(None), ())
        self.assertEqual(parse_drop_relative([]), ())

    def test_rejects_empty_and_non_integer_fields(self) -> None:
        with self.assertRaisesRegex(ValueError, "must not be empty"):
            parse_drop_relative(["1,"])
        with self.assertRaisesRegex(ValueError, "not an integer"):
            parse_drop_relative(["one"])


class QueryTest(unittest.TestCase):
    def test_builds_stable_complete_query(self) -> None:
        query = build_probe_query(
            sample="fixture file.h264",
            start=22,
            count=26,
            drop_relative=(1, 2),
            hardware="prefer-software",
            codec="avc1.640029",
            width=1280,
            height=720,
        )
        self.assertEqual(
            query,
            "sample=fixture+file.h264&start=22&count=26&drop=1%2C2&"
            "hardware=prefer-software&codec=avc1.640029&width=1280&height=720",
        )

    def test_omits_optional_count_and_drop(self) -> None:
        query = build_probe_query(sample="fixture.h264")
        values = dict(urllib.parse.parse_qsl(query))
        self.assertNotIn("count", values)
        self.assertNotIn("drop", values)
        self.assertNotIn("hardware", values)

    def test_includes_explicit_no_preference(self) -> None:
        query = build_probe_query(
            sample="fixture.h264",
            hardware="no-preference",
        )
        values = dict(urllib.parse.parse_qsl(query))
        self.assertEqual(values["hardware"], "no-preference")

    def test_rejects_invalid_ranges_and_duplicates(self) -> None:
        base = {
            "sample": "fixture.h264",
            "start": 0,
            "count": 4,
            "drop_relative": (),
            "hardware": "no-preference",
            "codec": "avc1.640029",
            "width": 1280,
            "height": 720,
        }
        for changes, message in (
            ({"start": -1}, "start"),
            ({"count": 0}, "count"),
            ({"drop_relative": (0,)}, "greater than zero"),
            ({"drop_relative": (4,)}, "outside count"),
            ({"drop_relative": (1, 1)}, "duplicate"),
            ({"hardware": "definitely-hardware"}, "unknown hardware"),
            ({"width": 0}, "width and height"),
        ):
            with self.subTest(changes=changes):
                options = {**base, **changes}
                with self.assertRaisesRegex(ValueError, message):
                    validate_probe_options(**options)


class ResultTest(unittest.TestCase):
    def test_validates_only_top_level_outcome(self) -> None:
        result = {"outcome": "success", "pageSpecificField": {"anything": True}}
        self.assertIs(validate_probe_result(result), result)

    def test_accepts_probe_error_and_rejects_unknown_shapes(self) -> None:
        self.assertEqual(
            validate_probe_result({"outcome": "probe-error"})["outcome"],
            "probe-error",
        )
        with self.assertRaises(ProbeError):
            validate_probe_result([])
        with self.assertRaises(ProbeError):
            validate_probe_result({"outcome": "decoder-exploded"})

    def test_exit_codes_without_expectation(self) -> None:
        self.assertEqual(outcome_exit_code("success", None), 0)
        self.assertEqual(outcome_exit_code("async-error", None), 0)
        self.assertEqual(outcome_exit_code("probe-error", None), 1)

    def test_exit_codes_with_expectation(self) -> None:
        self.assertEqual(outcome_exit_code("async-error", "async-error"), 0)
        self.assertEqual(outcome_exit_code("success", "async-error"), 2)
        self.assertEqual(outcome_exit_code("probe-error", "probe-error"), 0)
        self.assertEqual(outcome_exit_code("probe-error", "any"), 0)

    def test_json_is_compact_sorted_and_strict(self) -> None:
        rendered = stable_json({"z": 1, "a": "ok"})
        self.assertEqual(rendered, '{"a":"ok","z":1}')
        self.assertEqual(json.loads(rendered), {"a": "ok", "z": 1})
        with self.assertRaises(ValueError):
            stable_json({"bad": float("nan")})


if __name__ == "__main__":
    unittest.main()
