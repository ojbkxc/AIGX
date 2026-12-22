import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { ManagedModel } from '../../types';

type Snapshot =
  | { status: 'loading' | 'unavailable'; models: null }
  | { status: 'ready'; models: readonly ManagedModel[] };

const LOADING: Snapshot = { status: 'loading', models: null };
const UNAVAILABLE: Snapshot = { status: 'unavailable', models: null };

function usableCatalogRow(model: ManagedModel): boolean {
  return Boolean(model && typeof model.enabled === 'boolean'
    && Array.isArray(model.sources)
    && model.sources.every(source => source && typeof source.kind === 'string' && typeof source.channel_id === 'string')
    && (model.aliases === undefined || (Array.isArray(model.aliases) && model.aliases.every(alias => typeof alias === 'string')))
    && (model.alias_entries === undefined || (Array.isArray(model.alias_entries)
      && model.alias_entries.every(entry => entry && typeof entry.alias === 'string' && typeof entry.enabled === 'boolean'))));
}

export function useSupplyRoutingModels(revision: number): Snapshot {
  const [result, setResult] = useState<{ revision: number; snapshot: Snapshot } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const finish = (snapshot: Snapshot): void => {
      if (!controller.signal.aborted) setResult({ revision, snapshot });
    };
    void api.listManageModels(controller.signal).then((response) => {
      const models = response?.data?.models;
      finish(response?.success === true && response.truncated !== true && Array.isArray(models)
        && models.every(usableCatalogRow)
        ? { status: 'ready', models } : UNAVAILABLE);
    }, () => finish(UNAVAILABLE));
    return () => controller.abort();
  }, [revision]);
  return result?.revision === revision ? result.snapshot : LOADING;
}
