/**
 * CSS 模块类型声明（项目未启用 vite/client 类型，补一个最小声明）。
 *
 * 仅用于让 `import './x.css'` 与动态 `import('katex/dist/katex.min.css')`
 * 通过类型检查；Vite 在构建期负责真实处理。声明为副作用模块（无导出）。
 */
declare module '*.css';
