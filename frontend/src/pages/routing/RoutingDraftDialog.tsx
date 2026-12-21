import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { readNetwork, request } from '../../api/pluginRouteNetwork';
import { createRouteMembers, routeGroupFieldsError, RoutingGroupForm, routeModelKey, type RoutingGroupFields } from '../../components/routing/routing-group-form';
import { RoutingModelPicker, type RouteModelChoice } from '../../components/routing/routing-model-picker';
import { Button, Modal } from '../../components/ui';
import { readRoutingAliasParam, routingAliasKey, uniqueRoutingAlias } from '../../lib/routingAlias';
import type { ManageView } from '../../types';
import { ROUTING_CAPS, type RoutingGroup } from '../../types/routing-profile';

type Catalog = { aliases: string[]; members: RouteModelChoice[] };
const emptyFields: RoutingGroupFields = { id: '', name: '', model: '', description: '' };
const validAlias = (alias: unknown): alias is string =>
  typeof alias === 'string' && readRoutingAliasParam(new URLSearchParams({ model: alias })).alias === alias;

export function makeRoutingDraftCatalog(view: ManageView | null, pluginAliases: string[]): Catalog {
  const aliases = new Map<string, string>();
  // Published direct IDs and enabled public mappings, never all raw upstream model IDs.
  for (const alias of [
    ...(Array.isArray(view?.published_request_ids) ? view.published_request_ids : []),
    ...(Array.isArray(view?.mappings) ? view.mappings.flatMap(row =>
      row?.enabled !== false && !row?.dangling && validAlias(row?.alias) ? [row.alias] : []) : []),
    ...pluginAliases,
  ]) {
    if (validAlias(alias) && !aliases.has(routingAliasKey(alias))) aliases.set(routingAliasKey(alias), alias);
  }
  const members = new Map<string, RouteModelChoice>();
  for (const row of Array.isArray(view?.models) ? view.models : []) {
    if (!row || row.enabled === false || !row.provider || !row.id) continue;
    const choice = { provider: row.provider, providerLabel: row.provider_label || row.provider, model: row.id };
    members.set(routeModelKey(choice), choice);
  }
  return { aliases: [...aliases.values()].sort((a, b) => a.localeCompare(b)), members: [...members.values()] };
}

export default function RoutingDraftDialog({
  existingAliases, existingGroups, onModel, onGroup, onClose,
}: {
  existingAliases: string[];
  existingGroups: string[];
  onModel: (alias: string) => boolean;
  onGroup: (group: RoutingGroup) => boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [kind, setKind] = useState<'model' | 'group'>('model');
  const [filter, setFilter] = useState('');
  const [selectedAlias, setSelectedAlias] = useState('');
  const [fields, setFields] = useState(emptyFields);
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [partial, setPartial] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    setCatalog(null);
    setPartial(false);
    void Promise.allSettled([
      api.listManageModels().then(result => {
        if (!result?.success || !Array.isArray(result.data?.models)) throw new Error();
        return result.data;
      }),
      request(abort.signal, '/api/plugins/route-network').then(readNetwork),
    ]).then(([models, plugins]) => {
      if (abort.signal.aborted) return;
      setPartial(models.status === 'rejected' || plugins.status === 'rejected');
      setCatalog(makeRoutingDraftCatalog(models.status === 'fulfilled' ? models.value : null,
        plugins.status === 'fulfilled'
          ? plugins.value.models.filter(model => model.candidates.some(candidate => candidate.eligible)).map(model => model.public_model)
          : []));
    });
    return () => abort.abort();
  }, [retry]);

  const exists = (alias: string) => existingAliases.some(item => routingAliasKey(item) === routingAliasKey(alias));
  const choices = catalog?.aliases.filter(alias => routingAliasKey(alias).includes(routingAliasKey(filter.trim()))) ?? [];
  const submit = () => {
    if (kind === 'model') {
      if (!catalog || !catalog.aliases.includes(selectedAlias) || exists(selectedAlias)) return;
      if (onModel(selectedAlias)) onClose();
      return;
    }
    const issue = routeGroupFieldsError(fields, existingGroups);
    if (issue) { setError(issue); return; }
    const rawAlias = fields.model.trim();
    const canonical = rawAlias ? uniqueRoutingAlias(catalog?.aliases ?? [], rawAlias, name => name) : '';
    if (canonical === undefined) { setError('请选择已存在的公开别名，或留空不限模型。'); return; }
    const members = (catalog?.members ?? []).filter(member => selectedMembers.includes(routeModelKey(member)));
    if (onGroup({
      id: fields.id.trim(), name: fields.name.trim(), model: canonical,
      strategy: null, sticky: null, priority: null, members: createRouteMembers(members),
    })) onClose();
  };

  return <Modal open title={t('新增路由配置')} onClose={onClose} size="xl" closeOnOverlayClick={false}>
    <form onSubmit={event => { event.preventDefault(); submit(); }}>
      <fieldset className="rt-segment">
        <legend>{t('路由类型')}</legend>
        <label><input type="radio" name={id} checked={kind === 'model'} onChange={() => { setKind('model'); setError(''); }} /> {t('模型独立路由')}</label>
        <label><input type="radio" name={id} checked={kind === 'group'} onChange={() => { setKind('group'); setError(''); }} /> {t('路由组')}</label>
      </fieldset>
      <p>{t('这里只创建草稿，需在路由页保存后才会生效。')}</p>
      {!catalog && <p role="status">{t('正在读取公开别名与路由成员…')}</p>}
      {partial && <p role="status">
        {t('部分目录无法读取，只显示已确认的候选。')}{' '}
        <Button type="button" variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>{t('重试')}</Button>
      </p>}
      {kind === 'model' ? <div className="rt-subfield">
        <label htmlFor={`${id}-search`}>{t('搜索公开别名')}</label>
        <input id={`${id}-search`} className="form-input" type="search" value={filter}
          onChange={event => { setFilter(event.currentTarget.value); setSelectedAlias(''); }} />
        {catalog && choices.length === 0 && <p>{t('未找到可选公开别名。')} <Link to="/model-manage">{t('模型管理')}</Link></p>}
        {choices.length > 0 && <label>{t('公开别名')}
          <select className="form-input" value={selectedAlias} onChange={event => setSelectedAlias(event.currentTarget.value)}>
            <option value="">{t('请选择模型')}</option>
            {choices.map(alias => <option key={alias} value={alias} disabled={exists(alias)}>{alias}{exists(alias) ? ` · ${t('已配置')}` : ''}</option>)}
          </select>
        </label>}
      </div> : <>
        <RoutingGroupForm value={fields} onChange={setFields} showDescription={false} />
        {catalog && <RoutingModelPicker choices={catalog.members} selected={selectedMembers} onChange={setSelectedMembers}
          limit={ROUTING_CAPS.MAX_MEMBERS} />}
        {selectedMembers.length === 0 && <p>{t('当前没有组成员；先建草稿，添加成员后再保存。')}</p>}
      </>}
      {error && <p role="alert">{t(error)}</p>}
      <div className="rt-pagebar-actions">
        <Button type="button" size="sm" variant="outline" onClick={onClose}>{t('取消')}</Button>
        <Button type="submit" size="sm" disabled={kind === 'model' ? !selectedAlias : !fields.id.trim()}>{t('创建路由草稿')}</Button>
      </div>
    </form>
  </Modal>;
}
