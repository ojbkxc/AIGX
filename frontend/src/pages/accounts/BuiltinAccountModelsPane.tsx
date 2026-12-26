import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import Button from '../../components/ui/Button';
import {
  canRefreshPrivateModels, refreshPrivateModels, canSavePrivateModels, inspectPrivateModels, privateModelsEditable, readPrivateModels, savePrivateModels,
  type PrivateCatalog,
} from './builtinAccountModels';
import { CATALOG_STATE_TEXT, SYNC_STATE_TEXT } from '../../api/pluginAccountCatalog';
import type { Account } from './types';

type Props = { account: Account; disabled?: boolean; onSaving?: (busy: boolean) => void };

export default function BuiltinAccountModelsPane(props: Props) {
  const { account } = props;
  return <ModelsPane key={JSON.stringify([account.id, account.tenant_id, account.provider,
    account.generation, account.revision, account.pre_enroll_account_id, account.source_lock])} {...props} />;
}

/** Only the exact private account catalog is editable. Checkboxes never publish customer models. */
function ModelsPane({ account, disabled, onSaving }: Props) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<PrivateCatalog | null>(null);
  const [candidateIds, setCandidateIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'staged' | 'unstaged'>('all');
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [refreshConfirmed, setRefreshConfirmed] = useState(false);
  const requestRef = useRef<AbortController>();
  const savingRef = useRef(false);
  const onSavingRef = useRef(onSaving);
  onSavingRef.current = onSaving;

  const accept = (receipt: PrivateCatalog) => {
    setCatalog(receipt);
    setSelected(new Set(receipt.ids));
    setConfirm(false);
    setRefreshConfirmed(false);
  };
  const reload = async (signal: AbortSignal) => {
    // A fresh read may reveal loss of access or a replaced account. Do not
    // leave the old receipt or its mutation controls usable after a failure.
    setCatalog(null);
    setCandidateIds([]);
    setSelected(new Set());
    setConfirm(false);
    setRefreshConfirmed(false);
    const receipt = await readPrivateModels(signal, account);
    if (!signal.aborted) {
      setCandidateIds([]);
      accept(receipt);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    void reload(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError(t('读取失败，请稍后重试。'));
    }).finally(() => {
      if (requestRef.current === controller) {
        requestRef.current = undefined;
        setBusy(false);
      }
    });
    return () => {
      requestRef.current?.abort();
      requestRef.current = undefined;
      if (savingRef.current) {
        savingRef.current = false;
        onSavingRef.current?.(false);
      }
    };
  // The wrapper keys the child by the exact account/revision.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = (action: (signal: AbortSignal) => Promise<void>, saving = false) => {
    if (requestRef.current || disabled) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setRefreshConfirmed(false);
    setError('');
    setNotice('');
    if (saving) {
      savingRef.current = true;
      onSavingRef.current?.(true);
    }
    void action(controller.signal).catch(() => {
      if (!controller.signal.aborted) {
        if (saving) {
          setCatalog(null);
          setCandidateIds([]);
          setSelected(new Set());
          setError(t('无法确认操作结果，请先核对列表再试。'));
        } else setError(t('未取得可信的检查结果；草稿未修改。'));
      }
    }).finally(() => {
      if (requestRef.current === controller) {
        requestRef.current = undefined;
        setBusy(false);
        if (saving) {
          savingRef.current = false;
          onSavingRef.current?.(false);
        }
      }
    });
  };
  const allIds = [...new Set([...(catalog?.ids ?? []), ...candidateIds])];
  const wanted = allIds.filter(id => selected.has(id));
  const dirty = !!catalog && (wanted.length !== catalog.ids.length || wanted.some((id, i) => id !== catalog.ids[i]));
  const savedIds = new Set(catalog?.ids);
  const added = wanted.filter(id => !savedIds.has(id));
  const removed = catalog?.ids.filter(id => !selected.has(id)) ?? [];
  const editable = !!catalog && privateModelsEditable(catalog) && account.status !== 'revoked' &&
    account.login_session?.phase !== 'pending';
  const visible = allIds.filter(id => id.toLowerCase().includes(query.trim().toLowerCase()) &&
    (filter === 'all' || selected.has(id) === (filter === 'staged')));
  const blocked = disabled || busy;
  const change = (ids: string[], next: boolean) => {
    setConfirm(false);
    setRefreshConfirmed(false);
    setSelected(previous => {
      const copy = new Set(previous);
      for (const id of ids) { if (next) copy.add(id); else copy.delete(id); }
      return copy;
    });
  };
  const inspect = () => {
    if (!catalog || dirty) return;
    setCandidateIds([]);
    run(async signal => {
      const ids = await inspectPrivateModels(signal, account, catalog);
      if (!signal.aborted) {
        setCandidateIds(ids);
        setNotice(t('已检查账号模型，草稿未修改。'));
      }
    });
  };
  const refresh = () => {
    if (!catalog || dirty || !refreshConfirmed || !canRefreshPrivateModels(account, catalog)) return;
    run(async signal => {
      const receipt = await refreshPrivateModels(signal, account, catalog);
      if (!signal.aborted) {
        accept(receipt);
        setCandidateIds([]);
        setNotice(receipt.sync?.state === 'fresh' ? t('同步最新') : t('未取得最新模型，请查看同步状态。'));
      }
    }, true);
  };
  const save = () => {
    if (!catalog || !dirty || !editable || !confirm || !canSavePrivateModels(catalog, wanted)) return;
    run(async signal => {
      const receipt = await savePrivateModels(signal, account, catalog, wanted);
      if (!signal.aborted) {
        accept(receipt);
        setCandidateIds([]);
        setNotice(t('模型草稿已保存，仍未发布。'));
      }
    }, true);
  };
  return <section aria-label={t('账号私有模型目录')} className="pa-field">
    <p>{t('此处只管理本账号的私有模型草稿；暂存不代表审核、发布、上架或开放客户调用。')}</p>
    <Link to={'/model-manage?'+new URLSearchParams({tab:'review',account:account.pre_enroll_account_id ?? '',fromProvider:account.id})}>
      {t('查看审核模型')}
    </Link>
    <div className="pa-login-actions">
      <Button variant="outline" size="sm" disabled={blocked || dirty} onClick={() => run(reload)}>{t('重新读取')}</Button>
      <Button variant="outline" size="sm" disabled={blocked || dirty || !catalog || account.status !== 'active' ||
        !account.credential.present || account.login_session?.phase === 'pending'} onClick={inspect}>{t('检查账号模型')}</Button>
      {dirty && <Button variant="ghost" size="sm" disabled={blocked} onClick={() => catalog && accept(catalog)}>{t('放弃修改')}</Button>}
    </div>
    <small className="pa-muted">{t('检查账号模型只读取插件提供的模型列表，不证明已刷新上游目录。')}</small>
    {busy && <p role="status">{t('读取中…')}</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {catalog && <>
      {!editable && <p role="status">{t('已审核、已发布或当前不可修改的目录请前往模型审核。')}</p>}
      <p>{t('目录修订')}：{catalog.revision} · {t(CATALOG_STATE_TEXT[catalog.state])} · {t(catalog.published ? '已发布' : '未发布')}</p>
      {catalog.sync && <p>{t('同步状态')}：{t(SYNC_STATE_TEXT[catalog.sync.state])}</p>}
      {canRefreshPrivateModels(account, catalog) && <fieldset disabled={blocked || dirty}>
        <legend>{t('更新此账号的私有草稿')}</legend>
        <label><input type="checkbox" checked={refreshConfirmed}
          onChange={event => setRefreshConfirmed(event.target.checked)} /> {t('确认从此账号的插件刷新并替换当前草稿，不审核或发布模型。')}</label>
        <Button variant="outline" size="sm" disabled={blocked || dirty || !refreshConfirmed} onClick={refresh}>{t('从远端刷新草稿')}</Button>
      </fieldset>}
      <label>{t('搜索模型')}<input className="pa-input" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>{t('暂存筛选')}<select className="pa-input" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
        <option value="all">{t('全部')}</option>
        <option value="staged">{t('已选暂存')}</option>
        <option value="unstaged">{t('未选暂存')}</option>
      </select></label>
      <p>{t('已选暂存 {{selected}} / {{total}} 个模型', { selected: wanted.length, total: allIds.length })}</p>
      <div className="pa-login-actions">
        <Button size="sm" variant="outline" disabled={blocked || !editable || !visible.length} onClick={() => change(visible,true)}>{t('全选当前结果')}</Button>
        <Button size="sm" variant="outline" disabled={blocked || !editable || !visible.length} onClick={() => change(visible,false)}>{t('取消选择当前结果')}</Button>
      </div>
      <div style={{maxHeight:'min(300px,40vh)',overflow:'auto'}}>
        {visible.map(id => <div key={id} style={{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center',overflowWrap:'anywhere'}}>
          <label>
            <input type="checkbox" aria-label={id} checked={selected.has(id)} disabled={blocked || !editable} onChange={event => change([id],event.target.checked)} />
            {id}
          </label>
          {catalog.review && savedIds.has(id) && <small>
            {catalog.review.approved.includes(id) ? t('已审核') : t('未审核')} · {catalog.review.aliases.has(id) ? <>
              {t('已发布')}：{catalog.review.aliases.get(id)?.map((alias, index) => <span key={alias}>{index ? ', ' : ''}
                {blocked || dirty ? alias : <Link to={'/model-manage?'+new URLSearchParams({tab:'review',
                  account:account.pre_enroll_account_id ?? '',model:alias,fromProvider:account.id})}>{alias}</Link>}
              </span>)}
            </> : t('未发布')}
          </small>}
        </div>)}
        {!visible.length && <p>{t('没有匹配的模型')}</p>}
      </div>
      {editable && dirty && <>
        <dl>
          {added.length > 0 && <><dt>{t('添加模型')}</dt><dd style={{overflowWrap:'anywhere'}}>{added.join(', ')}</dd></>}
          {removed.length > 0 && <><dt>{t('移除模型')}</dt><dd style={{overflowWrap:'anywhere'}}>{removed.join(', ')}</dd></>}
        </dl>
        {!canSavePrivateModels(catalog,wanted) && <p role="alert">{t('草稿超出接口容量，请减少所选模型。')}</p>}
        <label><input type="checkbox" checked={confirm} disabled={blocked}
          onChange={event => setConfirm(event.target.checked)} /> {t('确认仅保存当前账号的模型草稿，不发布模型。')}</label>
        <Button disabled={blocked || !confirm || !canSavePrivateModels(catalog,wanted)} onClick={save}>{t('保存模型草稿')}</Button>
      </>}
    </>}
  </section>;
}
