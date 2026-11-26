/**
 * commitments 的单元测试：node bridge-plugins/commitments/test.mjs
 * 全部用临时文件，不碰机器上真实那份承诺。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin, {
  loadCommitments, loadLedger, saveLedger, dueItems, pruneLedger, wakeFor, DEFAULT_DATA,
} from './plugin.mjs';

let pass = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✔ ${label}${extra ? '  ' + extra : ''}`); }
  else { console.log(`  ✘ ${label}${extra ? '  ' + extra : ''}`); process.exitCode = 1; }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitments-'));
const dataFile = path.join(dir, 'commitments.json');
const ledgerFile = path.join(dir, 'data', 'notified.json');
const writeCommitments = (items) => fs.writeFileSync(dataFile, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
const T0 = Date.parse('2026-11-26T20:00:00+08:00');

const mkApi = (over = {}) => {
  const reg = [];
  const api = {
    id: plugin.id,
    config: { ...plugin.config, dataFile, ledgerFile, minIntervalMs: 0, ...over },
    log: () => {},
    on: (e, f) => reg.push({ e, f }),
  };
  plugin.apply(api);
  return reg.find((r) => r.e === 'tick').f;
};

console.log('[1] 读承诺（只读）');
{
  writeCommitments([{ id: 'p_1', text: '周末陪他打游戏', dueAt: T0 + 3600_000 }]);
  const s = loadCommitments(dataFile);
  ok(s.ok === true && s.items.length === 1, '读到一条', JSON.stringify(s.items[0]));
  ok(loadCommitments(path.join(dir, 'nope.json')).ok === false, '文件不在 → ok=false，不抛错');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{坏', 'utf8');
  ok(loadCommitments(path.join(dir, 'bad.json')).ok === false, '坏 json → ok=false');
}

console.log('\n[2] 没到期 → 不叫醒');
{
  writeCommitments([{ id: 'p_1', text: '以后再说', dueAt: T0 + 3600_000 }]);
  ok(loadLedger(ledgerFile).notified && Object.keys(loadLedger(ledgerFile).notified).length === 0, '账本初始化干净');
  const tick = mkApi();
  ok(tick({ now: T0 }) === undefined, '没到期不返回 wake');
}

console.log('\n[3] 到期 → 叫醒一次，并记进自己的账本');
{
  writeCommitments([{ id: 'p_1', text: '周末陪他打游戏', dueAt: T0 - 120_000 }]);
  const tick = mkApi();
  const r = tick({ now: T0 });
  ok(r && r.wake && r.wake.promiseId === 'p_1', '返回一条 wake', JSON.stringify(r?.wake?.reason));
  ok(/你答应过：周末陪他打游戏/.test(r.wake.line), '文案对', r.wake.line);
  const led = loadLedger(ledgerFile);
  ok(led.notified.p_1 === T0, '账本记了 id 和时间', JSON.stringify(led.notified));
  const again = tick({ now: T0 + 60_000 });
  ok(again === undefined, '同一件事不重复叫（账本生效）');
}

console.log('\n[4] 一次只提一件：两条同时到期 → 分两次叫');
{
  writeCommitments([
    { id: 'p_a', text: '第一件', dueAt: T0 - 300_000 },
    { id: 'p_b', text: '第二件', dueAt: T0 - 100_000 },
  ]);
  const tick = mkApi();
  const first = tick({ now: T0 });
  const second = tick({ now: T0 });
  ok(first?.wake.promiseId === 'p_a', '先提早的那个', first?.wake.promiseId);
  ok(second?.wake.promiseId === 'p_b', '第二次提另一件', second?.wake.promiseId);
  ok(tick({ now: T0 }) === undefined, '都提过就安静了');
}

console.log('\n[5] 账本清理：承诺被删掉后不残留');
{
  writeCommitments([{ id: 'p_keep', text: '留着的', dueAt: T0 + 3600_000 }]);
  saveLedger({ lastCheckAt: T0, notified: { p_keep: T0 - 10, p_gone: T0 - 20 } }, ledgerFile);
  const tick = mkApi();
  tick({ now: T0 });
  const led = loadLedger(ledgerFile);
  ok(!('p_gone' in led.notified), '已删掉的 id 被清掉', JSON.stringify(led.notified));
  ok('p_keep' in led.notified, '还存在的保留');
  ok(pruneLedger({ a: 1, b: 2 }, [{ id: 'a' }]).b === undefined, 'pruneLedger 纯函数也对');
}

console.log('\n[6] 节流：minIntervalMs 内只查一次');
{
  writeCommitments([{ id: 'p_now', text: '马上到点', dueAt: T0 - 1000 }]);
  const tick = mkApi({ minIntervalMs: 60_000 });
  const r1 = tick({ now: T0 });
  ok(r1?.wake.promiseId === 'p_now', '第一次叫了');
  writeCommitments([{ id: 'p_new', text: '刚加的', dueAt: T0 - 500 }]);
  ok(tick({ now: T0 + 1000 }) === undefined, '一分钟内不再查', '');
  ok(tick({ now: T0 + 61_000 })?.wake.promiseId === 'p_new', '过了间隔就查到新的');
}

console.log('\n[7] id 变了（插件重建那份文件）→ 会重新提醒（宁可重复别漏）');
{
  writeCommitments([{ id: 'p_fresh', text: '他重新写了一遍同一件事', dueAt: T0 - 1000 }]);
  const tick = mkApi();
  ok(tick({ now: T0 })?.wake.promiseId === 'p_fresh', '新 id 没记录过 → 重新提醒');
}

console.log('\n[8] 关掉开关 / 文件读不到 → 安静');
{
  writeCommitments([{ id: 'p_x', text: '不该被提', dueAt: T0 - 1000 }]);
  ok(mkApi({ enabled: false })({ now: T0 }) === undefined, 'enabled=false 不叫');
  fs.rmSync(dataFile, { force: true });
  ok(mkApi()({ now: T0 }) === undefined, '承诺文件不在 → 安静，不抛错');
}

console.log('\n[9] 默认路径与文案');
{
  ok(DEFAULT_DATA.endsWith(path.join('dsh-dfy-memory', 'state', 'commitments.json')), '默认读插件那份', DEFAULT_DATA);
  const w = wakeFor({ id: 'p', text: '陪他吃饭', dueAt: T0 - 3 * 3600_000 }, T0);
  ok(w.overdueMinutes === 180 && /约 3 小时前/.test(w.line), '小时级文案', w.line);
  const w2 = wakeFor({ id: 'p', text: '陪他吃饭', dueAt: T0 - 3 * 86400_000 }, T0);
  ok(/约 3 天前/.test(w2.line), '天级文案', w2.line);
  const w3 = wakeFor({ id: 'p', text: '陪他吃饭', dueAt: T0 - 5 * 60_000 }, T0);
  ok(/约 5 分钟前/.test(w3.line), '分钟级文案', w3.line);
  ok(dueItems([{ id: 'a', dueAt: T0 - 1 }, { id: 'b', dueAt: T0 + 1 }, { id: 'c', dueAt: null }], {}, T0).length === 1, 'dueItems 只取到期的');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\ncommitments: ${pass} 项通过${process.exitCode ? '，有失败' : ''}`);
