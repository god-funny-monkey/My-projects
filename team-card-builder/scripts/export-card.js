#!/usr/bin/env node
/**
 * 离线导出团队名片（不启动浏览器、不执行任何模板脚本）
 *
 * 安全设计（相对旧版方案的整改）：
 *   旧版把模板 HTML 里的 <script> 直接放进 Node 进程执行，
 *   等于「模板一旦被替换，就能在 Agent 进程里跑任意 JS」——工具链注入 / RCE 风险。
 *   新版彻底不执行模板脚本：
 *     1) 团队数据（SEED_ENC / ENC_CFG）从独立数据真源 data/team-data.json 读取（纯 JSON，非代码）；
 *        模板只提供应用侧代码/样式：<style>、<svg><defs>、PINYIN、需要内联的函数源码，
 *        全程只用正则匹配与括号配对做文本切分，没有任何动态执行代码的通道（不引入 DOM 库、不做字符串转代码）；
 *     2) 解密用 Node 内置 WebCrypto（PBKDF2-SHA256 + AES-256-GCM），参数与模板一致；
 *     3) 渲染按模板「导出名片视图」的同一套字符串规则在 Node 里拼装，产出与浏览器点导出按钮一致的 HTML。
 *
 * 用法：
 *   node scripts/export-card.js <单位关键词> <内部码口令|访客码> <输出文件路径>
 * 示例：
 *   node scripts/export-card.js 星辰集团 LEAD-2026 "D:/out/团队名片_大企业专属服务团队_内部码.html"
 *   node scripts/export-card.js 星辰集团 访客码 "D:/out/团队名片_大企业专属服务团队_访客码.html"
 *
 * 输出：stdout 打印一行 JSON 结果摘要（含团队名、人数、案例数、脱敏校验）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');

const subtle = webcrypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------------------------------------------------------------- 模板文本解析
// 只做「文本切片 / 括号配对 / JSON 解析」，不执行模板里的任何脚本。

/** 从 openIdx 处的 { 或 [ 开始，按括号配对找到结束位置（忽略字符串/注释/regex 里的括号） */
function matchBracket(text, openIdx) {
  const open = text[openIdx];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let i = openIdx;
  let state = 'code';
  let inClass = false; // 正则字面量内的 [...] 字符类：其中 / 不结束正则
  let prevCode = ''; // 上一个有效代码字符，用于判断 / 是正则还是除号
  for (; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'line') { if (c === '\n') state = 'code'; continue; }
    if (state === 'block') { if (c === '*' && n === '/') { state = 'code'; i++; } continue; }
    if (state === 'dq') { if (c === '\\') i++; else if (c === '"') state = 'code'; continue; }
    if (state === 'sq') { if (c === '\\') i++; else if (c === "'") state = 'code'; continue; }
    if (state === 'tpl') { if (c === '\\') i++; else if (c === '`') state = 'code'; continue; }
    if (state === 're') {
      if (c === '\\') i++;
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) { state = 'code'; inClass = false; }
      else if (c === '\n') { state = 'code'; inClass = false; }
      continue;
    }
    // code 状态
    if (c === '/' && n === '/') { state = 'line'; i++; continue; }
    if (c === '/' && n === '*') { state = 'block'; i++; continue; }
    if (c === '/') {
      if (!prevCode || '([{,;:=!&|?+-*%<>~^'.indexOf(prevCode) > -1) { state = 're'; inClass = false; continue; }
      prevCode = c; continue;
    }
    if (c === '"') { state = 'dq'; continue; }
    if (c === "'") { state = 'sq'; continue; }
    if (c === '`') { state = 'tpl'; continue; }
    if (c === open) { depth++; prevCode = c; continue; }
    if (c === close) { depth--; prevCode = c; if (depth === 0) return i + 1; continue; }
    if (!/\s/.test(c)) prevCode = c;
  }
  return -1;
}

/** 取出 `var NAME = [...]` / `var NAME = {...}` 的字面量文本（用于 SEED_ENC / PINYIN / ENC_CFG） */
function extractLiteral(text, name) {
  const head = 'var ' + name + '=';
  let at = text.indexOf(head);
  if (at < 0) at = text.indexOf('var ' + name + ' =');
  if (at < 0) at = text.indexOf(name + '=');
  if (at < 0) return null;
  const s = text.indexOf('[', at);
  const o = text.indexOf('{', at);
  let start = -1;
  if (s > -1 && (o < 0 || s < o)) start = s;
  else if (o > -1) start = o;
  if (start < 0) return null;
  const end = matchBracket(text, start);
  if (end < 0) return null;
  return text.slice(start, end);
}

/** 按函数名取源码文本（等同浏览器里 fn.toString()，用于内联进导出页脚本） */
function extractFunction(text, name) {
  const start = text.indexOf('function ' + name + '(');
  if (start < 0) return null;
  const brace = text.indexOf('{', start);
  if (brace < 0) return null;
  const end = matchBracket(text, brace);
  if (end < 0) return null;
  return text.slice(start, end);
}

/** 取第一个 <style> 的内容（等价 document.querySelector('style').textContent） */
function extractStyle(text) {
  const a = text.indexOf('<style>');
  const b = text.indexOf('</style>', a);
  if (a < 0 || b < 0) throw new Error('模板内未找到 <style>');
  return text.slice(a + 7, b);
}

/** 取第一个 <svg><defs> 的内容；innerHTML 等价的序列化（自闭合标签补成成对标签） */
function extractDefs(text) {
  const a = text.indexOf('<defs>');
  const b = text.indexOf('</defs>', a);
  if (a < 0 || b < 0) throw new Error('模板内未找到 <svg><defs>');
  return text.slice(a + 6, b).replace(/<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/>/g, '<$1$2></$1>');
}

/** innerHTML 回读写等价的轻量序列化：自闭合标签补成成对标签 */
function serializeHTML(s) {
  return s.replace(/<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/>/g, '<$1$2></$1>');
}

// ---------------------------------------------------------------- 数据与加密参数
const args = process.argv.slice(2);
if (args.length < 3) {
  console.error('用法: node scripts/export-card.js <单位关键词> <内部码口令|访客码> <输出文件路径>');
  process.exit(2);
}
const keyword = String(args[0]).trim();
const passInput = String(args[1]).trim();
const outPath = path.resolve(args[2]);

// 访客码：免口令；其余一律按内部码口令处理（口令错误会解密失败并报错）
const isGuest = /^(访客码|guest|GUEST-2026)$/i.test(passInput);

const t0 = Date.now();

// 团队数据真源：data/team-data.json（encCfg + seed）；模板只供应用代码/样式。
const dataPath = path.resolve(__dirname, '..', 'data', 'team-data.json');
const tplPath = path.resolve(__dirname, '..', 'assets', 'team-card-desk-template.html');
if (!fs.existsSync(dataPath)) {
  console.error(JSON.stringify({ ok: false, error: '团队数据不存在: ' + dataPath + '（请确认 data/team-data.json 存在）' }));
  process.exit(4);
}
if (!fs.existsSync(tplPath)) {
  console.error(JSON.stringify({ ok: false, error: '模板不存在: ' + tplPath }));
  process.exit(4);
}

const DATA = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
const ENC_CFG = DATA.encCfg || {};
if (!ENC_CFG.salt || !ENC_CFG.iter) {
  console.error(JSON.stringify({ ok: false, error: 'data/team-data.json 缺少 encCfg 参数' }));
  process.exit(6);
}
const SEED_ENC = Array.isArray(DATA.seed) ? DATA.seed : null;
if (!SEED_ENC) {
  console.error(JSON.stringify({ ok: false, error: 'data/team-data.json 缺少 seed 数组' }));
  process.exit(6);
}
const tpl = fs.readFileSync(tplPath, 'utf8');
const PINYIN = JSON.parse(extractLiteral(tpl, 'PINYIN') || '{}');

const GROUPS = [
  { k: 'leads', label: '挂点领导' },
  { k: 'dirs', label: '行业总监（BG）' },
  { k: 'mans', label: '行业经理（BU）' },
  { k: 'mgrs', label: '客户经理' }
];
const ROLE_EN = {
  '总经理': 'GENERAL MANAGER', '行业总监': 'INDUSTRY DIRECTOR', '行业经理': 'INDUSTRY MANAGER',
  '客户经理': 'ACCOUNT MANAGER', '高级客户经理': 'SENIOR ACCOUNT MANAGER'
};

// ---------------------------------------------------------------- 解密（与模板同一套参数）
function b64ToBytes(b) { return Buffer.from(String(b || ''), 'base64'); }
async function deriveKey(pwd) {
  const km = await subtle.importKey('raw', enc.encode(pwd), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64ToBytes(ENC_CFG.salt), iterations: ENC_CFG.iter },
    km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}
async function decBytes(key, payloadB64) {
  const u = b64ToBytes(payloadB64);            // payload = nonce[12] | 密文|tag
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, key, u.subarray(12));
  return new Uint8Array(pt);
}
async function decPerson(key, ep) {
  const o = JSON.parse(dec.decode(await decBytes(key, ep.x || '')));
  return { name: o.n || '', role: ep.role || '', tel: o.t || '', wx: o.w || '', email: o.e || '', bio: ep.bio || '', nameEn: '' };
}
function structCopy(c) {
  return {
    id: c.id, unit: c.unit, team: c.team || (c.unit + '服务团队'), cat: c.cat, tags: c.tags || [],
    bg: c.bg || '', bu: c.bu || '', addr: c.addr || '', intro: c.intro || '',
    cases: JSON.parse(JSON.stringify(c.cases || [])), pic: c.pic || '', leads: [], dirs: [], mans: [], mgrs: []
  };
}
function guestViewPerson(p) {
  return { name: p.mn || '—', role: p.role || '', tel: p.mt || '', wx: '', email: '', bio: p.bio || '', nameEn: '' };
}
function guestViewAll(list) {
  return list.map(function (c) {
    const o = structCopy(c);
    GROUPS.forEach(function (g) { o[g.k] = (c[g.k] || []).map(guestViewPerson); });
    return o;
  });
}
async function decryptAll(list, key) {
  const out = list.map(structCopy);
  const jobs = [];
  out.forEach(function (o, ci) {
    GROUPS.forEach(function (g) {
      (list[ci][g.k] || []).forEach(function (ep, pi) {
        jobs.push(decPerson(key, ep).then(function (m) { o[g.k][pi] = m; }));
      });
    });
  });
  await Promise.all(jobs);
  return out;
}

// ---------------------------------------------------------------- 渲染（照搬模板投影与详情视图规则）
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]; }); }
function toPinyin(name) {
  return String(name || '').split('').map(function (ch) { return (PINYIN[ch] || '').toUpperCase(); }).filter(Boolean).join(' ');
}
function toRoleEN(role) { return ROLE_EN[role] || ''; }
function bilingual(en2, cn) { cn = String(cn || ''); return en2 ? esc(en2) + ' <span class="nc-cn">(' + esc(cn) + ')</span>' : esc(cn); }
function caseObj(x) { return (x && typeof x === 'object') ? { t: x.t || '', d: x.d || '' } : { t: String(x || ''), d: '' }; }
function copyBtn(txt, label) { return txt ? '<button class="copybtn" data-copy="' + esc(txt) + '" data-kind="' + esc(label) + '">复制</button>' : ''; }
function qrSVG(seed, color) {
  let n = 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) n += s.charCodeAt(i);
  let cells = '';
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) {
    const on = ((x * 7 + y * 11 + x * y + n) % 3 === 0) || (x < 3 && y < 3) || (x > 5 && y > 5);
    if (on) cells += '<rect x="' + (x * 10 + 4) + '" y="' + (y * 10 + 4) + '" width="8" height="8" fill="' + (color || '#16223f') + '"/>';
  }
  return '<svg viewBox="0 0 98 98" xmlns="http://www.w3.org/2000/svg"><rect width="98" height="98" fill="#fff"/>' + cells + '</svg>';
}
function liteCardHTML(p, teamName, role, dlIdx) {
  const line = function (icon, k, val, clip) {
    const v = val ? '<span class="lc-v">' + esc(val) + '</span>' + (clip ? copyBtn(val, clip) : '') : '<span class="lc-hide">验证后可见</span>';
    return '<div class="lc-row"><svg><use href="#' + icon + '"/></svg><span class="lc-k">' + k + '</span>' + v + '</div>';
  };
  const qr = p.showQR ? qrSVG(p.name + p.wx, '#c9a86f') : '<div class="lc-hide" style="text-align:center;padding-top:22px">二维码<br>验证后可见</div>';
  return '<div class="lite-card">'
    + '<div class="nc-deco tr"><i></i><i></i><i></i><i></i></div>'
    + '<div class="nc-deco bl"><i></i><i></i><i></i><i></i></div>'
    + '<div class="lc-top"><div class="lc-org"><b>' + esc(teamName) + '</b><small>TEAM CARD · ' + esc(role) + '</small></div></div>'
    + '<div class="lc-who"><div class="lc-name">' + bilingual(p.nameEn, p.name) + '</div><div class="lc-role">' + bilingual(p.roleEn, p.role || '对接人') + '</div></div>'
    + '<div class="lc-mid"><div class="lc-vline"></div><div class="lc-lines">'
    + line('i-phone', 'Mob', p.tel, '电话') + line('i-wechat', '微信', p.wx, '微信号') + line('i-mail', 'Email', p.email, '邮箱')
    + '</div><div class="lc-qr" title="演示用示意图，非真实可扫码二维码">' + qr + '</div></div>'
    + '<div class="lc-bio"><span class="lc-k">个人简介</span><span>' + esc(p.bio || '—') + '</span></div>'
    + '</div>';
}
function personHTML(p, teamName, role, dlIdx) {
  const right = p.tel
    ? '<span class="ptel">' + esc(p.tel) + '</span>' + copyBtn(p.tel, '电话')
    : '<span class="pnone">电话不可见</span>';
  const exp2 = p.expandable ? '<span class="exp">个人信息 <svg><use href="#i-chev"/></svg></span>' : '';
  const qk = dlIdx >= 0 ? '<button class="pqk" data-dlcard="' + dlIdx + '" title="下载此人名片图并复制到剪贴板"><svg><use href="#i-down"/></svg> 名片</button>' : '';
  let h = '<div class="pcard"><div class="prow' + (p.expandable ? ' clickable' : '') + '"' + (p.expandable ? ' data-exp="1"' : '') + '>'
    + '<div class="who"><span class="pn">' + esc(p.name) + '</span><span class="prole">' + esc(p.role || '对接人') + '</span></div>'
    + right + qk + exp2 + '</div>';
  if (p.expandable) h += '<div class="namecard-wrap">' + liteCardHTML(p, teamName, role, dlIdx) + '</div>';
  return h + '</div>';
}

/** 两档投影：full=内部码（全部明文），guest=访客码（姓名脱敏+电话预览，微信/邮箱/二维码隐藏） */
function project(c, full) {
  function pv(p) {
    return {
      name: p.name, role: p.role,
      nameEn: full ? (p.nameEn || toPinyin(p.name)) : (p.nameEn || ''),
      roleEn: toRoleEN(p.role),
      tel: full ? (p.tel || '—') : (p.tel || ''),
      wx: full ? (p.wx || '') : '', email: full ? (p.email || '') : '',
      bio: p.bio || '',
      showQR: full, expandable: true
    };
  }
  return {
    kind: full ? 'full' : 'guest', team: c.team || c.unit, unit: c.unit, cat: c.cat,
    bg: c.bg, bu: c.bu, addr: c.addr, intro: c.intro, cases: c.cases || [],
    leads: c.leads.map(pv), dirs: c.dirs.map(pv), mans: c.mans.map(pv), mgrs: c.mgrs.map(pv)
  };
}

/** 详情视图（等价模板 openCard 里写入 #drBody 的 HTML） */
function renderBody(p, dlCache) {
  let h = '';
  h += '<div class="sec"><h4>团队信息</h4><dl class="kv">'
    + '<dt>公司地址</dt><dd>' + esc(p.addr) + copyBtn(p.addr, '地址') + '</dd>'
    + '<dt>团队介绍</dt><dd>' + esc(p.intro) + '</dd>'
    + '</dl></div>';
  h += '<div class="sec"><h4>挂点人员与联系方式</h4>';
  dlCache.length = 0;
  GROUPS.forEach(function (g) {
    const arr = p[g.k] || [];
    if (!arr.length) return;
    h += '<div class="pgroup"><div class="glabel">' + g.label + '</div>' + arr.map(function (x) {
      const idx = dlCache.length;
      dlCache.push({ p: x, team: p.team, role: g.label, addr: p.addr });
      return personHTML(x, p.team, g.label, idx);
    }).join('') + '</div>';
  });
  h += '</div>';
  h += '<div class="sec"><h4>团队产品案例</h4><div class="cases" id="casesWrap">' + p.cases.map(function (x, i) {
    const o = caseObj(x);
    return '<button class="case" data-case="' + i + '"><span>' + esc(o.t) + '</span><svg><use href="#i-chev"/></svg></button>';
  }).join('') + '</div><div id="caseDetail"></div></div>';
  return serializeHTML(h);
}

// ---------------------------------------------------------------- 导出页拼装（与模板同一套字符串）
function buildExportPage(p, bodyHTML, dlCache, viewLabel, styleText, defs, fns, h2cSrc) {
  const personCount = GROUPS.reduce(function (n, g) { return n + (p[g.k] || []).length; }, 0);
  const caseCount = p.cases.length;
  const J = function (v) { return JSON.stringify(v).replace(/<\//g, '<\\/'); };

  // 截图版：导出页内置「保存并复制图片」函数（用内嵌 html2canvas 截 .expage 整页长图）
  const exportImgFn = 'function exportPageImage(){'
    + 'var el=document.querySelector(".expage");'
    + 'if(!el){toast("未找到名片页");return;}'
    + 'if(typeof html2canvas!=="function"){toast("图片组件未加载，请刷新重试");return;}'
    + "var pcs=el.querySelectorAll('.pcard');for(var pi=0;pi<pcs.length;pi++){pcs[pi].classList.add('expanded');}"
    + 'try{activeCase=-1;if(typeof caseData!=="undefined"&&caseData.length&&typeof showCaseDetail==="function"){showCaseDetail(0);}}catch(e){}'
    + 'toast("正在生成图片…");'
    + 'var clipOk=null;'
    + 'var renderPromise=new Promise(function(resolve,reject){setTimeout(function(){var h=el.scrollHeight||el.offsetHeight||1200;var sc=2;if(h*sc>16000){sc=Math.max(1,Math.floor(16000/h*10)/10);}html2canvas(el,{backgroundColor:"#ffffff",scale:sc,useCORS:true,logging:false,ignoreElements:function(n){return n.classList&&n.classList.contains("exfoot");}}).then(resolve).catch(reject);},150);});'
    + 'try{if(navigator.clipboard&&window.ClipboardItem&&navigator.clipboard.write){var bp=renderPromise.then(function(cv){return new Promise(function(res){cv.toBlob(function(b){res(b);},"image/png");});});navigator.clipboard.write([new ClipboardItem({"image/png":bp})]).then(function(){clipOk=true;},function(){clipOk=false;});}else{clipOk=false;}}catch(e){clipOk=false;}'
    + 'renderPromise.then(function(cv){cv.toBlob(function(b){if(!b){toast("图片生成失败");return;}var a=document.createElement("a");a.href=URL.createObjectURL(b);a.download="团队名片长图_"+Date.now()+".png";document.body.appendChild(a);a.click();document.body.removeChild(a);setTimeout(function(){URL.revokeObjectURL(a.href);},2000);setTimeout(function(){toast(clipOk?"已保存并复制名片长图，可直接粘贴":"已保存名片长图（当前环境不支持复制图片）");},400);},"image/png");}).catch(function(e){toast("图片生成失败："+(e&&e.message||e));});'
    + '}\n';

  const script = 'var dlCache=' + J(dlCache) + ';\n'
    + 'var caseData=' + J(p.cases) + ';\n'
    + 'function $(s){return document.querySelector(s)}\n'
    + 'function tierLabel(){return ' + J(viewLabel) + '}\n'
    + fns + '\n'
    + exportImgFn
    + 'var activeCase=-1;\n'
    + 'function showCaseDetail(idx){\n'
    + '  var wrap=$("#casesWrap"),box=$("#caseDetail");if(!wrap||!box)return;\n'
    + '  if(activeCase===idx){activeCase=-1;box.innerHTML="";Array.prototype.forEach.call(wrap.querySelectorAll(".case"),function(b){b.classList.remove("on")});return;}\n'
    + '  activeCase=idx;Array.prototype.forEach.call(wrap.querySelectorAll(".case"),function(b){b.classList.toggle("on",+b.getAttribute("data-case")===idx)});\n'
    + '  var o=caseObj(caseData[idx]);\n'
    + '  box.innerHTML=\'<div class="case-detail"><div class="cd-h"><b>\'+esc(o.t)+\'</b><button class="cd-x" id="cdClose"><svg><use href="#i-close"/></svg></button></div><p>\'+esc(o.d||"该案例的详细介绍待补充。")+\'</p></div>\';\n'
    + '  $("#cdClose").addEventListener("click",function(e){e.stopPropagation();showCaseDetail(idx)});\n'
    + '}\n'
    + 'document.addEventListener("click",function(e){\n'
    + '  var cs=closest(e.target,"[data-case]");if(cs){e.preventDefault();e.stopPropagation();showCaseDetail(+cs.getAttribute("data-case"));return;}\n'
    + '  var dl=closest(e.target,"[data-dlcard]");if(dl){e.preventDefault();downloadCardImage(+dl.getAttribute("data-dlcard"),true);return;}\n'
    + '  var cp=closest(e.target,"[data-copy]");if(cp){e.preventDefault();e.stopPropagation();copyText(cp.getAttribute("data-copy"),cp.getAttribute("data-kind"));return;}\n'
    + '  var ex=closest(e.target,"[data-exp]");if(ex){ex.parentNode.classList.toggle("expanded");return;}\n'
    + '});\n'
    + 'document.getElementById("exCopy").addEventListener("click",shareAllCards);\n'
    + 'document.getElementById("exPaste").addEventListener("click",shareCardImage);\n'
    + 'document.getElementById("exPrint").addEventListener("click",exportPageImage);';

  const EXTRA = '/* 导出页专属视觉层 */'
    + 'body{background:linear-gradient(160deg,#eef1f6 0%,#e5e9f1 100%);padding:36px 18px;color:var(--ink)}'
    + '.expage{max-width:820px;margin:0 auto;background:#fff;border-radius:16px;box-shadow:0 18px 50px rgba(14,23,48,.16),0 2px 8px rgba(14,23,48,.06);overflow:hidden}'
    + '.exhead{position:relative;display:block;background:linear-gradient(135deg,#1b2745 0%,#0e1730 100%);padding:32px 34px 30px;overflow:hidden;border-bottom:3px solid var(--gold)}'
    + '.exhead::after{content:"";position:absolute;right:-70px;top:-80px;width:240px;height:240px;border:1px solid rgba(233,214,173,.16);border-radius:50%;box-shadow:0 0 0 28px rgba(233,214,173,.05),0 0 0 56px rgba(233,214,173,.035)}'
    + '.exhead::before{content:"";position:absolute;left:34px;bottom:0;width:58px;height:2px;background:var(--gold)}'
    + '.ex-eyebrow{position:relative;z-index:1;display:flex;align-items:center;gap:9px;font-size:10px;letter-spacing:2.2px;color:var(--gold-2);margin-bottom:13px}'
    + '.ex-eyebrow i{display:block;width:20px;height:1px;background:var(--gold)}'
    + '.exhead h3{position:relative;z-index:1;margin:0;font-size:26px;font-weight:600;color:#f4e4c1;letter-spacing:1px;line-height:1.35}'
    + '.exhead .dr-sub{position:relative;z-index:1;font-size:12px;color:#9aa5c0;margin-top:9px;letter-spacing:.5px}'
    + '.exstats{display:grid;grid-template-columns:repeat(3,1fr);background:#fff;border-bottom:1px solid #e8ebf2}'
    + '.exstat{padding:18px 20px;text-align:center;position:relative}'
    + '.exstat+.exstat::before{content:"";position:absolute;left:0;top:22%;height:56%;width:1px;background:#e8ebf2}'
    + '.exstat b{display:block;font-size:22px;font-weight:600;color:var(--accent-deep);line-height:1.1}'
    + '.exstat span{display:block;font-size:10px;color:var(--muted);letter-spacing:1px;margin-top:6px}'
    + '.exstat-text b{font-size:15px;letter-spacing:.5px;padding-top:4px}'
    + '.exbody{padding:26px 34px 30px;counter-reset:sec}'
    + '.exbody .sec{counter-increment:sec;position:relative;border:1px solid #e6e9f0;border-radius:12px;padding:20px 22px 18px;margin-bottom:18px;background:#fff;box-shadow:0 2px 12px rgba(20,30,50,.035)}'
    + '.exbody .sec:last-child{margin-bottom:0}'
    + '.exbody .sec::before{content:"";position:absolute;left:0;top:20px;bottom:20px;width:3px;border-radius:0 3px 3px 0;background:linear-gradient(180deg,var(--gold),rgba(201,168,111,.15))}'
    + '.exbody .sec h4{margin:0 0 16px;font-size:13px;letter-spacing:1.5px;color:var(--accent-deep);gap:10px}'
    + '.exbody .sec h4::before{content:counter(sec,decimal-leading-zero);width:25px;height:25px;flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;background:var(--accent-soft);color:var(--accent-deep);font-size:10px;font-weight:700;letter-spacing:0;margin:0}'
    + '.exbody .kv{grid-template-columns:88px 1fr;column-gap:16px;row-gap:12px}'
    + '.exbody .kv dt{font-size:12px;color:var(--muted);padding-top:3px}'
    + '.exbody .kv dd{font-size:13px;color:var(--ink);line-height:1.75}'
    + '.exbody .pgroup{margin:0 0 14px;padding:0;border:1px solid #e9edf4;border-radius:10px;overflow:hidden;background:#fcfdff}'
    + '.exbody .pgroup:last-child{margin-bottom:0}'
    + '.exbody .pgroup .glabel{margin:0;padding:9px 14px;background:#f5f7fb;border-bottom:1px solid #e9edf4;font-size:11px;display:flex;align-items:center;gap:8px}'
    + '.exbody .pgroup .glabel::before{content:"";display:block;width:6px;height:6px;border-radius:50%;background:var(--gold);flex:none}'
    + '.exbody .prow{margin:0;padding:11px 14px;border:none;border-bottom:1px solid #f1f3f7;border-radius:0;background:#fff}'
    + '.exbody .pgroup .pcard:last-child .prow{border-bottom:none}'
    + '.exbody .pcard.expanded .prow{background:#fff}'
    + '.exbody .case{border:1px solid #e8ebf2;background:#f7f9fc;color:var(--accent-deep);border-radius:8px;padding:9px 14px;font-size:12px}'
    + '.exbody .case:hover{border-color:var(--gold);background:#fff}'
    + '.exbody .case-detail{border:1px solid #e8ebf2;border-radius:10px;background:#fcfdff}'
    + '.exfoot{padding:18px 34px 24px;border-top:1px solid #e8ebf2;background:#fafbfd}'
    + '.exnote{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--muted);margin-bottom:13px}'
    + '.exnote::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--gold);flex:none}'
    + '.exbtns{display:flex;flex-wrap:wrap;gap:10px}'
    + '.exbtns button{flex:1 1 160px;justify-content:center}'
    + '.exbtns #exCopy{background:linear-gradient(135deg,#1b2745,#0e1730);border-color:#1b2745;color:#f0dcb0}'
    + '.exbtns #exCopy:hover{background:linear-gradient(135deg,#233358,#111d38);border-color:var(--gold);color:#f4e4c1}'
    + '@media(max-width:600px){body{padding:0}.expage{border-radius:0}.exhead{padding:26px 18px 24px}.exhead h3{font-size:21px}.exstat{padding:14px 8px}.exbody{padding:20px 16px 24px}.exfoot{padding:16px 18px 20px}}'
    + '@media print{body{background:#fff;padding:0}.expage{box-shadow:none;max-width:none;border-radius:0}'
    + '.exhead,.exstats,.exbody .sec{-webkit-print-color-adjust:exact;print-color-adjust:exact}'
    + '.exbody .sec{break-inside:avoid}.exfoot{display:none}}';

  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>团队名片 - ' + esc(p.team) + '</title>'
    + '<style>' + styleText + EXTRA + '</style></head><body>'
    + '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>' + defs + '</defs></svg>'
    + '<div class="expage"><div class="exhead">'
    + '<div class="ex-eyebrow"><i></i>TEAM PROFILE · 团队电子名片</div>'
    + '<h3>' + esc(p.team) + '</h3>'
    + '<div class="dr-sub">' + esc(p.cat) + ' · 本地验证版导出</div></div>'
    + '<div class="exstats">'
    + '<div class="exstat"><b>' + personCount + '</b><span>挂点人员</span></div>'
    + '<div class="exstat"><b>' + caseCount + '</b><span>产品案例</span></div>'
    + '<div class="exstat exstat-text"><b>' + esc(p.cat) + '</b><span>客户分类</span></div>'
    + '</div>'
    + '<div class="dr-body exbody">' + bodyHTML + '</div>'
    + '<div class="exfoot"><div class="exnote">本文件由团队名片台本地导出 · 二维码为演示示意图，不可扫码</div>'
    + '<div class="exbtns"><button class="btn-ghost acc" id="exCopy"><svg><use href="#i-down"/></svg> 全员名片打包</button>'
    + '<button class="btn-ghost" id="exPaste"><svg><use href="#i-copy"/></svg> 复制主对接人</button>'
    + '<button class="btn-ghost" id="exPrint"><svg><use href="#i-down"/></svg> 保存并复制图片</button></div></div></div>'
    + '<div class="toast" id="toast"></div>'
    + '<script>' + h2cSrc + '\n' + script + '</scr' + 'ipt></body></html>';
}

// ---------------------------------------------------------------- 主流程
(async () => {
  const full = !isGuest;

  // 1) 取数据源：访客态直接用脱敏映射（零解密），内部态先解全库
  let list;
  if (isGuest) {
    list = guestViewAll(SEED_ENC);
  } else {
    let key;
    try { key = await deriveKey(passInput); }
    catch (e) { throw new Error('密钥派生失败'); }
    try { list = await decryptAll(SEED_ENC, key); }
    catch (e) { throw new Error('内部码口令不正确（未解锁）'); }
  }

  // 2) 检索（与模板/检索脚本同一口径：命中单位或团队名）
  const k = keyword.toLowerCase();
  const kFlat = k.replace(/\s+/g, '');
  const rawKW = keyword.replace(/\s+/g, '');
  const hits = list.filter(function (c) {
    const unit = String(c.unit || '').toLowerCase();
    const team = String(c.team || '').toLowerCase();
    return unit.indexOf(k) > -1 || unit.replace(/\s+/g, '').indexOf(kFlat) > -1 || (rawKW && unit.indexOf(rawKW) > -1)
      || team.indexOf(k) > -1 || team.replace(/\s+/g, '').indexOf(kFlat) > -1 || (rawKW && team.indexOf(rawKW) > -1);
  });
  if (!hits.length) throw new Error('检索无结果：' + keyword);
  const card = hits[0];

  // 3) 投影 + 渲染详情视图
  const p = project(card, full);
  const dlCache = [];
  const bodyHTML = renderBody(p, dlCache);
  const viewLabel = full ? '内部全量（已解密）' : '访客视图（名字与联系方式加密）';

  // 4) 取模板里的样式 / 图标 / 导出页脚本源码 / html2canvas 库（纯文本切片，不执行）
  const styleText = extractStyle(tpl);
  const defs = extractDefs(tpl);
  const FN_NAMES = ['closest', 'toast', 'copyText', 'esc', 'caseObj', 'roundRect', 'barGroup', 'drawQRC', 'wrapText',
    'drawCardToCanvas', 'downloadCardImage', 'copyCanvasToClipboard', 'shareCardImage', 'crc32', 'dataURLToBytes', 'makeZip', 'shareAllCards'];
  const fns = FN_NAMES.map(function (n) {
    const src = extractFunction(tpl, n);
    if (!src) throw new Error('模板内未找到函数源码：' + n);
    return src;
  }).join('\n');
  // 截图版：从模板尾部 <script type="text/plain" id="__h2cLib"> 提取 html2canvas 库源码（纯文本，不执行）
  const h2cMatch = tpl.match(/<script type="text\/plain" id="__h2cLib">([\s\S]*?)<\/script>/);
  if (!h2cMatch) throw new Error('模板内未找到 __h2cLib（html2canvas）库源码');
  const h2cSrc = h2cMatch[1];

  // 5) 拼装并落盘
  const out = buildExportPage(p, bodyHTML, dlCache, viewLabel, styleText, defs, fns, h2cSrc);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out, 'utf8');

  // 6) 自检：人数、案例数、脱敏/明文（脱敏只统计详情视图，排除 html2canvas 库文本中 **** 的干扰）
  const people = (bodyHTML.match(/class="pn"/g) || []).length;
  const cases = (bodyHTML.match(/class="case"/g) || []).length;
  const plainTel = (bodyHTML.match(/1[3-9]\d{9}/g) || []).length;
  const masked = (bodyHTML.match(/\*\*\*\*/g) || []).length;
  const intro = (bodyHTML.match(/<dt>团队介绍<\/dt><dd>([\s\S]*?)<\/dd>/) || [, ''])[1]
    .replace(/<button[\s\S]*?<\/button>/g, '').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');

  console.log(JSON.stringify({
    ok: true,
    mode: full ? '内部码（全量）' : '访客码（脱敏）',
    keyword: keyword,
    count: '共 ' + hits.length + ' 张名片',
    team: p.team,
    people: people,
    cases: cases,
    plainTelInFile: plainTel,
    maskedInFile: masked,
    bytes: Buffer.byteLength(out, 'utf8'),
    out: outPath,
    elapsedMs: Date.now() - t0
  }));
  console.log('INTRO\t' + intro);
  process.exit(0);
})().catch(function (err) {
  console.error(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
  process.exit(1);
});
