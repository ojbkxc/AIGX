import tempfile
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

import isolated_cpu_preflight as probe


class CpuPreflightTests(unittest.TestCase):
    def test_smt_threads_do_not_count_as_distinct_cores(self):
        info = {0: ((0, 0), {0, 1}), 1: ((0, 0), {0, 1}),
                2: ((0, 1), {2, 3}), 4: ((1, 0), {4, 5})}
        self.assertEqual([0, 2, 4], [cpu for cpu, _ in probe.distinct_cores(info, info.__getitem__)])
        self.assertEqual(2, len(probe.distinct_cores({0, 1, 2}, info.__getitem__)))
        info[1] = ((0, 9), {0, 1})
        with self.assertRaisesRegex(probe.Unknown, 'inconsistent_smt_topology'):
            probe.distinct_cores({0, 1, 2}, info.__getitem__)

    def test_narrowest_visible_quota_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent = root / 'shared' / 'parent'
            parent.mkdir(parents=True)
            (parent / 'cpu.max').write_text('max 100000\n')
            (parent.parent / 'cpu.max').write_text('299999 100000\n')
            with patch.object(probe, 'CGROUP', root):
                self.assertEqual(Fraction(299999, 100000), probe.parent_quota(parent))
                self.assertLess(probe.parent_quota(parent), 3)
                (parent.parent / 'cpu.max').unlink()
                with self.assertRaisesRegex(probe.Unknown, 'ancestor_cpu_quota_unavailable'):
                    probe.parent_quota(parent)

    def test_sparse_lists_and_exact_quota(self):
        self.assertEqual({0, 2, 3, 4, 12}, probe.cpu_list('0,2-4,12\n'))
        self.assertEqual(Fraction(3), probe.quota('300000 100000'))
        self.assertIsNone(probe.quota('max 100000'))
        with self.assertRaisesRegex(probe.Unknown, 'invalid_cpu_list'):
            probe.cpu_list('3-2')
        with self.assertRaisesRegex(probe.Unknown, 'invalid_cpu_quota'):
            probe.quota('max 0')

    def test_selects_two_plus_one_and_fails_closed_on_below_three_quota(self):
        def topology(cpu):
            return ((0, cpu % 4), {cpu % 4, cpu % 4 + 4})
        with patch.object(probe, 'check_mount'), patch.object(probe, 'parent_path', return_value=Path('/fixture')), \
                patch.object(Path, 'read_text', return_value='0-5'), \
                patch.object(probe.os, 'sched_getaffinity', return_value={0, 1, 2, 4, 5}), \
                patch.object(probe, 'cpu_topology', side_effect=topology):
            with patch.object(probe, 'parent_quota', return_value=Fraction(7, 2)):
                result = probe.preflight('/fixture')
            self.assertEqual((result['gateway_cpus'], result['client_cpus']), ([0, 1], [2]))
            self.assertEqual(result['parent_quota_cpus'], '7/2')
            with patch.object(probe, 'parent_quota', return_value=Fraction(299999, 100000)):
                result = probe.preflight('/fixture')
            self.assertEqual((result['status'], result['reason']), ('unavailable', 'parent_quota_below_3'))
            self.assertFalse(result['gateway_cpus'] or result['client_cpus'])

    def test_rejects_partial_cgroup_root_mount(self):
        with self.assertRaisesRegex(probe.Unknown, 'cgroup_v2_root_mount_not_visible'):
            probe.check_mount('36 25 0:32 /delegated /sys/fs/cgroup rw - cgroup2 cgroup rw')
