import EmptyState, { type EmptyStateProps } from './EmptyState';

export { type EmptyStateProps as GuideEmptyStateProps } from './EmptyState';

/**
 * GuideEmptyState —— 兼容壳。
 * 已合并进 EmptyState 的 `variant="guide"`；本路径保留供既有调用方平滑迁移，
 * 内部就是 <EmptyState variant="guide" />。新代码请直接用
 * <EmptyState variant="guide" />，不再新增对本文件的引用。
 */
export default function GuideEmptyState(props: EmptyStateProps) {
  return <EmptyState {...props} variant="guide" />;
}
