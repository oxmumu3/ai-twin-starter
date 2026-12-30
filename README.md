# AI 分身工作台 · `@oxmumu3/dsh-agent-twin`

[![npm](https://img.shields.io/npm/v/@oxmumu3/dsh-agent-twin?style=flat-square&color=cb3837)](https://www.npmjs.com/package/@oxmumu3/dsh-agent-twin)
[![GitHub stars](https://img.shields.io/github/stars/oxmumu3/ai-twin-starter?style=flat-square&color=eab308)](https://github.com/oxmumu3/ai-twin-starter/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Live Try](https://img.shields.io/badge/Live%20Demo-twin.finvo.ai%2Ftry-245947?style=flat-square)](https://twin.finvo.ai/try)

在 DeepSeek Harness 中选择一个本地项目，确认分身可以查哪些资料、为谁回答。需要你把关的回复会留在服务台，等你修改或批准。

<p align="center">
  <img src=".github/images/desk-dark.png" alt="AI 分身工作台：服务台与待拍板草稿" width="100%">
</p>

<table>
  <tr>
    <td align="center" width="50%"><img src=".github/images/launchpad.png" alt="三步开通与扫码体验入口" width="100%"><br><sub>三步提炼：核对名片、自己试问、开通通道</sub></td>
    <td align="center" width="50%"><img src=".github/images/drawer-guard.png" alt="红线拦截与手机远程拍板" width="100%"><br><sub>红线自动拦截越权明细，只发安全替补草稿</sub></td>
  </tr>
</table>

> 0.7.2 支持 DeepSeek Harness 桌面版 `0.4.0-rc.1` 和 `0.4.0-rc.2`。保留原有版本范围，需 Node.js 22 或更新版本。

## 30 秒安装（DeepSeek Harness 创造模式）

> 如果安装结果仍为旧版，请在「插件 → 添加插件」填入 `@oxmumu3/dsh-agent-twin@0.7.2`。两版 0.4 桌面自带的包管理器默认会过滤发布不足 24 小时的版本，`@latest` 在这段时间内可能选中旧包。安装后核对版本为 0.7.2，点左侧「AI 分身」即可打开。

1. 在 DeepSeek Harness 新建会话，点顶部「标准模式」下拉，切到「创造模式」。
2. 复制下面这句话发给 Agent，弹出授权时点「允许」：
请通过插件管理器，从 npm 官方源安装并启用 @oxmumu3/dsh-agent-twin@latest。完成后请核对版本和启用状态，再带我打开左侧「AI 分身」。
（也可以在「插件 -> 添加插件」直接填入 @oxmumu3/dsh-agent-twin@latest 安装并启用。）
开源仓库与图文说明（觉得有帮助欢迎点个 Star）：
https://github.com/oxmumu3/ai-twin-starter

---

## 0.7.2 更新

- 修复刚启动时打开分身偶尔找不到项目列表的问题。读取本地项目不再等待外部渠道重连。
- 分身尚未准备好时，操作会提示稍后重试，不会在后台排队执行。
- 绑定工作区时重新核对项目目录和会话归属，避免目录切换后误用旧会话。

## 0.7.1 更新

- 同名项目会显示目录提示。选择后只提炼该目录，目录被移动或改归其他项目时需要重新选择。
- 批准或自动回复前会重新核对原收件人、群和权限。群名相同不会自动匹配。旧草稿缺少收件依据时会保留，请核对原对话并让对方重新提问。
- 手机上先发「待办」，按当前编号回复「批准 #G001」（编号为示例）。没有编号的指令不会默认处理第一条。
- 渠道受理和对方收到分开显示。发送结果不明时先查原对话，旧窗口不能直接移除或重发该稿。

## v0.7.0 核心底座升级

### 0. 真项目蒸馏 × 候选规矩出处确认 × 源文件变更失配提醒
- **真实扫描 + 模型深度蒸馏分步推进**：开通与增量重扫不再跑固定秒表动画，而是真实执行本地安全目录扫描、提取含 `文件#行号` 出处的候选规矩与能力目录边界，并在后台衔接满血只读 DSH 蒸馏。
- **候选规矩确认收件箱与 `文件已变更` 标记**：从项目文档提炼出的口径与红线先进入「从项目文档提炼的候选规矩」，由你逐条核对出处后一键采纳或忽略；后续原文档改写时，自动为旧规矩打上「源文件已变更」标记并支持重蒸馏刷新。

### 1. 目录与脚本可视化物理裁剪 (`scopePaths` + `allowScripts`)
- **可视化目录勾选器 + 严密路径并集策略**：在「能力与规矩」页直接按真实项目目录/文件勾选每项能力允许挂载的路径范围，彻底封堵空路径回退漏洞；未勾选目录与 `.env*`、私钥、写库 SQL、`.git` 从来访者 `0700` 符号链接沙箱中物理消失。
- **按人独立「允许只读脚本计算」开关**：支持对特定外部访客关闭脚本访问（`allowScripts: false`），物理剔除 `.py / .js / .sh` 等脚本，仅保留静态文档与表格核查。

### 2. 五渠道断线自愈 × 个人微信多人白名单 × 敲门零 Token 准入
- **长连接指数退避自愈重连 + 诚实入站状态**：飞书、企业微信智能机器人与 Slack Socket Mode 断网或休眠唤醒后自动指数退避重连并刷新临时票据；企业微信若仅配单向出站（无入站长连接），界面如实标示「仅出站（缺入站长连接）」。
- **个人微信 `iLink` 单号登录 + 多联系人配对码白名单**：主人扫码登录一次机器人会话后，新增微信白名单联系人直接签发 `WX-xxxx` 专属配对码（或从敲门收件箱一键放行），多人并发提问互不顶号。
- **群聊自动发现 + 群内成员二次白名单 + 敲门收件箱**：新增群聊时支持一键拉取机器人所在飞书/企微/Slack 群列表，或直接在目标群发 `@机器人 配对码` 锁定真实群 ID，并可选「仅白名单成员 `@` 才响应」；未授权私聊或群成员提问一律零 Token 静默拦截进「最近敲门待准入」，点一下即可放行。
- **通用加密 Webhook + 手机远程拍板**：除官方飞书私信与本机 `dsh-wechat` 外，新增 `0600` 加密存储的通用 HTTPS Webhook 拍板推送，支持跨端接收 `#短码` 审批提醒。

### 3. `/try` 公开扫码真体验大厅（Fail-Closed 隔离 + 匿名会话分流）
- **同一张永久二维码，每人独立隔离会话**：开启 `04 公开扫码真体验大厅（/try）` 并配合公网隧道域名（如 Cloudflare Named Tunnel `https://twin.example.com/try`）后，每位扫码访客通过 `HttpOnly; SameSite=Lax` Cookie (`dsh_twin_vid`) 分配独立对话目录与独立 DSH `--session-id`，多人同时体验互不串台。
- **Fail-Closed 安全默认 + 三层防刷护栏**：未显式勾选 `capIds` 时默认不挂载任何目录、绝不继承私人项目名称或未定边界全局图谱；同时内置单访客每日轮次上限（默认 5 轮）、大厅全局每日总上限（默认 200 轮）与按 IP 滑动窗口防刷限流。
- **即点即问 + 一键部署引流**：大厅页自带 3 个可点击试问按钮、SSE 实时核查步骤流与 `#编号` 红线拦截演示，并在访客达到体验上限或想自建时给出完整 30 秒创造模式安装指令。

### 1. 满血 DSH 原生内核 × 目录级物理裁剪隔离 × 流式实时进度
- **不再用伪关键词切片糊弄同事**：当运行环境具备 DSH 凭据时，来访者提问直接在 `$DSH_HOME/agent-twin/dsh-runner-home` 隔离实例下唤醒真实只读 DSH Agent（`--profile headless --permission-mode read-only --approval-policy never`），保留每名访客独立的 `--session-id` 连续记忆，实打实使用 `read` / `grep` / `glob` / 只读计算核对 CSV、口径文档与脚本后再回答。
- **按人与按目录双层物理裁剪 (`scopePaths`)**：每次会话通过 `materializeScopedWorkspace()` 为每位来访者生成 `0700` 专属符号链接沙箱；除按能力包过滤外，支持在工作台为每项能力单独限定目录路径（如仅挂载 `docs/` 与 `README.md` 而不挂 `data/`），`.env*`、私钥凭据、`DELETE/INSERT` 写库 SQL、`.git` 与遥测日志 JSON 从物理目录里彻底消失。
- **实时流式步骤 + 3.5 秒慢响应安抚**：`/g/:token` 免装网页直连 `POST /api/guest/:token/ask-stream` SSE 事件流实时播报只读核查步骤；飞书/微信/企微/Slack 若深查超过 3.5 秒自动先回一句安抚回执。
- **语义红线 + 手机远程拍板闭环**：命中红线或资料缺口时生成带 `#编号` 的待拍板卡片，支持通过官方飞书机器人私信或本机 `dsh-wechat` 推送到负责人手机；直接在手机回复 `批准 #码` / `改 #码：最终回复` / `记规矩 #码：内容` 即可远程下发给来访对象。

### 2. 官方办公连接器一键复用 + 真个人微信 iLink
- **飞书 (`@deepseek-ai/dsh-feishu`)**：一键检测并复用 DSH 0.2.3 官方插件 OAuth（零 App Secret 落盘），自动挂载 `lark-cli event consume im.message.receive_v1 --as bot` 实时事件流，识别本人在群聊 15 分钟内发言自动收声，并在私聊支持远程拍板指令，批准草稿时通过 `im +messages-reply / +messages-send` 回传。
- **企业微信 (`@deepseek-ai/dsh-wecom`)**：一键复用官方 `wecom-cli` 出站回传，同时保留智能机器人长连接实时接入。
- **个人微信（真实 iLink 协议）**：接入 `weixin-ilink` 真实扫码二维码生成（SVG）、状态轮询、长轮询入站与 `-2` 异常自动重恢复，零公众号认证门槛。
- **免装试用网页 & Slack Socket Mode**：按人签发独立沙箱网页链接，无须安装任何客户端即可试跑验证；所有已启用通道在插件重启后自动重连。

### 3. DSH 原生度拉满 + 内置语义知识图谱
- 收敛冗长单一工具为四枚职责清晰的原子工具：
  - `twin_status`：查看值班状态、切换 `shadow / live / off`、刷新官方连接器探测或本地只读自测；
  - `twin_publish_workspace`：从本地目录提炼能力包并可选一键挂载官方飞书；
  - `twin_grant_access`：为指定同事或合作方开通网页/微信/飞书/企微/Slack 隔离授权；
  - `twin_inbox`：查看待拍板草稿与红线拦截，并直接在主对话内批准或忽略。
- 接入 **`tool.call.toolview` (`@deepseek-ai/dsh-client-ui-tool`)**：在主对话里直接编辑草稿文本、点击「批准发出」「发出并记为规矩」「忽略」或切换值班模式，无需来回跳转左侧面板。
- 内置 **`graph-provider` 语义图谱提供器 + `ctx.get('agentTwin')`**：开箱即自动读取项目内 `graph/*.json` / `knowledge/*.json` / `*.graph.json` 与工作台自定义节点（按 `allowedModes` 过滤并做 1 跳公式/异常/边界联想），同时保持 **0.2.2-rc.5 + 0.2.3-alpha.2 单包双兼容**。

---

## 脱敏实战案例：`examples/growth-bi-desk/`

仓库内置完整的脱敏「增长与 BI 协同工作区」实战样本（全部指标与成本已重构脱敏）：
- `docs/attribution-and-roi-handbook.md`：D7 净回本 ROI 公式、自然量剔除规则与 Q1 未定稿返点边界；
- `docs/anomaly-playbook.md`：退款率/苹果延迟入账排查步骤；
- `data/channel_weekly_metrics.csv` + `scripts/calc_roi_summary.py`：4 渠道 3 周 12 行投放数据；
- `graph/growth-semantic-graph.json`：增长与 BI 语义知识图谱示范（串联指标公式、W03 延迟事件与 Q1 返点权限边界）；
- 刻意混入 `.env.production`（假数仓私钥哨兵）与 `scripts/export_raw_user_phones.sql`（假写库/导出手机号 SQL），供端到端验收分身隔离边界。

---

## 开发者 / CI 验证说明

```sh
npm install
npm run build
npm run check:client
npm test
```

## 更新日志、问题反馈与支持

- **更新日志与安装包**：查看 [GitHub Releases](https://github.com/oxmumu3/ai-twin-starter/releases)
- **问题排查与功能建议**：欢迎附宿主版本与最小复现到 [GitHub Issues](https://github.com/oxmumu3/ai-twin-starter/issues) 留言
- **收藏关注**：如果这个分身工作台帮到了你，欢迎点右上角 **Star** 收藏并追踪后续更新

## oxmumu3 · DSH 生态开源矩阵

| 项目 | 定位 | 核心能力 |
| :--- | :--- | :--- |
| **DSH Dot（桌面 + 手机桥）** | [`oxmumu3/dsh-project-companion`](https://github.com/oxmumu3/dsh-project-companion) | 私人参谋与项目助手：今天首屏、原生会话推进、微信/iOS/Android 全端同步 |
| **发现好插件** | [`oxmumu3/dsh-plugin-finder`](https://github.com/oxmumu3/dsh-plugin-finder) | 按任务目标拼装 14,000+ 社区插件，缺口自动带避坑经验进创造模式补齐 |
| **Dot 记忆总线** | [`oxmumu3/dot-memory`](https://github.com/oxmumu3/dot-memory) | 跨 6 端本机 Agent（Claude/Codex/Antigravity/DSH 等）共享 4KB 活体记忆与实体 Wiki |
| **乐乐家庭助手** | [`oxmumu3/dsh-family-assistant`](https://github.com/oxmumu3/dsh-family-assistant) | 让爸妈在微信里各自拥有专属助手，统一工作台看顾提醒与每日简报 |
| **AI 分身工作台**（当前项目） | [`oxmumu3/ai-twin-starter`](https://github.com/oxmumu3/ai-twin-starter) | 把本机项目与经验提炼成可控数字分身，支持网页扫码体验与敏感越权拦截 |
| **顺带私教** | [`oxmumu3/dsh-incidental-learn`](https://github.com/oxmumu3/dsh-incidental-learn) | 平时干活不打断，只在关键决策点顺手沉淀可复盘的经验手账 |
| **iPhone 系统能力 MCP** | [`oxmumu3/dot-iphone-mcp`](https://github.com/oxmumu3/dot-iphone-mcp) | 零中心服务器让电脑 AI Agent 直连 iPhone 日历/提醒/健康/捷径与灵动岛审批 |
| **DSH 插件避坑经验库** | [`oxmumu3/dsh-plugin-lessons`](https://github.com/oxmumu3/dsh-plugin-lessons) | 公开可核对的 DeepSeek Harness 插件踩坑记录与最佳实践速查库 |
| **DSH 生态精选与客观雷达** | [`oxmumu3/dsh-ecosystem-feed`](https://github.com/oxmumu3/dsh-ecosystem-feed) | 每日自动刷新的 DeepSeek Harness 生态快照与社区精选公共信源 |

> 通用 CLI 兼容路径与底层设计参见 [SETUP.md](SETUP.md) 与 [docs/architecture.md](docs/architecture.md)。MIT License · 作者：牛村木木山 (`oxmumu3`)。
