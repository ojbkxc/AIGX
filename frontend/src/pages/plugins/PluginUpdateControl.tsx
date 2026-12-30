import { createContext, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { Button } from '../../components/ui';
import type { PluginRow } from './mappers';

export type UpdateControls = {
  installed: ReadonlyMap<string, PluginRow>;
  enabledSources: ReadonlySet<string>;
  busy: boolean;
  checkingId: string | null;
  check: (row: PluginRow) => void;
  update: (row: PluginRow) => void;
};

export const PluginUpdates = createContext<UpdateControls | null>(null);

type UpdateTarget = { row: PluginRow } | { collectorId: string; revision: number };

export function PluginUpdateControl(target: UpdateTarget): JSX.Element | null {
  const { t } = useTranslation();
  const actions = useContext(PluginUpdates);
  if (!actions) return null;
  const row = actions.installed.get('row' in target ? target.row.entryId : target.collectorId);
  if (!row || !row.sourceName || !actions.enabledSources.has(row.sourceName)) return null;
  if ('row' in target ? row.key !== target.row.key
    : row.family !== 'local_collector' || row.installRevision !== target.revision) return null;
  if (row.updatable && row.updateCandidate) {
    return (
      <Button size="xs" variant="primary" disabled={actions.busy} onClick={() => actions.update(row)}>
        {t('更新到 v{{version}}', { version: row.updateCandidate.candidate_version })}
      </Button>
    );
  }
  return (
    <Button size="xs" variant="outline" loading={actions.checkingId === row.entryId}
      disabled={actions.busy} title={t('刷新目录') + ' · ' + row.sourceName}
      aria-label={t('检查更新') + ' · ' + row.name}
      onClick={() => actions.check(row)}>
      <RefreshCw size={12} aria-hidden="true" />
      {t('检查更新')}
    </Button>
  );
}
