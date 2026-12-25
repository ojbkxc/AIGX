import importlib.util
import os
import hashlib
import io
import json
from pathlib import Path
import subprocess
from contextlib import redirect_stdout
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('publisher', Path(__file__).with_name('publish-docker-index.py'))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)

SHA = 'a' * 40
TAG = 'v1.0.254'
AMD, ARM, ROOT = ('sha256:' + c * 64 for c in '123')
LABELS = {'org.opencontainers.image.version': TAG, 'org.opencontainers.image.revision': SHA}


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        for arch, digest in zip(('amd64', 'arm64'), (AMD, ARM)):
            path = self.directory / f'docker-digest-{arch}'
            path.mkdir()
            (path / 'digest').write_text(digest)
        self.images = {'amd64': (AMD, LABELS), 'arm64': (ARM, LABELS)}
        self.refs = {AMD: (AMD, {'amd64': self.images['amd64']}), ARM: (ARM, {'arm64': self.images['arm64']})}
        self.calls = []
        self.latest_release = TAG

    def publish(self, tag, refs):
        self.calls.append((tag, refs))
        self.refs[tag] = (ROOT, self.images)

    def run_main(self):
        with patch.dict(os.environ, RELEASE_TAG=TAG, RELEASE_SHA=SHA, GITHUB_REPOSITORY='ojbkxc/AIGX'), \
             patch.object(p, 'Registry') as registry, patch.object(p, 'publish', self.publish), patch.object(p, 'verify_remote_tag'), \
             patch.object(p.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, self.latest_release, '')):
            registry.return_value.images.side_effect = lambda ref, missing=False: self.refs.get(ref)
            p.main(self.directory)

    def test_new_release_and_latest(self):
        self.run_main()
        self.assertEqual(self.calls, [(TAG, [AMD, ARM]), (SHA[:7], [ROOT]), ('latest', [ROOT])])

    def test_existing_version_never_overwritten_and_old_release_not_promoted(self):
        self.refs[TAG] = (ROOT, self.images)
        self.refs[SHA[:7]] = (ROOT, self.images)
        self.latest_release = 'v1.0.255'
        self.run_main()
        self.assertEqual(self.calls, [])

    def test_unknown_or_newer_latest_not_overwritten(self):
        for label in ('unknown', '1.0.255'):
            with self.subTest(label=label):
                self.refs[TAG] = (ROOT, self.images)
                self.refs[SHA[:7]] = (ROOT, self.images)
                self.refs['latest'] = (AMD, {arch: (digest, {**labels, 'org.opencontainers.image.version': label}) for arch, (digest, labels) in self.images.items()})
                with self.assertRaises(ValueError):
                    self.run_main()
                self.assertEqual(self.calls, [])

    def test_bad_architecture_or_revision_blocks_before_publish(self):
        self.refs[ARM] = (ARM, {'amd64': (ARM, LABELS)})
        with self.assertRaises(ValueError):
            self.run_main()
        self.refs[ARM] = (ARM, {'arm64': (ARM, {**LABELS, 'org.opencontainers.image.revision': 'b' * 40})})
        with self.assertRaises(ValueError):
            self.run_main()
        self.assertEqual(self.calls, [])

    def test_existing_version_wrong_revision_not_overwritten(self):
        self.refs[TAG] = (ROOT, {arch: (digest, {**labels, 'org.opencontainers.image.revision': 'b' * 40}) for arch, (digest, labels) in self.images.items()})
        with self.assertRaises(ValueError):
            self.run_main()
        self.assertEqual(self.calls, [])

    def test_alias_conflict_not_overwritten(self):
        self.refs[TAG] = (ROOT, self.images)
        self.refs[SHA[:7]] = (AMD, self.images)
        with self.assertRaises(ValueError):
            self.run_main()
        self.assertEqual(self.calls, [])

    def test_existing_version_without_artifacts_reuses_index(self):
        self.refs[TAG] = (ROOT, self.images)
        for path in self.directory.glob('*/digest'):
            path.unlink()
        self.run_main()
        self.assertEqual(self.calls, [(SHA[:7], [ROOT]), ('latest', [ROOT])])


    def test_preflight_existing_index_skips_build(self):
        with patch.dict(os.environ, RELEASE_TAG=TAG, RELEASE_SHA=SHA), \
             patch.object(p, 'Registry') as registry, patch.object(p, 'verify_remote_tag'):
            registry.return_value.images.return_value = (ROOT, self.images)
            buf = io.StringIO()
            with redirect_stdout(buf):
                p.needs_build()
            self.assertEqual(buf.getvalue().strip(), 'false')
            registry.return_value.images.return_value = None
            buf = io.StringIO()
            with redirect_stdout(buf):
                p.needs_build()
            self.assertEqual(buf.getvalue().strip(), 'true')

class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.registry = p.Registry.__new__(p.Registry)
        self.registry.token = 'fixture'
        self.origin = 'https://registry-1.docker.io/v2/ojbkxc/aigx/'
        self.responses = {}

    def add(self, kind, payload):
        raw = json.dumps(payload).encode()
        digest = 'sha256:' + hashlib.sha256(raw).hexdigest()
        self.responses[kind + '/' + digest] = raw
        return digest

    def open(self, request, timeout):
        return io.BytesIO(self.responses[request.full_url.removeprefix(self.origin)])

    def index(self, attestation_target=None, invalid_layer=False):
        config = self.add('blobs', {'architecture': 'amd64', 'os': 'linux', 'config': {'Labels': LABELS}})
        image = self.add('manifests', {'config': {'digest': config}})
        attest = self.add('manifests', {'layers': [{'mediaType': 'application/unknown' if invalid_layer else 'application/vnd.in-toto+json'}]})
        index = self.add('manifests', {'manifests': [
            {'digest': image, 'platform': {'os': 'linux', 'architecture': 'amd64'}},
            {'digest': attest, 'platform': {'os': 'unknown', 'architecture': 'unknown'}, 'annotations': {
                'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': attestation_target or image,
            }},
        ]})
        return index, image

    def test_parse_native_index_with_attestation(self):
        index, image = self.index()
        with patch.object(p, 'urlopen', self.open):
            self.assertEqual(self.registry.images(index), (index, {'amd64': (image, LABELS)}))

    def test_bad_attestation_and_digest_fail_closed(self):
        with patch.object(p, 'urlopen', self.open):
            index, _ = self.index(attestation_target=ROOT)
            with self.assertRaises(ValueError):
                self.registry.images(index)
            index, _ = self.index(invalid_layer=True)
            with self.assertRaises(ValueError):
                self.registry.images(index)
            self.responses['manifests/' + index] = b'{}'
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                self.registry.images(index)

    def test_annotated_and_lightweight_tag_resolution(self):
        ref = 'refs/tags/' + TAG
        for result in (f'{SHA}\t{ref}\n', f'{"f" * 40}\t{ref}\n{SHA}\t{ref}^{{}}\n'):
            with patch.object(p.subprocess, 'check_output', return_value=result):
                p.verify_remote_tag(TAG, SHA)
        with patch.object(p.subprocess, 'check_output', return_value=f'{"f" * 40}\t{ref}\n'):
            with self.assertRaises(ValueError):
                p.verify_remote_tag(TAG, SHA)


if __name__ == '__main__':
    unittest.main()
