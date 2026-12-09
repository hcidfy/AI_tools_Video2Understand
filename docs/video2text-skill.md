# video2text skill（v3.1）—— B 站视频转文字 / 知识库，一条命令跑完

> 本文件说明的是**当前版本的 video2text skill**（`~/.agents/skills/video2text/`），它是本仓库原版 `Video2Understand` 项目经 v1 → v2.0 → v3.0 → v3.1 演进后的产物，已**自包含、不再依赖本仓库的代码**（本仓库仅作为 token 首次登录与缺库时的回退）。

---

## 一、一句话定位

输入一个视频（或一整个系列），**一次调用、零后续干预**，自动完成：下载音轨 → 录咖转写 → 落盘五件套 → 构建 RAG 知识库 → 产出「提炼」提示词包。

```
node --experimental-strip-types "...\v2t-all.ts" "<BV号|链接|合集|清单txt|UP主>"
```

---

## 二、整体原理

### 2.1 分层架构（三层，全部自包含）

```
video2text/
├── SKILL.md                 入口说明书（front-matter 是注册元数据，不能丢）
├── CHANGELOG.md / references/{auto,pipeline,config,logs}.md
└── scripts/
    ├── v2t-all.ts   【编排层】输入判定 + 规模裁决 + 并发批量 + 知识库 + 提示词包
    ├── v2t.ts       【单集引擎】下载 → 转写 → 落盘 → 五件套 → 日志
    ├── lib/         【依赖库】reccloud-api / storage / log / types / oss（5 个文件）
    ├── node_modules/  自带 ali-oss（唯一第三方包，约 10MB）
    └── package.json   必须 "type":"module"
```

**分工**：编排器 `v2t-all.ts` 不做下载/转写，而是 **spawn 复用** `v2t.ts`（单集逻辑已稳定，重写风险高；代价只是每集多一次 node 启动约 0.3s）。

### 2.2 一条命令的完整链路

```
① classifyInput      输入五形态自动判定：video / season(合集) / list(清单) / up(UP主) / manual
② decideFromView     规模裁决（纯函数，可 --self-test 离线校验）：
                         --single 恒 1 集
                         多 P      默认全展开（--p 指定单 P）
                         属专栏    有 --season 展开整栏，否则只做 1 集 + 打印提示
③ buildPlan          成本闸门：Σ max(1, round(时长/60)) > --max-cun 则停并给放行参数
④ runPool            并发池（--concurrency，默认 3）逐集 spawn v2t.ts
                         已存在 07 → 跳过（0 算粒）；失败 → 从日志捞 taskId 用 --reuse-task 补跑
⑤ inspect            ASR 体检：1 段且汉字<30 → ASR_SUSPECT（纯音乐/无人声），不算成功
⑥ buildKb            组装 _kb/ 知识库（index / chunks / status / stats / _prompts）
⑦ writePromptPack    产出三份写死硬约束的提炼提示词（时间锚/零编造/ASR纠错/⚠存疑/观点隔离）
⑧ 汇报 + JSON 摘要
```

### 2.3 单集引擎 `v2t.ts` 内部流水线（无任何子进程）

```
resolve(B站 view) → pick-audio(playurl fnval=4048, 取 dash.audio 最大带宽)
→ download(Node fetch + Referer) → transcribe(录咖纯 HTTP: OSS 分片上传→建档→轮询)
→ store(_work/<BVID>/transcript/*) → deliver(<BVID>/ 五件套) → log(_logs/)
```

### 2.4 五件套交付

| 文件 | 内容 | 判定 |
|---|---|---|
| `01-文字稿-带时间戳.txt` | 逐段原稿 `[mm:ss - mm:ss]` | 证据链，争议回查 |
| `segments.json` | 毫秒分段 | 时间锚真源 |
| `07-精炼笔记.md` | 按时间切章 + 子句打分抽原句 | 人查看 |
| `08-速查手册.md` | 操作句/风险句/章节导航 | 操作时查 |
| `09-RAG分片.json` | 零重叠分片带时间锚 | 喂知识库 |

### 2.5 关键设计取舍

- **机械笔记 vs LLM 精炼的人机分工**：脚本 `07/08` 只做「切章 + 打分抽原句 + 去语气词」（压缩 50–65%），**不做语义概括**；要 ≤40% 精炼版由 agent 改写后 `--rag-only` 重建 `09`。这是设计，不是缺陷。
- **零审批**：只写 `<out>`（默认工作区 `video2text/`），全程不触发沙箱。
- **懒加载 `ali-oss`**：顶部不静态 import，缺包只影响「上传」那一步，`--plan`/`--self-test`/`--kb-only` 照常，并打印 `npm i ali-oss`。
- **0 算粒复用链**：`--plan` / `--reuse-task` / `--rag-only` / `--kb-only` / `--self-test` 均 0 算粒；失败能从日志捞 `taskId` 0 算粒补跑。
- **登录 token 不背进 skill**：登录脚本依赖 playwright（数百 MB），属一次性操作，故 skill 只留三条取 token 的路径。

---

## 三、使用方法

### 3.1 前置条件

- Node.js ≥ 22（用 `--experimental-strip-types` 原生跑 TS；实测 Node 24 通过）
- 录咖 token（见 3.4，只拿一次）

### 3.2 命令

```powershell
# ① 单个视频
node --experimental-strip-types "...\v2t-all.ts" "https://www.bilibili.com/video/BV1Qfg56sEfb"

# ② 一整个专栏（任一集 BV + --season），并发 4
node --experimental-strip-types "...\v2t-all.ts" BV15BnB6WELn --season --concurrency 4

# ③ 先探规模（0 算粒）
node --experimental-strip-types "...\v2t-all.ts" BV15BnB6WELn --season --plan

# ④ 只重建知识库（转写完成后改过产物）
node --experimental-strip-types "...\v2t-all.ts" BV15BnB6WELn --kb-only
```

**关键参数**

| 参数 | 作用 |
|---|---|
| `--plan` | 只打印计划与预估算粒，不下载不转写（0 算粒） |
| `--concurrency 3` | 并发集数（实测 4~5 可行，>8 易被录咖限流） |
| `--limit 10` | 本次最多做 10 集（分批推进） |
| `--max-cun 1500` | **成本闸门**：预估超此值即停并给放行参数 |
| `--season` / `--single` / `--p 2` | 规模裁决的显式覆盖 |
| `--retries 2` | 失败重试；能用 taskId 则 0 算粒复用 |
| `--force` | 忽略已有产物全部重跑 |
| `--self-test` | 离线自检裁决逻辑（不联网不花钱） |
| `--json` | 结尾一行机器可读摘要 |

**退出码**：`0` 全成 / `2` 参数或环境 / `7` 部分失败 / `8` 撞成本闸门 / `9` 全失败。部分失败**重跑同一条命令**即可（已完成的跳过）。

### 3.3 产物结构

```
<out>\<BVID>\            每集交付：01-文字稿 / segments.json / 07-精炼笔记 / 08-速查手册 / 09-RAG分片
<out>\_kb\               知识库：index.md / chunks-原话.jsonl / chunks-精炼.jsonl / stats.json / status.json / _prompts\
<out>\_work\<BVID>\      音轨 + 原始转写（--no-keep-audio 可删音轨）
<out>\_logs\             逐集 run-*.log / index.jsonl / last-error.json
```

### 3.4 录咖 token（一次性，只为了拿凭据）

token 存 `~/.video2understand/reccloud-token.json`，**不在项目里**。三条路任选：

```powershell
# ① 本仓库还在：扫码登录 + 导出
cd D:\basic_use\Video2Understand
node --experimental-strip-types src/login-reccloud.ts
node --experimental-strip-types src/export-reccloud-token.ts

# ② 从别的机器/备份拷 reccloud-token.json 到 ~\.video2understand\
# ③ token 在别处：设 VIDEO2TEXT_TOKEN_FILE=<token.json 完整路径>
```

---

## 四、限制

1. **平台**：只支持 B 站；YouTube 需 `--file=` 旁路（本地音视频文件）。
2. **付费/会员/登录墙**：`playurl` 无 `dash.audio` 时无法取音轨。
3. **UP主全量拉取**：本机无登录 cookie 时空间接口返回 `-352` 风控；已降级为「报错 + 三条替代路径」，不要指望稳定。**推荐用「任一集 BV + `--season`」**（走 `view.ugc_season`，无需登录，实测可靠）。
4. **`/list/` 纯 sid 展开**：依赖风控接口，不稳定；同样推荐 `--season`。
5. **章节数上限 12**：超长视频（>6 小时）会挤压章节粒度。
6. **转写语言默认中文**：英文/日文需 `--lang`。
7. **单文件上限**：≤ 4GB、时长 ≤ 5 小时（录咖侧约束）。
8. **计费**：1 算粒/分钟；`--plan` / `--reuse-task` / `--rag-only` / `--kb-only` / `--self-test` 0 算粒。
9. **ASR 可疑**：纯音乐/无人声视频会被判 `ASR_SUSPECT`（1 段且汉字 <30），不算成功；别硬转。
10. **网络风控（本机环境）**：经美国代理出口访问 B 站 API 时，`view` 接口可能返回 HTTP 412；请求头补 `buvid3` cookie 可绕过（已内置进 `BILI_HEADERS`）。
11. **未覆盖**：UP主全量拉取的成功路径（本机无 cookie 无法验证）、`/list/` 纯 sid 展开。

---

## 五、与本仓库（原 Video2Understand）的关系

| | 原项目 v1（本仓库） | 当前 skill v3.1 |
|---|---|---|
| 下载 | snapwc → Playwright → 易 `spawn EPERM` | B 站官方接口 + Node fetch（无浏览器无子进程） |
| 落盘 | 项目 `storage\`（工作区外，易 EPERM） | `<out>\`（默认工作区，零审批） |
| 批量 | agent 手写 ps1 + Start-Process | 内置并发池 + 断点续跑 + 成本闸门 |
| 知识库 | 另跑 `rag-rebuild.mjs` | 内置 `_kb\` + 提炼提示词包 |
| 依赖 | 本仓库代码 | **自包含**（自带 lib + node_modules），本仓库仅作 token 回退 |

> 上游仓库：<https://github.com/hcidfy/AI_tools_Video2Understand>；skill 本体目录：`C:\Users\HCQ\.agents\skills\video2text\`。
