import builtins
import curses
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "fleet"))
sys.dont_write_bytecode = True

import node as slopnode
import stats
import tuidraw as td


class FakeWin:
    def __init__(self, h, w):
        self.h, self.w = h, w
        self.grid = [[" "] * w for _ in range(h)]
        self.outside = []

    def getmaxyx(self):
        return self.h, self.w

    def addstr(self, y, x, s, attr=0):
        if y < 0 or y >= self.h or x < 0 or x + len(s) > self.w or (y == self.h - 1 and x + len(s) >= self.w):
            self.outside.append((y, x, s))
            raise curses.error("outside")
        for i, ch in enumerate(s):
            self.grid[y][x + i] = ch

    def text(self):
        return "\n".join("".join(r) for r in self.grid)


class Unicode(unittest.TestCase):
    def setUp(self):
        td.set_unicode(True)
        td.mono()

    def test_spark_scales_low_to_high(self):
        self.assertEqual(td.spark([0, 1, 2, 3, 4, 5, 6, 7, 8], 9, 0, 8), "▁▁▂▃▄▅▆▇█")

    def test_spark_pads_left_and_keeps_the_newest(self):
        self.assertEqual(td.spark([5, 5], 4, 0, 10), "  ▄▄")
        self.assertEqual(td.spark(range(100), 3, 0, 99), "███")
        self.assertEqual(len(td.spark(range(100), 10)), 10)

    def test_spark_of_nothing_is_blank(self):
        self.assertEqual(td.spark([], 5), "     ")
        self.assertEqual(td.spark([None, None], 3), "   ")
        self.assertEqual(td.spark([1, 2], 0), "")

    def test_spark_of_a_flat_line_does_not_divide_by_zero(self):
        self.assertEqual(len(td.spark([3, 3, 3], 3)), 3)

    def test_bar_fills_in_eighths_and_clamps(self):
        self.assertEqual(td.bar(0, 4), "····")
        self.assertEqual(td.bar(0.5, 4), "██··")
        self.assertEqual(td.bar(1, 4), "████")
        self.assertEqual(td.bar(2, 4), "████")
        self.assertEqual(td.bar(-1, 4), "····")
        self.assertEqual(td.bar(0.5625, 4), "██▎·")

    def test_braille_has_the_asked_shape(self):
        rows = td.braille(range(50), 10, 3)
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(len(r) == 10 for r in rows))
        self.assertTrue(all(0x2800 <= ord(ch) <= 0x28FF for r in rows for ch in r))

    def test_braille_dots_for_a_low_and_a_high_point(self):
        self.assertEqual(td.braille([0, 100], 1, 1, 0, 100), ["⣸"])
        self.assertEqual(td.braille([100, 100], 1, 1, 0, 100), ["⣿"])
        self.assertEqual(td.braille([0, 0], 1, 1, 0, 100), ["⣀"])

    def test_braille_fills_under_the_line_and_leaves_the_rows_above_empty(self):
        rows = td.braille([40, 40, 40, 40], 2, 2, 0, 100)
        self.assertEqual(rows[1], "⣿⣿")
        self.assertEqual(rows[0], "⠀⠀")

    def test_braille_line_mode_only_draws_the_line(self):
        rows = td.braille([0, 100], 1, 2, 0, 100, fill=False)
        self.assertEqual(rows[1][0], chr(0x2800 | 0x40 | 0x80 | 0x08 | 0x10 | 0x20))

    def test_braille_right_aligns_short_history(self):
        rows = td.braille([100], 3, 1, 0, 100)
        self.assertEqual(rows[0][:2], "⠀⠀")
        self.assertNotEqual(rows[0][2], "⠀")

    def test_braille_of_nothing_is_blank_rows(self):
        self.assertEqual(td.braille([], 4, 2), ["    ", "    "])
        self.assertEqual(td.braille([1], 0, 2), [])


class Ascii(unittest.TestCase):
    def setUp(self):
        td.set_unicode(False)

    def tearDown(self):
        td.set_unicode(True)

    def test_spark_and_bar_are_plain_ascii(self):
        s = td.spark([0, 4, 9], 3, 0, 9)
        self.assertEqual(s, ".=@")
        self.assertEqual(td.bar(0.5, 4), "##..")

    def test_charts_fall_back_to_columns(self):
        rows = td.chart_rows([0, 50, 100], 3, 2, 0, 100)
        self.assertEqual(rows, ["  #", " ##"])

    def test_boxes_are_ascii(self):
        win = FakeWin(3, 6)
        td.box(win, 0, 0, 3, 6)
        self.assertEqual(win.text().splitlines()[0], "+----+")


class Colour(unittest.TestCase):
    def test_dumb_and_no_color_terms_get_no_colour(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("NO_COLOR", None)
            self.assertFalse(td.color_wanted("dumb"))
            self.assertFalse(td.color_wanted(""))
            self.assertTrue(td.color_wanted("xterm-256color"))
            os.environ["NO_COLOR"] = "1"
            self.assertFalse(td.color_wanted("xterm-256color"))

    def test_init_without_colours_keeps_attributes(self):
        with mock.patch.object(td.curses, "has_colors", return_value=False), mock.patch.dict(os.environ, {"TERM": "xterm"}):
            os.environ.pop("NO_COLOR", None)
            td.init_colors()
        self.assertFalse(td.STATE["color"])
        self.assertEqual(td.C["sel"], curses.A_REVERSE)
        self.assertEqual(td.C["fg"], 0)

    def test_utf8_detection(self):
        self.assertTrue(td.unicode_ok("UTF-8"))
        self.assertFalse(td.unicode_ok("ANSI_X3.4-1968"))


class ReadEnv(unittest.TestCase):
    def test_a_permission_error_is_unreadable_not_a_crash(self):
        real = builtins.open

        def guarded(path, *a, **k):
            if str(path).endswith("pair.env"):
                raise PermissionError(13, "Permission denied", path)
            return real(path, *a, **k)

        with mock.patch("builtins.open", guarded):
            env = slopnode.read_env("/etc/slop-node/pair.env")
        self.assertIsInstance(env, slopnode.Unreadable)
        self.assertEqual(dict(env), {})
        self.assertEqual(env.why, "needs root")

    def test_missing_file_is_still_empty(self):
        env = slopnode.read_env("/nonexistent/pair.env")
        self.assertEqual(env, {})
        self.assertNotIsInstance(env, slopnode.Unreadable)

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root reads everything")
    def test_a_real_unreadable_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pair.env")
            with open(p, "w") as f:
                f.write("NODE_IP=10.66.0.9\n")
            os.chmod(p, 0)
            self.assertIsInstance(slopnode.read_env(p), slopnode.Unreadable)

    def test_box_shows_the_pair_fields_as_unavailable(self):
        with mock.patch.object(slopnode, "read_env", side_effect=lambda p: slopnode.Unreadable(p, "needs root") if p.endswith("pair.env") else {}):
            box = stats.Box()
            c = stats.Collector(box)
        self.assertTrue(box.is_node)
        self.assertEqual(box.ip, "")
        self.assertIn("ip unavailable (needs root)", box.ip_text())
        if "SLOP_STATS_HUB_URL" not in os.environ:
            self.assertIsNone(box.hub_url)
        text = "\n".join(t for t, _ in stats.header_lines(c))
        self.assertIn("pair.env unavailable (needs root)", text)
        self.assertIn("hub address unavailable (needs root)", text)
        self.assertIn("ops token unavailable (needs root)", box.no_token_why())


class Proc(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(self.d.name, "net"))
        self.old = stats.PROC
        stats.PROC = self.d.name

    def tearDown(self):
        stats.PROC = self.old
        self.d.cleanup()

    def write(self, rel, text):
        with open(os.path.join(self.d.name, rel), "w") as f:
            f.write(text)

    def dev(self, rx, tx):
        self.write("net/dev", "Inter-|   Receive\n face |bytes\n    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n" f"  eth0: {rx} 10 0 0 0 0 0 0 {tx} 12 0 0 0 0 0 0\n" "  wg-slop: 9 1 0 0 0 0 0 0 9 1 0 0 0 0 0 0\n")

    def test_default_route_picks_the_interface(self):
        self.dev(5000, 7000)
        self.write("net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nwg-slop\t0042A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\neth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n")
        self.assertEqual(stats.net_counters(), ("eth0", 5000, 7000))

    def test_without_a_route_the_first_real_interface(self):
        self.dev(5000, 7000)
        self.assertEqual(stats.net_counters(), ("eth0", 5000, 7000))

    def test_rx_tx_are_deltas_per_second(self):
        self.dev(1000, 2000)
        self.write("stat", "cpu 10 0 10 100 5 0 0 0 0 0\n")
        self.write("meminfo", "MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 100 kB\nSwapFree: 75 kB\n")
        c = stats.Collector(stats.Box())
        with mock.patch.object(stats.time, "monotonic", return_value=100.0):
            c.host()
        self.dev(4000, 2600)
        self.write("stat", "cpu 20 0 20 160 25 0 0 0 0 0\n")
        with mock.patch.object(stats.time, "monotonic", return_value=103.0):
            c.host()
        _, h = c.get("host")
        self.assertEqual(h["net"]["iface"], "eth0")
        self.assertAlmostEqual(h["net"]["rx"], 1000.0)
        self.assertAlmostEqual(h["net"]["tx"], 200.0)
        self.assertEqual(c.series("rx"), [1000.0])
        self.assertAlmostEqual(h["cpu"], 100.0 * (1 - 80 / 100))
        self.assertAlmostEqual(h["iowait"], 20.0)
        self.assertEqual(h["swap"], (25 * 1024, 100 * 1024))
        self.assertEqual(len(c.series("cpu")), 1)

    def test_a_counter_reset_is_no_point(self):
        self.dev(9000, 9000)
        c = stats.Collector(stats.Box())
        c.host()
        self.dev(10, 10)
        c.host()
        self.assertEqual(c.series("rx"), [])


def sample(i):
    return {"at": f"2026-12-02T20:{i // 60:02d}:{i % 60:02d}Z", "host": {"cpu_pct": float(i % 100), "mem_used": 1000 + i, "net": {"iface": "eth0", "rx_bps": 800.0 * i, "tx_bps": 80.0}},
            "containers": [{"name": "api-node9", "cpu_pct": 1.5, "mem_bytes": 123}], "site": {"viewers": i, "live": 2}}


class History(unittest.TestCase):
    def test_deques_hold_240(self):
        c = stats.Collector(stats.Box())
        for i in range(500):
            c.push("cpu", i)
            c.push_container("api-node9", i, i)
        self.assertEqual(len(c.series("cpu")), 240)
        self.assertEqual(c.series("cpu")[-1], 499.0)
        self.assertEqual(len(c.container_series("api-node9", "cpu")), 240)
        c.push("cpu", None)
        self.assertEqual(len(c.series("cpu")), 240)

    def test_seed_fills_history_before_live_points(self):
        c = stats.Collector(stats.Box())
        c.push("cpu", 77)
        c.seed([sample(i) for i in range(240)])
        cpu = c.series("cpu")
        self.assertEqual(len(cpu), 240)
        self.assertEqual(cpu[-1], 77.0)
        self.assertEqual(cpu[-2], 239 % 100)
        self.assertEqual(c.series("rx")[-1], 800.0 * 239 / 8)
        self.assertEqual(len(c.series("viewers")), 240)
        self.assertEqual(len(c.container_series("api-node9", "cpu")), 240)
        self.assertEqual(c.container_series("api-node9", "mem")[0], 123.0)

    def test_seed_tolerates_junk(self):
        c = stats.Collector(stats.Box())
        self.assertEqual(c.seed([None, {"host": None}, {"host": {"cpu_pct": "x"}}, 5]), 0)
        self.assertEqual(c.seed({"no": "list"}), 0)
        self.assertEqual(c.series("cpu"), [])

    def test_seed_from_the_agent_and_empty_when_it_is_gone(self):
        token = "opstoken-SECRET-check"
        seen = []

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                seen.append(self.path)
                if self.path == "/health":
                    body = {"ok": True}
                elif self.path.startswith("/api/metrics") and self.headers.get("authorization") == f"Bearer {token}":
                    body = {"samples": [sample(i) for i in range(240)] if "since=" in self.path else [sample(239)]}
                else:
                    self.send_response(401)
                    self.end_headers()
                    return
                b = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("content-length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "pair.env"), "w") as f:
                f.write("NODE_NAME=node9\nNODE_IP=10.66.0.9\n")
            with open(os.path.join(d, "ops_token"), "w") as f:
                f.write(token + "\n")
            with mock.patch.object(slopnode, "NODE_DIR", d), mock.patch.dict(os.environ, {"SLOP_STATS_AGENT_URL": f"http://127.0.0.1:{srv.server_address[1]}/health"}):
                c = stats.Collector(stats.Box())
                res = c.seed_from_agent()
                self.assertEqual(res, {"ok": True, "samples": 240})
                self.assertEqual(len(c.series("cpu")), 240)
                self.assertEqual(len(c.series("tx")), 240)
                self.assertTrue(any("since=" in p for p in seen))
                srv.shutdown()
                srv.server_close()
                gone = stats.Collector(stats.Box())
                res = gone.seed_from_agent()
                self.assertFalse(res["ok"])
                self.assertEqual(gone.series("cpu"), [])


class Screen(unittest.TestCase):
    def collector(self):
        c = stats.Collector(stats.Box())
        c.seed([sample(i) for i in range(240)])
        c.put("host", {"cpu": 46.0, "iowait": 2.5, "cores": 8, "load": ["4.85", "5.38", "5.45"], "mem": (5 * 2**30, 23 * 2**30), "swap": (2**28, 2**31),
                       "disks": [("/", 6 * 2**30, 56 * 2**30), ("/var/lib/docker", 2**30, 21 * 2**30)], "uptime": 90000, "top": [("ffmpeg", 51.0, "1"), ("node", 10.0, "2")],
                       "ffmpeg": [("ffmpeg", 51.0, "1")], "ffmpeg_cpu": 51.0, "ffmpeg_count": 1, "net": {"iface": "eth0", "rx": 1e6, "tx": 2e7}})
        ps = [{"Names": f"svc{i}-node9", "State": "running" if i else "exited", "Status": "Up 2 hours (healthy)" if i else "Exited (1)", "Labels": "com.docker.compose.project=stream"} for i in range(20)]
        c.put("ps", {"rows": ps, "err": None})
        c.put("stats", {"by": {f"svc{i}-node9": {"Name": f"svc{i}-node9", "CPUPerc": f"{i * 1.5:.2f}%", "MemUsage": "120MiB / 1GiB"} for i in range(1, 20)}, "err": None})
        c.put("tunnel", [12])
        c.put("hub", {"ok": True, "ms": 33.0})
        c.put("internet", {"ok": True, "ms": 156.0})
        c.put("local", {"api": {"ok": True, "ms": 4.0}, "api_json": {"build": "d834e95"}, "agent": {"ok": True, "ms": 1.0, "url": "x"}, "agent_json": {"build": "d834e95", "up_secs": 60, "samples": 240},
                        "metrics": {"ok": True, "json": {"samples": [{"problems": ["svc0-node9 exited"], "site": {"live": 3, "viewers": 115}}]}}})
        c.put("errors", [(f"svc{i}-node9", f"2026-12-02T21:1{i}:00.000Z ERROR thing {i} failed") for i in range(8)])
        return c

    def setUp(self):
        td.mono()
        td.set_unicode(True)

    def render(self, h, w, cur=0):
        win = FakeWin(h, w)
        rows, errs, cur = stats.draw(win, self.collector(), cur)
        return win, rows, cur

    def test_160x45_has_every_panel(self):
        win, rows, _ = self.render(45, 160)
        text = win.text()
        for want in ("slop stats", "cpu", "mem · disk", "net eth0", "site", "net checks", "containers 20", "log errors 8", "cpu trend", "mem / limit", "viewers", "j/k pick"):
            self.assertIn(want, text)
        self.assertEqual(win.outside, [])
        self.assertIn("! svc0", text)

    def test_80x24_is_still_sane(self):
        win, rows, _ = self.render(24, 80)
        text = win.text()
        for want in ("slop stats", "cpu", "mem · disk", "containers 20", "log errors 8", "tunnel", "j/k pick"):
            self.assertIn(want, text)
        self.assertEqual(win.outside, [])
        self.assertTrue(text.splitlines()[-1].startswith(" j/k pick"))

    def test_reflows_at_many_sizes(self):
        for h, w in ((10, 30), (12, 40), (24, 60), (30, 100), (30, 120), (35, 140), (50, 200), (60, 250)):
            win, _, _ = self.render(h, w)
            self.assertEqual(win.outside, [], f"{w}x{h}")

    def test_selection_scrolls_into_view(self):
        win, rows, cur = self.render(24, 80, 19)
        self.assertEqual(cur, 19)
        self.assertIn(stats.short_name(rows[19]), win.text())
        _, _, cur = self.render(24, 80, 99)
        self.assertEqual(cur, 19)

    def test_ascii_terminal(self):
        td.set_unicode(False)
        try:
            win, _, _ = self.render(45, 160)
        finally:
            td.set_unicode(True)
        self.assertTrue(all(ord(ch) < 128 for ch in win.text()))


class Once(unittest.TestCase):
    def run_once(self, node_dir, extra=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith("SLOP_")}
        env.update({"SLOP_STATS_NO_SUDO": "1", "SLOP_NODE_DIR": node_dir, "SLOP_DOCKER": "/bin/false", "SLOP_STATS_PUBLIC_URL": "", "SLOP_STATS_TIMEOUT": "1",
                    "SLOP_STATS_API_URL": "http://127.0.0.1:9/api/health", "SLOP_STATS_AGENT_URL": "http://127.0.0.1:9/health", "SLOP_STATS_HUB_URL": "http://127.0.0.1:9/health",
                    "SLOP_ROLL_FILE": os.path.join(node_dir, "roll.json")})
        env.update(extra or {})
        return subprocess.run([os.path.join(ROOT, "scripts", "slop-stats"), "--once"], env=env, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)

    def test_once_prints_a_snapshot(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "pair.env"), "w") as f:
                f.write("NODE_NAME=node7\nNODE_IP=10.66.0.7\nHUB_IP=127.0.0.1\n")
            r = self.run_once(d)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("slop stats: node7  10.66.0.7  node", r.stdout)
        self.assertIn("host   cpu ", r.stdout)
        self.assertIn("containers:", r.stdout)
        self.assertIn("recent log errors", r.stdout)
        self.assertNotIn("Traceback", r.stdout + r.stderr)

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root reads everything")
    def test_once_without_root_shows_unavailable(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pair.env")
            with open(p, "w") as f:
                f.write("NODE_NAME=node7\nNODE_IP=10.66.0.7\n")
            os.chmod(p, 0)
            r = self.run_once(d, {"SLOP_STATS_HUB_URL": ""})
            os.chmod(p, 0o600)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("ip unavailable (needs root)", r.stdout)
        self.assertIn("pair.env unavailable (needs root)", r.stdout)
        self.assertNotIn("Traceback", r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
