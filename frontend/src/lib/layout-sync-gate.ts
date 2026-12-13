export type LayoutRead =
  | { kind: 'layout'; value: Record<string, unknown> }
  | { kind: 'default' }
  | { kind: 'ignore' };

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** An ambiguous response is not permission to overwrite the server or the local view. */
export function classifyLayoutRead(response: unknown): LayoutRead {
  if (!object(response) || response.success === false) return { kind: 'ignore' };
  const envelope = 'layout' in response ? response : object(response.data) ? response.data : response;
  if (envelope.success === false) return { kind: 'ignore' };
  if (object(envelope.layout)) return { kind: 'layout', value: envelope.layout };
  if (envelope.initialized === true && envelope.layout === null) return { kind: 'default' };
  return { kind: 'ignore' };
}

/** Keep saves in user-action order and do not apply any read superseded by another read/save. */
export function createLayoutSyncGate() {
  let writeCount = 0;
  let revision = 0;
  let readSequence = 0;
  let tail = Promise.resolve();

  function write<T>(send: () => Promise<T>): Promise<T> {
    writeCount += 1;
    revision += 1;
    const run = tail.then(send).finally(() => { writeCount -= 1; });
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  function readToken(): { revision: number; sequence: number } | null {
    return writeCount ? null : { revision, sequence: ++readSequence };
  }

  function current(token: { revision: number; sequence: number }): boolean {
    return writeCount === 0 && token.revision === revision && token.sequence === readSequence;
  }

  return { write, readToken, current };
}
