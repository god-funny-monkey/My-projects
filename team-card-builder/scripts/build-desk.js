#!/usr/bin/env node
/**
 * 名片台构建脚本：把 data/team-data.json（唯一真源）内联回模板，
 * 生成「自包含、离线、双击即用」的团队名片台 HTML。
 *
 * 数据真源：data/team-data.json（encCfg + seed）
 * 模板占位：assets/team-card-desk-template.html 里的两个标记
 *           __TEAM_ENC_CFG__ 与 __TEAM_SEED_ENC__（形如 /* 标记 *&zwnj;/，见模板）
 * 用法：
 *   node scripts/build-desk.js [输出路径]
 * 输出默认：assets/team-card-desk.html（与模板同目录，便于 serve.js 预览）
 *
 * 说明：本脚本不执行模板任何脚本，只做文本替换（把 JSON 文本填进占位），
 *       不含 eval/Function/vm，无第三方依赖，仅用 Node 标准库。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, 'data', 'team-data.json');
const TPL_PATH = path.join(ROOT, 'assets', 'team-card-desk-template.html');
const OUT_PATH = path.resolve(process.argv[2] || path.join(ROOT, 'assets', 'team-card-desk.html'));

const M_ENC = '__TEAM_ENC_CFG__';
const M_SEED = '__TEAM_SEED_ENC__';

if (!fs.existsSync(DATA_PATH)) { console.error(JSON.stringify({ ok: false, error: '缺少数据真源: ' + DATA_PATH })); process.exit(1); }
if (!fs.existsSync(TPL_PATH)) { console.error(JSON.stringify({ ok: false, error: '缺少模板: ' + TPL_PATH })); process.exit(1); }

const t0 = Date.now();
const DATA = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
if (!DATA.encCfg || !Array.isArray(DATA.seed)) { console.error(JSON.stringify({ ok: false, error: 'data/team-data.json 结构异常（需含 encCfg 与 seed）' })); process.exit(1); }

let tpl = fs.readFileSync(TPL_PATH, 'utf8');

if (!tpl.includes(M_ENC) || !tpl.includes(M_SEED)) {
  console.error(JSON.stringify({ ok: false, error: '模板缺少数据占位标记，可能已被改写，请用原始模板副本重建' }));
  process.exit(1);
}

// 把 JSON 序列化后填进占位。JSON 本身是合法 JS 字面量，直接内联可被浏览器解析。
// 注意：模板占位形如 /*标记*/{} 与 /*标记*/[]，必须连同后面的空对象/空数组一起替换，
//       否则会拼出 {json}{...} 的语法错误。
const encText = JSON.stringify(DATA.encCfg);
const seedText = JSON.stringify(DATA.seed);

function inject(t, marker, emptyLit, jsonText) {
  const withEmpty = '/*' + marker + '*/' + emptyLit;
  if (t.indexOf(withEmpty) > -1) return t.replace(withEmpty, jsonText);
  return t.replace('/*' + marker + '*/', jsonText);
}
tpl = inject(tpl, M_ENC, '{}', encText);
tpl = inject(tpl, M_SEED, '[]', seedText);

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, tpl, 'utf8');

// 自检
const hasData = tpl.includes('"id":"c01"');
const noMarker = !tpl.includes(M_ENC) && !tpl.includes(M_SEED);
const ok = hasData && noMarker;

console.log(JSON.stringify({
  ok: ok,
  teams: DATA.seed.length,
  out: OUT_PATH,
  bytes: Buffer.byteLength(tpl, 'utf8'),
  hasData: hasData,
  markersRemoved: noMarker,
  elapsedMs: Date.now() - t0
}, null, 0));

if (!ok) process.exit(1);