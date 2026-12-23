/**
 * Prism 动态语言组件类型声明（匹配同目录 css.d.ts 约定）。
 *
 * prismjs 未附带各 `components/prism-*.js` 的 `.d.ts`，此处声明为副作用模块，
 * 让显式静态 `import('prismjs/components/prism-xxx.js')` 通过 `tsc --noEmit`。
 */
declare module 'prismjs/components/prism-*';
declare module 'prismjs/components/prism-*.js';
