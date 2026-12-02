#!/usr/bin/env node
"use strict";
/* ============================================================================
 * 快速检索（读 data/team-data.json，零依赖、不启浏览器、不生成任何文件）
 * 原则：数据真源是 data/team-data.json 的 seed 数组（单位/团队明文字段）。
 * 性能：读文件 + JSON.parse + 匹配，毫秒级返回，满足 命中≤10s / 未命中≤20s。
 *
 * 用法：
 *   node scripts/lookup.js --list                         列出全部收录单位
 *   node scripts/lookup.js <单位关键词>                     检索，输出 JSON
 *   node scripts/lookup.js <数据文件路径> <单位关键词|--list> 指定数据源
 * ========================================================================== */
const fs = require("fs");
const path = require("path");

const DEFAULT_DATA = path.resolve(__dirname, "..", "data", "team-data.json");

function isDataPathLike(s) {
  if (!s) return false;
  if (/^--/.test(s)) return false;
  if (fs.existsSync(s)) return true;
  if (/\.json$/i.test(s)) return true;
  if (/[\\/]/.test(s)) return true;
  return false;
}

function brief(c) {
  return {
    id: c.id, unit: c.unit, team: c.team,
    cat: c.cat || "", bg: c.bg || "", bu: c.bu || "",
    tags: c.tags || []
  };
}

function main() {
  const args = process.argv.slice(2);
  let dataFile = DEFAULT_DATA;
  let rest = args;
  if (args.length && isDataPathLike(args[0])) { dataFile = path.resolve(args[0]); rest = args.slice(1); }

  if (!fs.existsSync(dataFile)) {
    console.error(JSON.stringify({ error: "团队数据文件不存在：" + dataFile + "（请确认 data/team-data.json 存在）" }));
    process.exit(1);
  }

  const t0 = Date.now();
  let cards;
  try {
    const DATA = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    cards = Array.isArray(DATA.seed) ? DATA.seed : DATA;
  } catch (e) {
    console.error(JSON.stringify({ error: "团队数据解析失败：" + e.message }));
    process.exit(1);
  }
  if (!Array.isArray(cards) || !cards.length) {
    console.error(JSON.stringify({ error: "团队数据为空，无法检索" }));
    process.exit(1);
  }

  const cmd = (rest[0] || "").trim();
  if (cmd === "--list") {
    const list = cards.map(brief);
    console.log(JSON.stringify({ hit: true, list: true, dataFile, elapsedMs: Date.now() - t0, count: list.length, matches: list }, null, 0));
    return;
  }

  const kw = cmd;
  const k = kw.toLowerCase();
  const kFlat = k.replace(/\s+/g, "");
  const rawKW = kw.replace(/\s+/g, "");

  const matches = cards.filter(c => {
    const unit = String(c.unit || "").toLowerCase();
    const team = String(c.team || "").toLowerCase();
    return unit.includes(k) || unit.replace(/\s+/g, "").includes(kFlat) ||
           rawKW && unit.includes(rawKW) ||
           team.includes(k) || team.replace(/\s+/g, "").includes(kFlat) ||
           rawKW && team.includes(rawKW);
  }).map(brief);

  const out = {
    hit: matches.length > 0,
    keyword: kw,
    elapsedMs: Date.now() - t0,
    count: matches.length,
    matches: matches,
    available: matches.length ? undefined : cards.map(c => c.unit)
  };
  console.log(JSON.stringify(out, null, 0));
}

main();