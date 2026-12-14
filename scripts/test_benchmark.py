#!/usr/bin/env python3
"""Unit tests for scripts/benchmark.py (determinism, binary parsing, stats, compatibility, regressions)."""

import json
import struct
import tempfile
import unittest
from pathlib import Path

import benchmark as bm


class BenchmarkSuiteTests(unittest.TestCase):
    def test_workload_determinism(self):
        days = ["2026-12-07", "2026-12-08", "2026-12-12"]
        segs = ["4d0283:1797076800000", "a19d84:1797076800000"]
        f1, ops1 = bm.build_workload("mixed", "2026-12-12", ["EPKK", "EGLL", "KJFK"], days, segs, seed=42)
        f2, ops2 = bm.build_workload("mixed", "2026-12-12", ["EPKK", "EGLL", "KJFK"], days, segs, seed=42)
        self.assertEqual(f1, "fixed")
        self.assertEqual(f1, f2)
        self.assertEqual([o.path for o in ops1], [o.path for o in ops2])

        f_scale, ops_scale = bm.build_workload("scaling", "2026-12-12", ["EPKK"], days, segs, seed=42)
        self.assertEqual(f_scale, "scaling")
        self.assertTrue(any(o.scenario == "m4_flow_scaling" for o in ops_scale))

    def test_m41_scaling_profiles_cache_modes_and_workload_identity(self):
        days = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]
        segs = ["4d0283:1797076800000"]
        for prof, label in [("scaling-7d", "7d"), ("scaling-14d", "14d"), ("scaling-30d", "30d")]:
            fam, ops = bm.build_workload(prof, "2026-12-12", ["EPKK", "EGLL", "KJFK"], days, segs, seed=7)
            self.assertEqual(fam, prof)
            scaling_ops = [o for o in ops if o.scenario == "m4_flow_scaling"]
            self.assertTrue(scaling_ops)
            self.assertTrue(all(o.window_label == label for o in scaling_ops))
            self.assertTrue(any(o.cache_phase == "uncached" and "cache=0" in o.path for o in scaling_ops))
            self.assertTrue(any(o.cache_phase == "cached" and "cache=1" in o.path for o in scaling_ops))

        wid1 = bm.compute_workload_identity("scaling-7d", "scaling-7d", bm.build_workload("scaling-7d", "2026-12-12", ["EPKK"], days, segs, seed=7)[1])
        wid2 = bm.compute_workload_identity("scaling-7d", "scaling-7d", bm.build_workload("scaling-7d", "2026-12-12", ["EPKK"], days, segs, seed=7)[1])
        wid3 = bm.compute_workload_identity("scaling-14d", "scaling-14d", bm.build_workload("scaling-14d", "2026-12-12", ["EPKK"], days, segs, seed=7)[1])
        self.assertEqual(wid1, wid2)
        self.assertNotEqual(wid1, wid3)

        fam_rb, _ = bm.build_workload("concurrent-rebuild", "2026-12-12", ["EPKK"], days, segs, seed=7)
        fam_imp, _ = bm.build_workload("concurrent-import", "2026-12-12", ["EPKK"], days, segs, seed=7)
        fam_live, ops_live = bm.build_workload("live-sky", "2026-12-12", ["EPKK"], days, segs, seed=7)
        self.assertEqual(fam_rb, "concurrent-rebuild")
        self.assertEqual(fam_imp, "concurrent-import")
        self.assertEqual(fam_live, "live-sky")
        self.assertTrue(any(o.endpoint == "/api/v1/live/snapshot" for o in ops_live))
        self.assertTrue(any(o.scenario == "live_historical_coexistence" for o in ops_live))

    def test_binary_metadata_extractors(self):
        # FSB1
        fsb1 = b"FSB1" + struct.pack("<HHIIqI", 1, 1, 12, 3456, 1797033600000, 0)
        m1 = bm.parse_fsb1_metadata(fsb1)
        self.assertTrue(m1["valid"])
        self.assertEqual(m1["segment_count"], 12)
        self.assertEqual(m1["point_count"], 3456)
        self.assertTrue(m1["limit_hit"])

        # FSG1 (4 magic + 2 ver + 1 lod + 1 reserved + 4 feature_count = 12 bytes)
        fsg1 = b"FSG1" + struct.pack("<HBBI", 1, 2, 0, 1108)
        m2 = bm.parse_fsg1_metadata(fsg1)
        self.assertTrue(m2["valid"])
        self.assertEqual(m2["lod"], 2)
        self.assertEqual(m2["feature_count"], 1108)

        # FSF1
        fsf1 = b"FSF1" + struct.pack("<HBBffIIIQQ", 1, 5, 2, 168.0, 252.9, 6000, 180, 48, 2500000, 420000)
        m3 = bm.parse_fsf1_metadata(fsf1)
        self.assertTrue(m3["valid"])
        self.assertEqual(m3["h3_res"], 5)
        self.assertEqual(m3["source_table"], "flow_cells_hourly")
        self.assertEqual(m3["cell_count"], 6000)
        self.assertEqual(m3["total_crossings"], 420000)
        self.assertFalse(m3["limit_hit"])

    def test_server_timing_and_stats(self):
        st = bm.parse_server_timing("db;dur=12.45, process;dur=1.20, serialize;dur=0.35, total;dur=14.00")
        self.assertAlmostEqual(st["db"], 12.45)
        self.assertAlmostEqual(st["total"], 14.00)

        s = bm.compute_stats([10.0, 20.0, 30.0, 40.0, 100.0], total_count=6, error_count=1, incomplete_count=1)
        self.assertEqual(s["count"], 5)
        self.assertTrue(s["small_sample_warning"])
        self.assertEqual(s["p50"], 30.0)
        self.assertAlmostEqual(s["error_rate_pct"], 16.67, places=1)

    def test_baseline_compatibility_and_regression_detection(self):
        base = {
            "run_id": "base-1",
            "workload_family": "fixed",
            "overall_http": {"error_rate_pct": 0.0},
            "by_scenario": {"startup": {"p50": 20.0, "p95": 40.0}},
            "by_ch_category": {"tracks_regional_bin": {"latency_ms": {"p95": 100.0}, "peak_mem_max_mib": 50.0}},
        }
        cand_incompat = dict(base, run_id="cand-scale", workload_family="scaling")
        cmp_incompat = bm.compare_summaries(base, cand_incompat)
        self.assertFalse(cmp_incompat["compatible"])

        cand_reg = {
            "run_id": "cand-reg",
            "workload_family": "fixed",
            "overall_http": {"error_rate_pct": 0.0},
            "by_scenario": {"startup": {"p50": 30.0, "p95": 65.0}},  # +62.5% regression
            "by_ch_category": {"tracks_regional_bin": {"latency_ms": {"p95": 105.0}, "peak_mem_max_mib": 90.0}},  # +80% mem
        }
        cmp_reg = bm.compare_summaries(base, cand_reg, max_p95_reg_pct=25.0, max_mem_reg_pct=30.0)
        self.assertTrue(cmp_reg["compatible"])
        self.assertEqual(len(cmp_reg["regressions"]), 2)

    def test_build_commit_provenance_and_dirty_flag(self):
        tag, dirty, src = bm.resolve_build_tag({"build_commit": "2df9b89", "build_dirty": False}, "aaaa111", True)
        self.assertEqual(tag, "2df9b89")
        self.assertFalse(dirty)
        self.assertEqual(src, "server:/health/ready")

        tag2, dirty2, _ = bm.resolve_build_tag({"build_commit": "2df9b89", "build_dirty": True}, "2df9b89", False)
        self.assertEqual(tag2, "2df9b89-dirty")
        self.assertTrue(dirty2)

        tag3, dirty3, src3 = bm.resolve_build_tag({}, "2df9b89", True)
        self.assertEqual(tag3, "2df9b89-dirty")
        self.assertTrue(dirty3)
        self.assertEqual(src3, "local:git")

    def test_report_bundle_generation(self):
        with tempfile.TemporaryDirectory() as td:
            out_dir = Path(td) / "20261214T200000Z-abc1234"
            summary = {
                "report_schema_version": bm.REPORT_SCHEMA_VERSION,
                "run_id": "20261214T200000Z-abc1234",
                "started_utc": "2026-12-14T20:00:00Z",
                "git_commit": "abc1234",
                "profile": "quick",
                "workload_family": "fixed",
                "base_url": "http://127.0.0.1:18080",
                "concurrency": 1,
                "repetitions": 2,
                "warmup": 1,
                "elapsed_wall_s": 1.25,
                "cumulative_ch_ms": 42.0,
                "cache_conditions": "warm_after_warmup",
                "correlated_ch_queries": 1,
                "missing_ch_queries": 0,
                "overall_http": bm.compute_stats([15.0, 20.0]),
                "by_scenario": {"startup": bm.compute_stats([15.0, 20.0])},
                "by_ch_category": {
                    "availability_days": {
                        "latency_ms": bm.compute_stats([8.0]),
                        "cpu_avg_ms": 4.0,
                        "peak_mem_max_mib": 9.5,
                        "read_rows_avg": 15.0,
                    }
                },
            }
            bm.write_report_bundle(
                out_dir=out_dir,
                summary=summary,
                environment={"before": {"clickhouse": {"version": "26.11"}, "cpu": {"cores": 4, "model": "test"}, "memory": {"memtotal_gib": 16}}, "after": {}},
                workload={"profile": "quick", "operations": []},
                http_records=[],
                ch_rows=[],
                regressions=None,
                errors=[],
            )
            for fname in [
                "report.md", "summary.json", "environment.json", "workload.json",
                "http_requests.csv", "clickhouse_queries.csv", "regressions.json", "errors.json",
            ]:
                self.assertTrue((out_dir / fname).exists(), f"missing {fname}")


if __name__ == "__main__":
    unittest.main()
