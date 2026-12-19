#!/usr/bin/env python3
"""Offline rule checks, optionally exercising kernel nft counters in an empty netns."""
import json
import os
import socket
import sys
import unittest
from unittest.mock import patch

import qa_official_task_network as net

PINS = {net.HOSTS[0]: ["1.1.1.1"], net.HOSTS[1]: ["8.8.8.8"]}


class AddressPolicy(unittest.TestCase):
    def test_only_literal_public_ipv4_and_exact_source_names(self):
        for forbidden in ("127.0.0.1", "169.254.169.254", "10.0.2.2", "224.0.0.1",
                          "192.0.2.10", "::1", "2001:db8::1", "1.1.1.1; accept"):
            with self.subTest(forbidden=forbidden), self.assertRaises(ValueError):
                net.vetted_pins({net.HOSTS[0]: [forbidden], net.HOSTS[1]: ["8.8.8.8"]})
        with self.assertRaises(ValueError):
            net.vetted_pins({**PINS, "replacement.example.test": ["1.1.1.1"]})
        with self.assertRaises(ValueError):
            net.vetted_pins({**PINS, net.HOSTS[0]: []})
        with self.assertRaises(ValueError):
            net.vetted_pins({**PINS, net.HOSTS[0]: ["1.1.1.1"] * 17})

    def test_lookup_never_discovers_new_hosts(self):
        def answer(name, *args):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (PINS[name][0], 443))]
        with patch("socket.getaddrinfo", side_effect=answer) as lookup:
            self.assertEqual(net.official_pins(), PINS)
            self.assertEqual([call.args[0] for call in lookup.call_args_list], list(net.HOSTS))

    def test_nft_rules_have_no_dns_or_other_egress_accept(self):
        rules = net.network_rules(PINS)
        self.assertEqual(rules.count("policy drop;"), 2)
        self.assertIn('oifname "lo" accept', rules)
        self.assertIn('oifname "tap0" ip daddr { 1.1.1.1, 8.8.8.8 } tcp dport 443 counter name allowed_https accept', rules)
        self.assertIn("counter name denied_egress drop", rules)
        self.assertNotIn("udp", rules)


def kernel_only():
    # Synthetic addresses here are rule selectors only. The sole interface
    # leaving lo is a Linux dummy in a fresh isolated netns, never a real link.
    net.check(os.geteuid() == 0 and {name for _, name in socket.if_nameindex()} == {"lo"},
              "kernel fixture requires root in a new no-uplink network namespace")
    ip, nft = "/usr/sbin/ip", "/usr/sbin/nft"
    net.cmd(ip, "link", "set", "lo", "up")
    net.cmd(ip, "link", "add", "tap0", "type", "dummy")
    net.cmd(ip, "addr", "add", "192.0.2.254/32", "dev", "tap0")
    net.cmd(ip, "link", "set", "tap0", "up")
    for address in ("1.1.1.1", "203.0.113.1"):
        net.cmd(ip, "route", "add", f"{address}/32", "dev", "tap0")
    net.cmd(nft, "-f", "-", input=net.network_rules(PINS))

    def count(name):
        result = net.cmd(nft, "-j", "list", "counter", "inet", "custody_qa", name)
        return next(row["counter"]["packets"] for row in json.loads(result.stdout)["nftables"]
                    if "counter" in row and row["counter"]["name"] == name)

    for kind, address, port, bucket in (
        (socket.SOCK_STREAM, "1.1.1.1", 443, "allowed_https"),
        (socket.SOCK_STREAM, "1.1.1.1", 444, "denied_egress"),
        (socket.SOCK_STREAM, "203.0.113.1", 443, "denied_egress"),
        (socket.SOCK_DGRAM, "1.1.1.1", 53, "denied_egress"),
    ):
        begin = count(bucket)
        with socket.socket(socket.AF_INET, kind) as sock:
            sock.setblocking(False)
            sock.connect_ex((address, port))
            if kind == socket.SOCK_DGRAM:
                try:
                    sock.send(b"isolated synthetic fixture")
                except PermissionError:
                    pass
            net.check(count(bucket) > begin, f"expected kernel counter did not advance: {bucket}")
    print("official-task-network-kernel-rule-verified dummy_link=true external_packets=0")


if __name__ == "__main__":
    if sys.argv[1:] == ["--kernel"]:
        kernel_only()
    else:
        unittest.main()
