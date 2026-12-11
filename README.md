# Audio Workbench

本地长音频极速转录与通义千问 AI 结构化总结工作台（**零前端构建依赖、零 Python 第三方库依赖**，直接基于 macOS 系统自带 Python 3 运行）。

---

## 一、 项目启动与访问地址

### 1. 启动命令

**方式一：终端命令启动（推荐）**
```bash
cd audio-workbench

# 启动服务并自动打开默认浏览器
python3 server.py --open

# 仅启动后台服务（不自动弹浏览器）
python3 server.py

# 可选：指定自定义端口（默认 8765，若端口被占用会自动向后顺延）
python3 server.py --port 8765
```

**方式二：macOS 双击启动**
在 Finder 中直接双击项目根目录下的 `start.command`，即可自动启动本地服务并在浏览器打开页面。

### 2. 网页访问地址
- **默认本地地址**：`http://127.0.0.1:8765`

---

## 二、 API Key（`sk-...`）配置与存储位置

- **存储位置**：在网页右上角弹窗输入的 `DASHSCOPE_API_KEY`（`sk-...`），由本地后端服务直接写入项目根目录下的隐藏文件：
  ```text
  ./.env
  ```
- **安全机制**：
  1. **不落入浏览器存储**：密钥**不会**保存在浏览器的 `localStorage`、`sessionStorage`、`Cookie` 或前端静态源码中；前端刷新时仅从 `/api/config` 获取脱敏掩码（如 `sk-xx****xxxx`）。
  2. **Git 忽略保护**：`.env` 已配置在 `.gitignore` 中，不会被意外提交到代码仓库。
  3. **手动查看/清理**：可直接用编辑器打开或删除项目根目录下的 `.env` 文件进行修改或彻底清除。

---

## 三、 使用到的外部接口与模型能力

本项目**仅连接阿里云百炼（Model Studio / DashScope）官方接口**，无任何其他第三方外部请求。

默认地域节点为 `https://dashscope.aliyuncs.com`（中国大陆·北京），可在页面右上角切换为国际节点 `https://dashscope-intl.aliyuncs.com`（新加坡）。

### 1. 计费模型推理能力（处理单段音频共调用 2 次）

| 能力模块 | 模型名称 | 外部接口路径 | 单次任务调用次数 | 用途与返回能力 | 官方按量参考单价（北京节点） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **录音文件语音识别 (ASR)** | `paraformer-v2` | `POST /api/v1/services/audio/asr/transcription` | **1 次**（整段音频单次异步提交） | 长音频转文字、说话人分离（`diarization_enabled`）、句子级毫秒时间戳，并通过任务 `usage.duration` 返回精确计费秒数 | `¥0.00008 / 秒`<br>*(约 ¥0.288 / 小时)* |
| **AI 结构化总结 (LLM)** | `qwen-plus` *(默认)*<br>可选 `qwen-max` / `qwen-turbo` | `POST /compatible-mode/v1/chat/completions` | **1 次**（若设为“仅转录”则为 0 次；每点一次“重新总结”调用 1 次） | 基于整篇带时间戳逐字稿进行 SSE 流式 Markdown 总结，开启 `stream_options.include_usage` 同步返回精确输入/输出 Token 数 | `qwen-plus` (≤128K)：输入 `¥0.0008/千Tokens` · 输出 `¥0.0020/千Tokens`<br>`qwen-max` (≤32K)：输入 `¥0.0024/千Tokens` · 输出 `¥0.0096/千Tokens`<br>`qwen-turbo` (≤128K)：输入 `¥0.0003/千Tokens` · 输出 `¥0.0006/千Tokens` |

### 2. 配套免费辅助接口（不收模型费、不扣 Token）

在执行上述 1 次 `paraformer-v2` 异步语音转写期间，本地服务会自动调用以下百炼配套接口完成文件传输与结果拉取：
1. **获取临时上传凭证**：`GET /api/v1/uploads?action=getPolicy&model=paraformer-v2`（申请百炼官方免费 48 小时临时存储策略）
2. **上传音频至临时存储**：`POST <upload_host>`（流式上传音频文件至百炼临时 OSS，48 小时后云端自动销毁，无需自备阿里云 OSS）
3. **轮询异步任务进度**：`GET /api/v1/tasks/{task_id}`（每 2 秒查询任务状态 `PENDING` → `RUNNING` → `SUCCEEDED`）
4. **拉取结构化转写结果**：`GET <transcription_url>`（下载转写生成的句子级时间戳与说话人 JSON 至本地历史转录）

---

## 四、 目录结构与本地数据存储

```text
audio-workbench/
├── server.py          # 本地多线程 HTTP 服务 & 百炼 API 转发网关
├── start.command      # macOS 双击快捷启动脚本
├── .env               # 本地保存的 DASHSCOPE_API_KEY 与地域配置（自动生成，已被 Git 忽略）
├── .env.example       # 环境变量配置模板
├── history/           # 本地历史转录（保存已完成的逐字稿、AI 总结与费用明细 JSON，永不自动删除）
├── tmp/               # 上传过程中的临时音频流中转目录（上传结束后自动清理）
└── static/            # 纯静态前端工作台代码（index.html / styles.css / app.js）
```

## 五、 核心功能一览
- **零等待本地播放**：选择 `.m4a` / `.mp3` / `.wav` 等文件后直接走浏览器本地内存播放，支持 `0.75x ~ 2.0x` 倍速、点字跳音、随音自动高亮滚动。
- **说话人全局重命名**：点击说话人标签可批量改为真实姓名，修改后点击「重新总结」即可按真实姓名输出纪要与待办责任人（无需重新转写音频）。
- **实时费用与单价双行展示**：操作完成后自动按百炼返回的官方 `usage`（秒数 + 输入/输出 Token）展示本次预估费用与生效阶梯单价。
- **多格式导出**：支持一键复制或下载逐字稿 `.txt`、字幕 `.srt`、单独 AI 总结 `.md` 以及「总结 + 逐字稿合集」`.md`。
