import type { ManagedModel } from '../types';

type SearchableModel = Pick<ManagedModel, 'id' | 'owned_by' | 'provider_label' | 'aliases' | 'sources'>;

/** 同一视图的模型行只拼接一次搜索文本。新视图替换行对象，旧缓存随之可回收。 */
export function createModelSearchMatcher(): (model: SearchableModel, query: string) => boolean {
  const texts = new WeakMap<SearchableModel, string>();
  return (model, query) => {
    if (!query) return true;
    let text = texts.get(model);
    if (text === undefined) {
      text = [
        model.id,
        model.owned_by,
        model.provider_label,
        ...model.aliases,
        ...model.sources.map((source) => source.name),
      ].join(' ').toLowerCase();
      texts.set(model, text);
    }
    return text.includes(query);
  };
}
