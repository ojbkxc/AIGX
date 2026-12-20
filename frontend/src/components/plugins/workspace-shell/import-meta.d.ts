/**
 * 项目未启用 vite/client 类型（见 src/components/chat/markdown/css.d.ts 的同类说明），
 * 这里补一个最小声明，供 workspace-shell/panel-registry.ts 使用 `import.meta.glob`。
 * 仅声明用到的惰性 glob 形态；运行期由 Vite / vitest 转译。
 */
interface ImportMeta {
  glob<T = unknown>(
    pattern: string | string[],
    options?: { eager?: boolean; query?: string; import?: string },
  ): Record<string, () => Promise<T>>;
}
