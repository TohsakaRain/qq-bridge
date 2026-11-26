/**
 * 跑 bridge-plugins 下的全部测试：node bridge-plugins/_host/run-tests.mjs
 * 顺序：宿主 → 各插件（按目录名排序）。任一失败则退出码非 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOST = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HOST);

const tests = [path.join(HOST, 'loader.test.mjs')];
for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
  const t = path.join(ROOT, ent.name, 'test.mjs');
  if (fs.existsSync(t)) tests.push(t);
}

let failed = 0;
for (const file of tests) {
  const rel = path.relative(process.cwd(), file);
  console.log(`\n=== ${rel} ===`);
  const r = spawnSync(process.execPath, [file], { stdio: 'inherit' });
  if (r.status !== 0) failed += 1;
}
console.log(`\n${tests.length - failed}/${tests.length} 个测试文件通过`);
process.exitCode = failed ? 1 : 0;
