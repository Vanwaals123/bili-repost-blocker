/**
 * 构建脚本：把 shared/detector.mjs 内联进 web/app.js，产出可安装的油猴脚本。
 * 用法：node tools/build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const detector = read('shared/detector.mjs')
  // 内联进 IIFE 后不能有 ESM 导出语法
  .replace(/^export\s+/gm, '')
  .replace(/^\/\*\*[\s\S]*?\*\/\s*(?=export\s)/gm, '');

const app = read('web/app.js');
if (!app.includes('/*__DETECTOR__*/')) {
  throw new Error('web/app.js 缺少 /*__DETECTOR__*/ 占位符');
}

const banner = `// 本文件由 tools/build.mjs 自动生成，请勿直接编辑。
// 源文件：shared/detector.mjs + web/app.js
// 构建时间：${new Date().toISOString()}
`;

// 油猴元数据块必须在文件最开头才能被稳定识别，因此 banner 插在其后
const END_META = '// ==/UserScript==';
if (!app.includes(END_META)) throw new Error('web/app.js 缺少油猴元数据结束标记');
const out = app.replace(END_META, END_META + '\n\n' + banner).replace('/*__DETECTOR__*/', detector.trim());

const target = path.join(root, 'web/bili-repost-blocker.user.js');
fs.writeFileSync(target, out, 'utf8');

const lines = out.split('\n').length;
console.log(`[build] ${target}`);
console.log(`[build] detector ${detector.length} chars, total ${out.length} chars, ${lines} lines`);
