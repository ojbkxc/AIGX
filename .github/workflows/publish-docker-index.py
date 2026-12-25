#!/usr/bin/env python3
"""Validate digest-pinned native images before publishing immutable release indexes.

Only Docker Publish may write the public version/latest tags; Docker Hub does
not expose compare-and-swap on tags. Other publishers would break serialization.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

IMAGE = 'docker.io/ojbkxc/aigx'
REGISTRY = 'https://registry-1.docker.io/v2/ojbkxc/aigx/'
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')
ARCHES = ('amd64', 'arm64')
VERSION = re.compile(r'v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)')
ACCEPT = ', '.join(('application/vnd.oci.image.index.v1+json',
                    'application/vnd.docker.distribution.manifest.list.v2+json',
                    'application/vnd.oci.image.manifest.v1+json',
                    'application/vnd.docker.distribution.manifest.v2+json'))


def version(value):
    match = VERSION.fullmatch(value or '')
    return tuple(map(int, match.groups())) if match else None


class Registry:
    def __init__(self):
        url = 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:ojbkxc/aigx:pull'
        with urlopen(url, timeout=30) as response:
            self.token = json.load(response)['token']

    def get(self, path, missing=False):
        req = Request(REGISTRY + path, headers={'Authorization': 'Bearer ' + self.token, 'Accept': ACCEPT})
        try:
            with urlopen(req, timeout=30) as response:
                raw = response.read()
        except HTTPError as error:
            if missing and error.code == 404:
                errors = json.load(error).get('errors', [])
                if any(item.get('code') == 'MANIFEST_UNKNOWN' for item in errors):
                    return None
            raise
        digest = 'sha256:' + hashlib.sha256(raw).hexdigest()
        ref = path.rsplit('/', 1)[-1]
        if DIGEST.fullmatch(ref) and ref != digest:
            raise ValueError('registry content digest mismatch')
        return digest, json.loads(raw)

    def images(self, ref, missing=False):
        result = self.get('manifests/' + ref, missing)
        if result is None:
            return None
        root, payload = result
        result_images = {}
        attestations = []
        entries = payload.get('manifests')
        if entries is None:
            entries = [{'digest': root}]
        for entry in entries:
            digest = entry['digest']
            if not DIGEST.fullmatch(digest):
                raise ValueError('invalid descriptor digest')
            platform = entry.get('platform')
            # BuildKit provenance/SBOM manifests are not runnable images.
            if (platform == {'architecture': 'unknown', 'os': 'unknown'} and
                    entry.get('annotations', {}).get('vnd.docker.reference.type') == 'attestation-manifest'):
                attestations.append((digest, entry['annotations'].get('vnd.docker.reference.digest')))
                continue
            _, manifest = self.get('manifests/' + digest)
            config_digest = manifest['config']['digest']
            if not DIGEST.fullmatch(config_digest):
                raise ValueError('invalid image config digest')
            _, config = self.get('blobs/' + config_digest)
            arch = config['architecture']
            if (config['os'] != 'linux' or arch not in ('amd64', 'arm64') or arch in result_images or
                    (platform is not None and (platform.get('os'), platform.get('architecture')) != ('linux', arch))):
                raise ValueError('unexpected or duplicate image architecture')
            result_images[arch] = (digest, config.get('config', {}).get('Labels') or {})
        image_digests = {item[0] for item in result_images.values()}
        for digest, target in attestations:
            if target not in image_digests:
                raise ValueError('attestation references an unknown image')
            _, manifest = self.get('manifests/' + digest)
            layers = manifest.get('layers', [])
            if not layers or any(layer.get('mediaType') != 'application/vnd.in-toto+json' for layer in layers):
                raise ValueError('unexpected attestation layer type')
        return root, result_images


def verify(images, tag, sha, arches):
    if set(images) != set(arches):
        raise ValueError('missing/unexpected image platform')
    for _, labels in images.values():
        if labels.get('org.opencontainers.image.version') not in (tag, tag.removeprefix('v')) or labels.get('org.opencontainers.image.revision') != sha:
            raise ValueError('release version/revision label mismatch')


def publish(tag, refs):
    subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--tag', f'{IMAGE}:{tag}',
                    *(f'{IMAGE}@{ref}' for ref in refs)], check=True)


def identity():
    tag, sha = os.environ['RELEASE_TAG'], os.environ['RELEASE_SHA']
    if not re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?', tag) or not re.fullmatch(r'[0-9a-f]{40}', sha):
        raise ValueError('invalid release identity')
    return tag, sha


def verify_remote_tag(tag, sha):
    ref = 'refs/tags/' + tag
    result = subprocess.check_output(['git', 'ls-remote', '--exit-code', 'origin', ref, ref + '^{}'], text=True)
    values = dict(line.split('\t')[::-1] for line in result.splitlines())
    if values.get(ref + '^{}', values.get(ref)) != sha:
        raise ValueError('release tag no longer points to the resolved source')


def confirmed_latest(tag):
    result = subprocess.run(['gh', 'api', f'repos/{os.environ["GITHUB_REPOSITORY"]}/releases/latest', '--jq', '.tag_name'], capture_output=True, text=True)
    return result.returncode == 0 and result.stdout.strip() == tag


def needs_build():
    tag, sha = identity()
    verify_remote_tag(tag, sha)
    existing = Registry().images(tag, missing=True)
    if existing is not None:
        verify(existing[1], tag, sha, ARCHES)
    print('true' if existing is None else 'false')


def main(directory):
    tag, sha = identity()
    registry = Registry()
    arches = ARCHES
    existing = registry.images(tag, missing=True)
    refs = []
    expected = {}
    if existing is None:
        for arch in arches:
            digest = (directory / f'docker-digest-{arch}' / 'digest').read_text().strip()
            if not DIGEST.fullmatch(digest):
                raise ValueError('invalid artifact digest')
            _, images = registry.images(digest)
            verify(images, tag, sha, [arch])
            expected.update(images)
            refs.append(digest)
        verify_remote_tag(tag, sha)
        # Re-read immediately before writing. Fail closed if another writer
        # changed the tag during digest validation (no registry CAS exists).
        if registry.images(tag, missing=True) is not None:
            raise ValueError('version tag appeared during validation; retry safely')
        publish(tag, refs)
        root, actual = registry.images(tag)
        if actual != expected:
            raise ValueError('published index does not contain exact validated image digests')
    else:
        # Repair a pre-existing correct index without rebuilding or overwriting.
        root, actual = existing
    verify(actual, tag, sha, arches)
    print(f'{tag}: {root} (linux/amd64, linux/arm64)')

    verify_remote_tag(tag, sha)
    alias = sha[:7]  # docker/metadata-action short SHA tag default
    alias_image = registry.images(alias, missing=True)
    if alias_image is None:
        publish(alias, [root])
        if registry.images(alias)[0] != root:
            raise ValueError('short SHA alias did not resolve to the version index')
    elif alias_image[0] != root:
        raise ValueError('short SHA alias already has a different digest; refusing overwrite')

    target = version(tag)
    if target is None:
        return  # never promote a prerelease
    if not confirmed_latest(tag):
        print('Not the confirmed latest formal release; leaving latest unchanged.')
        return
    current = registry.images('latest', missing=True)
    if current is not None:
        current_root, images = current
        if set(images) != set(arches):
            raise ValueError('cannot prove existing latest is a two-platform release')
        versions = {version(labels.get('org.opencontainers.image.version')) for _, labels in images.values()}
        if len(versions) != 1 or None in versions or next(iter(versions)) > target:
            raise ValueError('cannot prove latest promotion is non-regressive')
        if next(iter(versions)) == target:
            if current_root != root:
                raise ValueError('latest already names this version but has a different digest')
            return
    if not confirmed_latest(tag):
        print('Latest formal release changed during validation; leaving latest unchanged.')
        return
    verify_remote_tag(tag, sha)
    if registry.images(tag)[0] != root or registry.images('latest', missing=True) != current:
        raise ValueError('version/latest index changed during validation; refusing promotion')
    publish('latest', [root])
    if registry.images('latest')[0] != root:
        raise ValueError('latest did not resolve to the published version index')


if __name__ == '__main__':
    if sys.argv[1] == '--needs-build':
        needs_build()
    else:
        main(Path(sys.argv[1]))
