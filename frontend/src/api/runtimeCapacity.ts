import { authHeaders, handleUnauthorized } from './auth-session';

const CAPACITY_PATH = '/api/plugins/capacity';

export type CapacityMode = 'auto' | 'manual';

export type CapacitySettings = {
  mode: CapacityMode;
  maxConversations: number;
  maxInteractive: number;
  maxBackground: number;
  backgroundPerProvider: number;
  maxImages: number;
  maxConnections: number;
  memoryMib: number;
  queueRequests: number;
  queueMemoryMib: number;
  queueWaitSeconds: number;
  providerLimits: Record<string, number>;
};

export type CapacityLimits = {
  conversations: number;
  interactive: number;
  background: number;
  backgroundPerProvider: number;
  images: number;
  connections: number;
  memoryBytes: number;
  queueRequests: number;
  queueBytes: number;
  queueWaitSeconds: number;
  cpuPressure: boolean;
  memoryPressure: boolean;
};

export type CapacityResources = {
  totalBytes: number;
  availableBytes: number;
  processBytes: number;
  containerBytes: number | null;
  cpuPercent: number;
  cores: number;
  connectionCeiling: number;
};

export type CapacityUsage = {
  conversations: number;
  interactive: number;
  background: number;
  images: number;
  connections: number;
  memoryBytes: number;
  queued: number;
  queueBytes: number;
  requests: number;
  imageRequests: number;
};

export type CapacitySnapshot = {
  settings: CapacitySettings;
  revision: string;
  error: string | null;
  effective: CapacityLimits;
  resources: CapacityResources;
  usage: CapacityUsage;
  rejected: number;
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positiveInt(value: unknown): value is number {
  return nonNegativeInt(value) && value >= 1;
}

function isCapacitySettings(value: unknown): value is CapacitySettings {
  const row = objectOf(value);
  if (!row) return false;
  if (row.mode !== 'auto' && row.mode !== 'manual') return false;
  for (const key of [
    'maxConversations', 'maxInteractive', 'maxBackground', 'backgroundPerProvider',
    'maxImages', 'maxConnections', 'memoryMib', 'queueRequests', 'queueMemoryMib', 'queueWaitSeconds',
  ] as const) {
    if (!nonNegativeInt(row[key])) return false;
  }
  const limits = objectOf(row.providerLimits);
  if (!limits || Object.keys(limits).length > 256) return false;
  return Object.entries(limits).every(([id, limit]) => id.length > 0 && id.length <= 128 && positiveInt(limit));
}

function isCapacityLimits(value: unknown): value is CapacityLimits {
  const row = objectOf(value);
  if (!row) return false;
  for (const key of [
    'conversations', 'interactive', 'background', 'backgroundPerProvider', 'images', 'connections',
    'memoryBytes', 'queueRequests', 'queueBytes', 'queueWaitSeconds',
  ] as const) {
    if (!nonNegativeInt(row[key])) return false;
  }
  return typeof row.cpuPressure === 'boolean' && typeof row.memoryPressure === 'boolean';
}

function isCapacityResources(value: unknown): value is CapacityResources {
  const row = objectOf(value);
  if (!row) return false;
  if (!nonNegativeInt(row.totalBytes) || !nonNegativeInt(row.availableBytes)
      || !nonNegativeInt(row.processBytes) || !positiveInt(row.cores)
      || !nonNegativeInt(row.connectionCeiling)) return false;
  if (row.containerBytes !== null && !nonNegativeInt(row.containerBytes)) return false;
  return typeof row.cpuPercent === 'number' && Number.isFinite(row.cpuPercent);
}

function isCapacityUsage(value: unknown): value is CapacityUsage {
  const row = objectOf(value);
  if (!row) return false;
  return [
    'conversations', 'interactive', 'background', 'images', 'connections',
    'memoryBytes', 'queued', 'queueBytes', 'requests', 'imageRequests',
  ].every(key => nonNegativeInt(row[key]));
}

export function isCapacitySnapshot(value: unknown): value is CapacitySnapshot {
  const row = objectOf(value);
  if (!row) return false;
  return isCapacitySettings(row.settings)
    && typeof row.revision === 'string' && row.revision.length === 64
    && (row.error === null || typeof row.error === 'string')
    && isCapacityLimits(row.effective)
    && isCapacityResources(row.resources)
    && isCapacityUsage(row.usage)
    && nonNegativeInt(row.rejected);
}

async function requestSnapshot(init: RequestInit): Promise<CapacitySnapshot> {
  const response = await fetch(CAPACITY_PATH, {
    ...init, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = objectOf(payload)?.error;
    throw Object.assign(
      new Error(typeof message === 'string' && message ? message : 'Runtime capacity request failed'),
      { status: response.status },
    );
  }
  const envelope = objectOf(payload);
  if (envelope?.success !== true || !isCapacitySnapshot(envelope.data)) {
    throw new Error('Invalid runtime capacity response');
  }
  return envelope.data;
}

export async function getRuntimeCapacity(signal: AbortSignal): Promise<CapacitySnapshot> {
  return requestSnapshot({ method: 'GET', headers: authHeaders(), signal });
}

export async function updateRuntimeCapacity(
  input: { settings: CapacitySettings; revision: string },
  signal: AbortSignal,
): Promise<CapacitySnapshot> {
  if (!isCapacitySettings(input.settings) || input.revision.length !== 64) {
    throw new Error('Invalid runtime capacity input');
  }
  return requestSnapshot({
    method: 'PATCH',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
}
