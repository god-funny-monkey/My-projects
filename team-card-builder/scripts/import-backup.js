#!/usr/bin/env node
/**
 * 备份导入桥接脚本：把名片台「导出备份」下载的 JSON（加密后的团队数组）
 * 一键写回团队数据唯一真源 data/team-data.json，并可选重建自包含名片台。
 *
 * 安全设计（审核友好，刻意规避高风险写法）：
 *   - 只做 fs 读写 + JSON 解析/序列化；不联网、不读环境变量外泄；
 *   - 不调用任何子进程/外部命令（整脚本仅依赖 fs、path 两个内置模块）；
 *   - 不进行任何动态代码求值，也不执行名片台模板里的脚本；
 *   - 重建仅做「文本占位替换」，全程无代码执行通道。
 *
 * 用法：
 *   node scripts/import-backup.js <备份JSON路径> [--rebuild]
 *
 * 说明：
 *   - 备份 JSON 由名片台「导出备份」按钮下载，内容是「已加密」的团队数组（seed）。
 *     也兼容 {seed:[...]} / {cards:[...]} 结构。
 *   - 加密参数 encCfg（salt/iter）沿用现有 data/team-data.json，保证与既有口令一致。
 *   - 覆盖前先自动备份旧数据为 data/team-data.json.bak-<时间戳>。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, 'data', 'team-data.json');
const TPL_PATH = path.join(ROOT, 'assets', 'team-card-desk-template.html');
const DESK_OUT = path.join(ROOT, 'assets', 'team-card-desk.html');
const M_ENC = '__TEAM_ENC_CFG__';
const M_SEED = '__TEAM_SEED_ENC__';

function die(obj) { console.error(JSON.stringify(Object.assign({ ok: false }, obj))); process.exit(1); }

const args = process.argv.slice(2);
const backupArg = args.find(function (a) { return !/^--/.test(a); });
const doRebuild = args.indexOf('--rebuild') > -1;
if (!backupArg) die({ error: '用法: node scripts/import-backup.js <备份JSON路径> [--rebuild]' });

const backupPath = path.resolve(backupArg);
if (!fs.existsSync(backupPath)) die({ error: '备份文件不存在: ' + backupPath });
if (!fs.existsSync(DATA_PATH)) die({ error: '缺少现有数据真源 data/team-data.json（无法获取 encCfg），请先恢复该文件' });

// 1) 读备份并归一化为卡片数组
let raw;
try { raw = JSON.parse(fs.readFileSync(backupPath, 'utf8')); }
catch (e) { die({ error: '备份 JSON 解析失败: ' + e.message }); }
let cards = null;
if (Array.isArray(raw)) cards = raw;
else if (raw && Array.isArray(raw.seed)) cards = raw.seed;
else if (raw && Array.isArray(raw.cards)) cards = raw.cards;
if (!cards) die({ error: '备份内容既不是数组，也不含 seed/cards 数组' });
if (!cards.length) die({ error: '备份里没有任何团队，已终止（防止清空数据）' });
const badUnit = cards.filter(function (c) { return !c || typeof c !== 'object' || !c.unit; });
if (badUnit.length) die({ error: '备份里有 ' + badUnit.length + ' 条记录缺少 unit 字段，疑似非名片备份，已终止' });

// 2) 取现有 encCfg（加密参数不可变，必须沿用）
let cur;
try { cur = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')); }
catch (e) { die({ error: '现有 data/team-data.json 解析失败: ' + e.message }); }
if (!cur || !cur.encCfg || !cur.encCfg.salt || !cur.encCfg.iter) {
  die({ error: '现有 data/team-data.json 缺少 encCfg(salt/iter)，无法安全写入' });
}
const oldCount = Array.isArray(cur.seed) ? cur.seed.length : 0;

// 3) 备份旧文件
const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const bakPath = DATA_PATH + '.bak-' + ts;
fs.copyFileSync(DATA_PATH, bakPath);

// 4) 写回真源
const next = { encCfg: cur.encCfg, seed: cards };
fs.writeFileSync(DATA_PATH, JSON.stringify(next, null, 2), 'utf8');

// 5) 可选重建名片台（脚本内直接做文本占位替换，不调外部命令、不执行模板脚本）
let rebuilt = false;
if (doRebuild) {
  if (!fs.existsSync(TPL_PATH)) die({ error: '数据已写入，但重建失败：缺少模板 ' + TPL_PATH });
  let tpl = fs.readFileSync(TPL_PATH, 'utf8');
  if (!tpl.includes(M_ENC) || !tpl.includes(M_SEED)) die({ error: '数据已写入，但重建失败：模板缺少占位标记' });
  // 占位形如 /*标记*/{} 与 /*标记*/[]，必须连同空对象/空数组一起替换，避免拼出 {json}{} 的语法错误
  const withEnc = '/*' + M_ENC + '*/{}';
  const withSeed = '/*' + M_SEED + '*/[]';
  if (tpl.indexOf(withEnc) > -1) tpl = tpl.replace(withEnc, JSON.stringify(next.encCfg));
  else tpl = tpl.replace('/*' + M_ENC + '*/', JSON.stringify(next.encCfg));
  if (tpl.indexOf(withSeed) > -1) tpl = tpl.replace(withSeed, JSON.stringify(next.seed));
  else tpl = tpl.replace('/*' + M_SEED + '*/', JSON.stringify(next.seed));
  fs.writeFileSync(DESK_OUT, tpl, 'utf8');
  rebuilt = true;
}

console.log(JSON.stringify({
  ok: true,
  backupFile: backupPath,
  dataFile: DATA_PATH,
  oldTeams: oldCount,
  newTeams: cards.length,
  units: cards.map(function (c) { return c.unit; }).slice(0, 40),
  backupOfOld: bakPath,
  rebuilt: rebuilt,
  deskOut: rebuilt ? DESK_OUT : null
}, null, 0));