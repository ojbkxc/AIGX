// Synthetic Magpie descriptor transport only. No plugin import or evaluation.
// Match AIGX IPC framing (u32 BE length + a JSON object), not its full handshake.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readSync, writeSync } from 'node:fs';

const cap = 64 * 1024;
const fixtureBytes = Buffer.from('aigx synthetic magpie package descriptor v1');
const fixtureDigest = createHash('sha256').update(fixtureBytes).digest('hex');

function readExact(buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const got = readSync(0, buffer, offset, buffer.length - offset, null);
    assert.ok(got > 0);
    offset += got;
  }
  return buffer;
}

try {
  const size = readExact(Buffer.alloc(4)).readUInt32BE();
  assert.ok(size > 0 && size <= cap);
  const {
    protocol, nonce, packageName, archiveHex, archiveSha256, installId, installRevision, runGeneration,
  } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readExact(Buffer.alloc(size))));
  assert.equal(readSync(0, Buffer.alloc(1), 0, 1, null), 0);
  assert.equal(protocol, 1);
  assert.match(nonce, /^[0-9a-f]{32}$/);
  assert.equal(packageName, '@fixture/two-providers');
  assert.equal(installId, 'fixture-install');
  assert.ok(Number.isSafeInteger(installRevision) && installRevision > 0);
  assert.ok(Number.isSafeInteger(runGeneration) && runGeneration > 0);
  assert.equal(archiveHex, fixtureBytes.toString('hex'));
  assert.equal(archiveSha256, fixtureDigest);
  assert.equal(process.getuid(), 65534);
  const body = Buffer.from(JSON.stringify({
    protocol, nonce, packageName, archiveSha256, installId, installRevision, runGeneration,
    runtimeAuthorized: false,
    initProviders: ['fixture-west', 'fixture-east'],
    packages: [{
      id: installId,
      providers: ['fixture-west', 'fixture-east'],
      aliases: [['west', 'fixture-west'], ['east', 'fixture-east']],
      executionIds: ['fixture-west', 'fixture-east'],
    }],
  }));
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  assert.equal(writeSync(1, frame), frame.length);
} catch {
  // Never echo request bytes or report providers from a refused frame.
  process.exitCode = 1;
}
