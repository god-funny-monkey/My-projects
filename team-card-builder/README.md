# 团队名片技能包（team-card-builder）

> 纯 Node、零依赖、可离线运行的「电子名片 / 团队名片」生成器。输入「单位 + 权限（内部码 / 访客码）」，秒级产出一页自包含的《团队名片》HTML，并附一段团队介绍。

---

## 1. 这是什么

在企业 / 政务客户拜访、渠道推介、内部协同场景里，经常需要「某单位由哪个团队负责、对接人是谁、怎么联系」这一张名片。

本技能包把这件事自动化：

- **数据与代码彻底分离**：团队数据只存在 `data/team-data.json` 一个真源文件里，联系方式字段以 **AES-256-GCM** 密文存放；脚本只做读取、解密与文本拼装。
- **双档权限**：访客码免口令（姓名 `张*`、电话 `138****8001`、微信 / 邮箱 / 二维码全隐藏）；内部码需口令，输对后一次性解密全量联系方式。
- **纯离线生成**：只用 Node 标准库（`fs` / `path` / `crypto`），不需要 `npm install`，不启动浏览器，不执行模板里的任何脚本，实测 0.03–0.2 秒出文件。
- **自包含产物**：导出的名片是单文件 HTML，双击即用；内置 html2canvas，可一键「保存并复制图片」成整页长图，直接粘贴到聊天窗口。

## 2. 目录结构

```
team-card-builder/
├── SKILL.md                          # 技能说明书（工作流、口径、约束，给智能体读）
├── data/
│   └── team-data.json                # ★ 团队数据唯一真源：{ encCfg, seed }
├── assets/
│   ├── team-card-desk-template.html  # 名片台应用脚手架（含 __TEAM_ENC_CFG__ / __TEAM_SEED_ENC__ 占位）
│   └── team-card-desk.html           # 名片台构建产物（build-desk.js 生成，自包含可双击）
└── scripts/
    ├── lookup.js                     # 快速检索单位（直读 JSON，毫秒级）
    ├── export-card.js                # 离线导出名片 HTML（默认生成方式，不启浏览器）
    ├── build-desk.js                 # 把数据内联回模板，重建名片台
    ├── import-backup.js              # 把名片台导出的加密备份 JSON 写回数据真源
    └── serve.js                      # 极简静态服务器（仅供人工预览名片台）
```

## 3. 快速开始

环境要求：**Node.js 16+**（用到内置 WebCrypto），无需任何第三方依赖。

```bash
# 1) 检索单位是否收录（输出 JSON：hit + matches，或 hit=false + available）
node scripts/lookup.js "市教育局"
node scripts/lookup.js --list          # 列出全部收录单位

# 2) 导出名片（访客码 = 脱敏视图，免口令）
node scripts/export-card.js "市教育局" "访客码" "D:/out/团队名片_教育行业信息化服务团队_访客码.html"

# 3) 导出名片（内部码 = 需口令，解锁全量联系方式）
node scripts/export-card.js "市教育局" "LEAD-2026" "D:/out/团队名片_教育行业信息化服务团队_内部码.html"

# 4) 改完 data/team-data.json 后，重建名片台
node scripts/build-desk.js

# 5) 从名片台「导出备份」的 JSON 一键回写数据真源（先自动备份旧文件）
node scripts/import-backup.js "D:/download/team-backup.json" --rebuild

# 6) 仅需人工在浏览器预览名片台时
node scripts/serve.js ./assets 8788
```

`export-card.js` 会在 stdout 输出一行 JSON 自检信息：

```json
{"mode":"LEAD","team":"...","people":4,"cases":3,"plainTelInFile":4,"maskedInFile":0,"bytes":302113,"elapsedMs":86}
```

**自检口径**（不符即视为异常，不要交付）：

| 权限 | 期望 |
|---|---|
| 内部码 | `maskedInFile = 0` 且 `plainTelInFile > 0` |
| 访客码 | `plainTelInFile = 0` 且 `maskedInFile > 0` |

## 4. 加密与权限机制

- 联系方式等敏感字段以 **PBKDF2-SHA256 派生密钥 + AES-256-GCM** 加密存放，加密参数（`salt` / `iter`）与密文同存于 `data/team-data.json` 的 `encCfg` 中。
- **口令不在文件里明文出现**，由使用人在交互阶段提供（本仓库演示口令为 `LEAD-2026`，**正式使用请务必更换**）。
- 名片台默认身份为 **访客码（GUEST）**：免口令、脱敏视图，微信 / 邮箱 / 二维码隐藏。
- 切到 **内部码（LEAD）** 才会要求输入口令，解锁后全量视图与全量导出。
- 安全设计取舍：`export-card.js` 刻意**不执行模板脚本**（不引入 DOM 库、不做字符串转代码、不走 `eval` / `vm`），避免「模板一旦被替换即可在 Agent 进程里执行任意 JS」的工具链注入风险。

## 5. 数据维护约定

1. **只改 `data/team-data.json`**，不改 `assets/` 模板；改完跑 `scripts/build-desk.js` 重建名片台。
2. 新增 / 修改单位一律改 JSON：`seed` 数组里每个团队含 `unit`（单位）、`team`（团队名）、`cat` / `tags` / `bg` / `bu`（分类与标签）、`leads` / `dirs` / `mans` / `mgrs`（负责人 / 主管 / 客户经理 / 管理层）、`addr`（地址）、`intro`（团队介绍）、`cases`（案例）。
3. 人员条目中 `mn` 姓名、`mt` 脱敏号码为明文展示用，`x` 为真实号码密文，不可手写替换。
4. 名片台生成的产物、备份文件、临时目录已在 `.gitignore` 中排除，避免把业务数据误提交。

## 6. 常见问题

| 现象 | 原因与处理 |
|---|---|
| 报「团队数据不存在」 | `data/team-data.json` 缺失或结构不对，先确认数据真源存在 |
| 报「缺少数据占位标记」 | `assets/team-card-desk-template.html` 被改写，需用原始模板副本重建 |
| 内部码导出仍是脱敏 | 口令未解锁或口令错误，`export-card.js` 返回 `ok:false` 时需确认后重试 |
| 检索耗时过长 | 不要用浏览器 / 起服务做检索，一律用 `scripts/lookup.js` 直读 JSON |

## 7. 免责与使用边界

- 本技能包涉及**联系人姓名、加密后的联系电话、单位与团队信息**，仅适用于内部授权场景。
- **请勿将含真实业务数据的 `data/team-data.json` 公开传播或上传到公共仓库**；对外分享请使用脱敏示例数据或访客码视图。
- 演示口令 `LEAD-2026` 仅为功能演示，正式部署必须更换口令并重新加密数据。

---

## 许可

内部项目，未声明开源许可。如需公开复用，请先确认数据脱敏后再行发布。

> AI生成
