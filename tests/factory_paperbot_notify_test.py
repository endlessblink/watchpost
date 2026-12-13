"""Use synthetic receipts; never trigger a live desktop notification."""
import datetime as dt
from pathlib import Path
import runpy
import unittest

PENDING = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/factory-paperbot-notify.py'))['pending']
NOW = dt.datetime(2026, 11, 24, 22, 30, tzinfo=dt.timezone.utc)
ID = '7663b6c9-8ba8-4006-bf92-0c1c9b0f230a'


def receipt(state='degraded', interval=16):
    return {'schema': 'paperbot-collection-health-1', 'state': state, 'capture_at': NOW.isoformat(),
            'incident': {'id': ID, 'state': 'open', 'opened_at': (NOW-dt.timedelta(minutes=interval)).isoformat()}}


class DesktopWarningTest(unittest.TestCase):
    def test_waits_for_persistence_then_deduplicates(self):
        self.assertIsNone(PENDING(receipt(interval=0), None, NOW))
        self.assertEqual(PENDING(receipt(), None, NOW), ID)
        self.assertIsNone(PENDING(receipt(state='overdue'), ID, NOW))

    def test_unavailable_stale_and_recovered_never_warn(self):
        self.assertIsNone(PENDING(receipt(state='unavailable'), None, NOW))
        self.assertIsNone(PENDING(receipt(state='healthy'), None, NOW))
        self.assertIsNone(PENDING(receipt(), None, NOW+dt.timedelta(minutes=31)))

    def test_initial_manual_dedup_does_not_require_waiting(self):
        self.assertEqual(PENDING(receipt(interval=0), None, NOW, mark_current=True), ID)


if __name__ == '__main__':
    unittest.main()
