# Synthetic OpenCode v1 initialization
Original fixtures exercise a small test oracle of the pinned Agent2API d11b649
script/host/entries.mjs and loader.mjs behavior. Package names and descriptor
IDs are not auth.provider identities. It does not test real Magpie packages,
the A2A runtime, v2, Pi, signing, registration, hooks or installation.

The `OpenCode synthetic init OCI acceptance` workflow uses the
[official Bun v1.4.5 release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5),
checks the Linux x64 archive digest, and executes the two fixed fixture files
with no network, no credentials, and a read-only filesystem. This job does
not import package dependencies or third-party plugin code, install Bun on the
runner, or publish any artifacts. Node syntax checks are not Bun runtime proof.
