"""Unit tests for the independent Watchpost-side SSH observer."""
import datetime as dt
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest

M = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/factory-paperbot-observe.py'))
NOW = dt.datetime(2026, 11, 24, 22, 30, tzinfo=dt.timezone.utc)


def entry(message, unit=M['UNIT']):
    return json.dumps({
        "_SYSTEMD_UNIT": unit, "MESSAGE": message,
        "__REALTIME_TIMESTAMP": str(int(NOW.timestamp() * 1e6)),
    })


class ObserveTest(unittest.TestCase):
    def test_normalizes_to_status_without_private_details(self):
        raw = '\n'.join([
            entry("collect_all_rss_sources ok {'count': 0, 'degraded': True, 'url': 'private'}"),
            entry("collect_all_rss_sources ok {'count': 2, 'dryrun': True}"),
            entry("collect_all_rss_sources failed TokenError secret"),
            entry("collect_all_rss_sources ok {'count': 11}", 'other'),
            entry("collect_all_rss_sources ok {'count': 0}"),
        ]).encode()
        value = M['snapshot'](raw, NOW, NOW)
        self.assertEqual([r['MESSAGE'] for r in value['entries']], [
            "collect_all_rss_sources ok {'count': 0, 'degraded': True}",
            "collect_all_rss_sources failed CollectionError",
            "collect_all_rss_sources ok {'count': 0, 'degraded': False}",
        ])
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'observation.json'
            M['write_snapshot'](p, value)
            self.assertEqual(p.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(p.read_text()), value)

    def test_duplicate_health_field_is_not_success(self):
        with self.assertRaises(ValueError):
            M['snapshot'](entry("collect_all_rss_sources ok {'count': 0, 'degraded': True, 'degraded': False}").encode(), NOW, NOW)

    def test_transport_respects_failure_timeout_and_size(self):
        read = M['read_bounded']
        self.assertEqual(read([sys.executable, '-c', 'print(1)'], limit=2), b'1\n')
        for cmd, error in [('print(11)', ValueError), ('exit(2)', OSError),
                           ('import time; time.sleep(2)', TimeoutError)]:
            with self.subTest(cmd=cmd), self.assertRaises(error):
                read([sys.executable, '-c', cmd], limit=2, timeout=.3)


if __name__ == '__main__':
    unittest.main()
