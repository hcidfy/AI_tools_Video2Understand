# Video2Understand — 视频链接 → 知识 JSON 流水线

输入一个 B站 / YouTube 视频链接，自动完成：

```
视频链接
  │
  ▼ ① 下载（snapwc.com）
Playwright 无头浏览器模拟真实操作：打开下载页 → 粘贴链接 → 提交 →
等待解析（~30s）→ 自动点击视频下载按钮 → 捕获 B站 CDN 媒体流 →
视频文件保存到 C:\Users\HCQ\Downloads（命名：<标题> - Original.mp4）
  │  snapwc 失败时自动回退 yt-dlp
  ▼ ② 文件检测
监听 Downloads：新媒体文件出现 + 大小连续稳定（忽略 .crdownload/.part 临时文件）
  ▼ ③ 转写（录咖 RecCloud API）
直接使用捕获的 B站 CDN 媒体 URL（无需重新上传；签名 URL 有效期 ~2h，即时使用）
speaker 模式（type=4 + speaker_recognition=1）→ 返回毫秒级时间戳分段
  │  失败时回退：本地 HTTP + cloudflared 隧道 → uguu 匿名上传
  ▼ ④ 存储（按时间戳）
storage/<标题>_<BV号>/ : transcript.srt / transcript.txt / segments.json /
                        reccloud_raw.json / meta.json
  ▼ ⑤ RAG 知识
knowledge.json — 按说话人合并段落 + ~600 字分片 + 100 字重叠，
                 每片含 id / 起止时间戳 / 说话人 / 文本 / token 估算
knowledge.md — 人/LLM 可读版
```

## 环境要求

- Windows + Node.js ≥ 24（原生运行 TypeScript，无需构建）
- 首次运行自动安装 Playwright 浏览器（约 170MB）；yt-dlp 已装则作为下载兜底

## 使用

### 一键启动（推荐）

双击 `Video2Understand.bat`（位于项目根目录），在弹出的窗口中粘贴视频链接并回车即可：
- 自动完成：下载 → 检测 → 录咖转写 → 时间戳文本 → RAG 知识库
- **成功后窗口自动关闭**；失败时窗口暂停显示错误，按任意键关闭

### 命令行

```bash
# 完整流程：输入 B站/YouTube 链接
node src/cli.ts "https://www.bilibili.com/video/BV1HA8K68EVB/"

# 不带参数则交互式输入链接
node src/cli.ts

# 跳过下载，转写 Downloads 里最新的媒体文件
node src/cli.ts --skip-download

# 跳过下载，指定文件
node src/cli.ts --skip-download --file="C:\Users\HCQ\Downloads\xxx.mp4"

# 其他选项
node src/cli.ts <链接> --lang=zh            # 指定音频语言
node src/cli.ts <链接> --no-speaker         # 关闭说话人/时间戳模式（纯文本）
node src/cli.ts <链接> --uploader=tunnel    # 强制指定公网URL回退方式
```

> 提示：命令行方式传参时，若链接包含 `&`（如 B 站的 `vd_source` 参数），请务必用双引号包裹整个链接。

## 配置（config.json）

| 键 | 说明 |
|---|---|
| `reccloud.apiKey` | 录咖 API key（可用环境变量 `RECCLOUD_API_KEY` 覆盖） |
| `reccloud.speakerRecognition` | 说话人识别（返回带时间戳的分段；true 时不带 content_type 参数，否则后端返回纯文本） |
| `snapwc.pageUrl` | snapwc 下载页 |
| `snapwc.useFallback` | snapwc 失败时自动用 yt-dlp 兜底 |
| `paths.downloadDir` | 视频下载目录（默认用户 Downloads） |
| `paths.storageDir` | 转写/知识输出目录 |
| `pipeline.pollIntervalMs` / `maxPollMinutes` | 录咖任务轮询参数 |

## 输出文件（storage/<slug>/）

- `transcript.srt` — 标准字幕（毫秒时间戳，含说话人）
- `transcript.txt` — `[mm:ss - mm:ss] (speaker) 文本`
- `segments.json` — 原始分段（start/end 毫秒 + text + speaker）
- `reccloud_raw.json` — 录咖接口原始返回（含 use_point 消耗）
- `meta.json` — 来源、标题、时长、语言等元数据
- `knowledge.json` — RAG 知识库（chunks 含 id/时间范围/说话人/文本/token 估算）
- `knowledge.md` — 可读版知识文档

## 说明

- 仅用于下载你有权保存的内容；尊重版权。
- 视频文件保留在 Downloads，不会被删除；转写消耗录咖 API 算粒（use_point 记录在 raw JSON 中）。
- 录咖的 B站 CDN 直链方案已验证可用；隧道/uguu 为自动回退路径。
