#!/usr/bin/env python3
"""Read-only eligibility check for a synthetic fixture, not a capacity claim."""
import argparse
import json
import os
import re
import sys
from fractions import Fraction
from pathlib import Path, PurePosixPath

CGROUP = Path('/sys/fs/cgroup')
CPUS = Path('/sys/devices/system/cpu')


class Unknown(ValueError):
    pass


def cpu_list(text):
    result = set()
    if not text.strip():
        return result
    for item in text.strip().split(','):
        match = re.fullmatch(r'([0-9]{1,7})(?:-([0-9]{1,7}))?', item)
        if match is None:
            raise Unknown('invalid_cpu_list')
        start = int(match[1])
        stop = int(match[2] or match[1])
        if stop < start or stop - start > 16384:
            raise Unknown('invalid_cpu_list')
        result.update(range(start, stop + 1))
        if len(result) > 16384:
            raise Unknown('invalid_cpu_list')
    return result


def quota(text):
    fields = text.split()
    if len(fields) != 2 or re.fullmatch(r'[0-9]{1,20}', fields[1]) is None or int(fields[1]) <= 0:
        raise Unknown('invalid_cpu_quota')
    if fields[0] == 'max':
        return None
    if re.fullmatch(r'[0-9]{1,20}', fields[0]) is None or int(fields[0]) <= 0:
        raise Unknown('invalid_cpu_quota')
    return Fraction(int(fields[0]), int(fields[1]))


def check_mount(mountinfo):
    for line in mountinfo.splitlines():
        before, sep, after = line.partition(' - ')
        fields = before.split()
        if (sep and len(fields) >= 5 and fields[3:5] == ['/', str(CGROUP)]
                and after.split()[:1] == ['cgroup2']):
            return
    raise Unknown('cgroup_v2_root_mount_not_visible')


def parent_path(value):
    path = PurePosixPath(value)
    if not path.is_absolute() or path.root != '/' or '..' in path.parts:
        raise Unknown('invalid_cgroup_parent')
    parent = CGROUP.joinpath(*path.parts[1:])
    if not parent.is_dir():
        raise Unknown('cgroup_parent_unavailable')
    return parent


def parent_quota(parent):
    if not parent.is_relative_to(CGROUP):
        raise Unknown('invalid_cgroup_parent')
    limits = []
    for item in (parent, *parent.parents):
        if item == CGROUP and not (item / 'cpu.max').exists():
            break  # cgroup-v2 root has no cpu.max.
        try:
            limit = quota((item / 'cpu.max').read_text())
        except FileNotFoundError as exc:
            raise Unknown('ancestor_cpu_quota_unavailable') from exc
        if limit is not None:
            limits.append(limit)
        if item == CGROUP:
            break
    return min(limits) if limits else None


def cpu_topology(cpu):
    directory = CPUS / f'cpu{cpu}' / 'topology'
    try:
        package = int((directory / 'physical_package_id').read_text())
        core = int((directory / 'core_id').read_text())
        siblings = cpu_list((directory / 'thread_siblings_list').read_text())
    except (OSError, ValueError) as exc:
        raise Unknown('cpu_topology_unavailable') from exc
    if min(package, core) < 0 or cpu not in siblings:
        raise Unknown('cpu_topology_unavailable')
    return (package, core), siblings


def distinct_cores(eligible, topology):
    by_key, sibling_owner = {}, {}
    for cpu in sorted(eligible):
        key, siblings = topology(cpu)
        if cpu not in siblings:
            raise Unknown('inconsistent_smt_topology')
        if key in by_key:
            if by_key[key][1] != siblings:
                raise Unknown('inconsistent_smt_topology')
        else:
            by_key[key] = (cpu, siblings)
        for sibling in siblings:
            if sibling_owner.setdefault(sibling, key) != key:
                raise Unknown('inconsistent_smt_topology')
    return sorted(by_key.values(), key=lambda item: item[0])


def preflight(parent):
    # The caller must use the verified host runner, not a private cgroup namespace.
    check_mount(Path('/proc/self/mountinfo').read_text())
    path = parent_path(parent)
    allowed = cpu_list((path / 'cpuset.cpus.effective').read_text())
    eligible = allowed & os.sched_getaffinity(0)
    limit = parent_quota(path)
    report = {'status': 'unavailable', 'reason': None, 'gateway_cpus': [], 'client_cpus': [],
              'parent_quota_cpus': 'max' if limit is None else str(limit)}
    if limit is not None and limit < 3:
        return report | {'reason': 'parent_quota_below_3'}
    if len(eligible) < 3:
        return report | {'reason': 'fewer_than_3_eligible_vcpus'}
    cores = distinct_cores(eligible, cpu_topology)
    if len(cores) < 3:
        return report | {'reason': 'fewer_than_3_distinct_os_reported_cores'}
    selected = cores[:3]
    # Ready means a candidate split, not exclusive silicon or a measurement.
    return report | {'status': 'ready', 'gateway_cpus': [cpu for cpu, _ in selected[:2]],
                     'client_cpus': [selected[2][0]],
                     'selected_smt_siblings': [sorted(siblings) for _, siblings in selected]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--parent', required=True, help='actual common cgroup parent, e.g. /system.slice')
    args = parser.parse_args()
    try:
        if sys.platform != 'linux':
            raise Unknown('linux_required')
        result = preflight(args.parent)
    except (OSError, ValueError) as exc:
        result = {'status': 'unknown', 'reason': str(exc) if isinstance(exc, Unknown) else 'kernel_cpu_info_unavailable',
                  'gateway_cpus': [], 'client_cpus': [], 'parent_quota_cpus': None}
    print(json.dumps(result, sort_keys=True, separators=(',', ':')))
    return {'ready': 0, 'unavailable': 2, 'unknown': 3}[result['status']]


if __name__ == '__main__':
    raise SystemExit(main())
