# llm-team-proxy-switcher

[English](README_EN.md) | **中文**

## 📌 项目简介

**llm-team-proxy-switcher** 是一个部署在团队内网的轻量级 LLM API 代理，解决 AI 编程工具（Claude Code、Codex 等）在使用第三方 API 时频繁遇到限流报错的问题。

你只需要在团队服务器上运行这个代理，所有成员的 CLI 工具指向它，即可自动获得**多 Key 轮询 + 多模型切换 + 限流自动恢复**的能力。

> Just kill **"API Error: Request rejected (429) · usage allocated quota exceeded. please try again later."**

## 🔥 解决什么问题？

| 痛点 | 本项目的解决方案 |
|------|----------------|
| ❌ 单个 API Key 频繁触发 429 限流 / 524 超时 / 529 服务繁忙 | ✅ 多个 Key 自动轮询，叠加团队配额 |
| ❌ 限流后直接报错，中断工作流 | ✅ 自动切换到备用 Key / 备用模型，无感切换 |
| ❌ 团队成员各自部署代理，维护成本高 | ✅ 一台服务器部署，全团队共享 |
| ❌ 不同成员用不同 Provider / 不同模型 | ✅ 每个 Provider 独立配置 base-url、key、模型列表 |
| ❌ 限流恢复后需要手动切回主模型 | ✅ 冷却到期自动恢复首选配置 |
| ❌ 需要安装额外依赖或复杂环境 | ✅ 核心代理零依赖，`node proxy.js` 即可运行（可选统计功能需 SQLite 依赖） |
| ❌ 配置修改后需要重启服务 | ✅ config.json 热更新，保存即生效 |

不想用CC Switch，那么现在，这个工具选择应该算不错！
<div align="center">

### 🌟 如果这个项目对你有帮助，请 Star ⭐ 支持一下！您的支持是我持续更新的动力！thx！

</div>


## ✨ 核心特性

- **二维轮询矩阵** — Provider × Model 组合自动轮询，一个维度耗尽自动切换另一个维度
- **团队配额叠加** — N 个成员的 API Key = N 倍可用配额，最大化利用 Coding Plan 套餐
- **独立冷却追踪** — 每个 (Provider, Model) 组合独立追踪限流状态，互不影响
- **智能冷却恢复** — 优先采用上游返回的恢复时间，重复限流自动延长冷却，到期自动切回首选配置
- **无感切换不中断** — 即使全部 Key 都被限流，代理也会保持连接等待恢复，而不是把错误抛给客户端中断任务
- **透明代理** — 不修改客户端任何配置，仅需改一个环境变量 `*_BASE_URL`
- **多 CLI 兼容** — 支持 Claude Code、Codex、Cursor 等任何 OpenAI / Anthropic 兼容客户端
- **Responses API 转换** — 自动将 Codex 的 Responses API 转换为 Chat Completions，兼容所有 upstream provider
- **401 智能重试** — API Key 失效时自动重试 5 次，确认失效后切换到下一个 Key
- **Web UI 管理** — 内置主页（实时状态）+ 配置编辑器（JSON 编辑 + 校验 + 保存）+ CLI 配置指南
- **认证格式兼容** — 同时支持 `Authorization: Bearer` 和 `x-api-key`，自动检测并替换
- **流式响应支持** — 完整支持 SSE streaming，不影响打字体验
- **请求统计面板** — 内置 SQLite 统计，按日 / IP / Key / 模型统计请求量与错误量，可视化仪表盘（`/stats.html`）
- **错误日志归档** — 请求报错自动写入独立错误日志 `log/error-YYYYMMDD.log`（按天归档），便于事后排查
- **核心零依赖** — 代理转发本身只用 Node.js 内置模块；可选统计功能需 `sql.js`（`start.sh` 会自动 `npm install`）


## 🎯 为什么需要这个工具？

市面上的 LLM 代理工具大多面向 **Token 计费**的通用场景，功能全面但配置复杂——需要数据库、Docker、管理后台，部署门槛高。

**本工具专为 Coding Plan 套餐用户定制。** 如果你和团队成员各自购买了 Claude Code / Codex 的 Coding Plan 套餐，每人有独立的 API Key 和配额，那么你们需要的不是一个功能臃肿的 LLM 网关，而是一个**足够简单、足够轻量、能叠加团队配额的限流切换代理**。

这正是本项目要做的事：**一个 JSON 配置文件 + 一个 JS 文件 + 一条启动命令**，即可让整个团队共享所有成员的 Coding Plan 配额，429 限流 / 524 超时 / 529 服务繁忙 / 401 认证失败时自动无缝切换。

> 💡 **一句话优势：** 核心零依赖、单文件、秒级部署，不做 Token 计费，只做 Plan 套餐的配额叠加和限流切换——用最少的代码解决最痛的问题。

与同类工具相比，本项目的核心差异：

| 维度 | 通用 LLM 代理工具 | 本项目 |
|------|------------------|--------|
| 定位 | Token 计费 / 通用 LLM 网关 | **Coding Plan 套餐限流切换** |
| 依赖 | 数据库 + 框架 + Docker | **核心零依赖，`node proxy.js` 即可（统计功能可选装 SQLite）** |
| 部署 | 分钟级，需配置 DB / 后台 | **秒级，一个 JSON 配置搞定** |
| 团队管理 | 用户 / 角色 / 令牌 / 账单 | **不需要——团队成员直接用** |
| 学习成本 | 高（概念多、文档厚） | **极低（看 README 5 分钟上手）** |


## 🛠️ 支持的工具

| 工具 | 状态 | 说明 |
|------|------|------|
| **Claude Code** | ✅ 已支持 | 完整支持，已验证 |
| **Codex (OpenAI)** | ✅ 已支持 | Responses API 自动转换为 Chat Completions，兼容所有 provider |
| **Cursor** | 🔜 计划中 | 原理相同，待验证 |
| **OpenClaw** | ✅ 已支持 | 自动剥离 provider 前缀（如 bailian/qwen3.7-plus）|
| **WorkBuddy** | ✅ 已支持 | OpenAI 格式，自动路由到 openai-base-url |
| 其他 OpenAI / Anthropic 兼容 CLI | ✅ 已支持 | 任何支持自定义 API Base URL 的客户端均可使用 |

## 工作原理

### 架构概览

![架构概览](.assets/workflow.png)

### Claude Code 需要改哪些配置？

Claude Code 只需要修改 **3 个环境变量**（都指向代理，不涉及真实 API 信息）：

```json
{
  "ANTHROPIC_BASE_URL": "http://proxy:9982",
  "ANTHROPIC_API_KEY": "dummy",
  "ANTHROPIC_MODEL": "qwen3.7-plus"
}
```

| 变量 | 值 | 说明 |
|------|-----|------|
| `ANTHROPIC_BASE_URL` | 代理地址 | Claude Code 的所有请求都发给代理 |
| `ANTHROPIC_API_KEY` | 任意非空值 | **必须非空**，否则 Claude Code 会要求 OAuth 登录。代理会用真实 key 替换它 |
| `ANTHROPIC_MODEL` | 任意模型名 | 代理会用 config.json 中的模型替换它 |

**真实的 base-url、api-key、model 全部在代理的 config.json 中配置**，Claude Code 完全不知道。

### 代理在请求层做了什么？

Claude Code 发送请求到代理时，HTTP 请求长这样：

```http
POST /v1/messages?beta=true HTTP/1.1
Host: 192.168.23.145:9982
x-api-key: dummy
authorization: Bearer dummy
anthropic-version: 2023-06-01
Content-Type: application/json

{"model": "qwen3.7-plus", "messages": [...]}
```

代理拦截后，执行以下替换：

**1. 清理并替换认证头**
- 删除所有原始 auth header（`x-api-key`、`authorization`、`x-auth-token`）
- 注入真实 API Key，同时设置两种格式：
  - `x-api-key: sk-真实key`
  - `authorization: Bearer sk-真实key`
- 保留 `anthropic-version` 等非认证头

**2. 替换模型名**
- 将 `body.model` 从客户端的模型名替换为 config.json 中当前 Provider 的模型

**3. 拼接真实 API 地址**
- 将 Provider 的 `base-url` 与请求路径正确拼接（保留 base-url 的路径部分）
- 例：`https://opencode.ai/zen/go` + `/v1/messages?beta=true`
- 结果：`https://opencode.ai/zen/go/v1/messages?beta=true`

替换后的请求发给真实 API：

```http
POST /zen/go/v1/messages?beta=true HTTP/1.1
Host: opencode.ai
x-api-key: sk-真实的key
authorization: Bearer sk-真实的key
anthropic-version: 2023-06-01

{"model": "qwen3.7-plus", "messages": [...]}
```

**4. 处理模型验证**
- Claude Code 启动时会发送 `GET /v1/models` 验证模型是否可用
- 代理返回 config.json 中所有配置的模型列表，让验证通过

### 为什么不直接改 Claude Code 的 API Key？

因为代理的核心价值在于**运行时动态切换**：

- 直接配置：只能用固定的一个 key + 一个 model，429 / 524 / 529 / 401 了就直接报错
- 通过代理：代理自动在多个 key + 多个 model 之间轮询，429 / 524 / 529 了无缝切换，401 自动重试 5 次后切换

Claude Code 不需要知道有多少个 key、多少个模型、当前用的哪个——这些全部由代理管理。

### 二维轮询矩阵

轮询空间是一个二维矩阵：**Provider × Model**。

```
配置：
  P0: key-A, models: [qwen3.7-plus, qwen-turbo]
  P1: key-B, models: [qwen3.6-plus, glm5.2]
  P2: key-C, models: [qwen3.5-plus, deepseek-v4-pro]

展开为扁平目标列表（按顺序尝试）：
  [0] P0/qwen3.7-plus    ← 默认首选
  [1] P0/qwen-turbo
  [2] P1/qwen3.6-plus
  [3] P1/glm5.2
  [4] P2/qwen3.5-plus
  [5] P2/deepseek-v4-pro
```

**轮询规则（动态队列算法）：**
1. 初始队列按配置顺序排列：P0/m0 → P0/m1 → P1/m0 → P1/m1 → ...
2. 每次请求取队头第一个未冷却的目标
3. 目标报错（429/524/529）→ 进入冷却（时长按上游提示智能调整）→ **移到队列末尾**
4. 每隔 `queue-reset-interval-seconds`（默认 600s），**全部**目标重置回配置顺序，避免失败过的模型长期垫底、被兜底模型持续占用
5. 冷却到期后目标仍可被轮询到；定期全量重置让所有模型（含 P0）回到各自配置优先级

**冷却追踪粒度：** 每个 (Provider, Model) 组合独立追踪。P0 的 key 被限流不影响 P1 的 key。

### 认证格式兼容

代理自动检测并替换请求中的认证头，支持两种格式：

```
OpenAI 兼容格式:  Authorization: Bearer sk-xxx
Anthropic 格式:   x-api-key: sk-xxx
```

当切换 Provider 时，代理用新 Provider 的 `api-key` 替换对应的认证头。如果原始请求两种头都有，两种都会被替换。

### 请求生命周期

![请求生命周期](.assets/cycle.png)

### 为什么用代理而不是 Claude Code 插件？

Claude Code 的 hooks 只能拦截工具调用（PreToolUse/PostToolUse）和注入上下文，**无法拦截底层 API 传输层的 429 / 524 / 529 错误**。429 发生在 Claude Code 内部与 API 的通信层，对插件完全不可见。

代理方案的优势：
- **完全透明**：不修改 Claude Code 的任何文件
- **跨工具通用**：Cursor、Codex、任何支持自定义 API 地址的客户端都能用
- **团队共享**：部署一台服务器，所有人用同一个代理
- **实时生效**：修改 config.json 即刻生效，无需重启任何客户端

## Claude Code / CLI 配合使用的完整流程

以下是从启动到实际对话的完整步骤，解释每个环节发生了什么。

### 第一步：启动代理

```bash
cd llm-team-proxy-switcher

# 前台运行（推荐调试用）
start.bat                    # Windows
./start.sh                   # Linux / macOS

# 后台运行（Linux / macOS，推荐服务器使用）
nohup ./start.sh -d &        # 后台启动，日志输出到 ./log/llm-proxy.log
./start.sh --stop            # 停止后台运行的代理
./start.sh --restart         # 重启后台代理（停止后重新后台启动）

# 或直接运行
node proxy.js
```

> **依赖自动安装：** `start.sh` 会在首次运行时自动检测并执行 `npm install`（安装 `sql.js` 用于可选统计功能）。sql.js 为纯 JavaScript/WebAssembly 实现，无需本地编译，也不会访问 GitHub 下载二进制。

> **日志自动归档：** 日志文件超过 200MB 时自动归档为带时间戳的文件（如 `llm-proxy-20260618-193000.log`），当前日志重新开始写入。请求报错会额外写入 `log/error-YYYYMMDD.log`（按天归档）。

代理启动后：
- 监听在 `0.0.0.0:9982`（内网所有成员可访问）
- 从 `config.json` 加载所有 Provider 配置（base-url、api-key、models）
- 构建二维轮询矩阵：`[P0/model0, P0/model1, P1/model0, P1/model1, ...]`
- 启动 Web UI（主页 `/`，配置页 `/config.html`，统计页 `/stats.html`）
- 初始化统计数据库（`data/stats.db`，SQLite）
- 开始监听 config.json 变化（热更新）

### 第二步：配置 Claude Code

在 Claude Code 的 `settings.json` 中设置：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://192.168.23.145:9982",
    "ANTHROPIC_API_KEY": "proxy",
    "ANTHROPIC_MODEL": "qwen3.7-plus"
  }
}
```

这里的关键：
- `ANTHROPIC_BASE_URL` 指向代理地址，而非真实 API 地址
- `ANTHROPIC_API_KEY` 设为任意非空值（代理会替换为真实 key）
- `ANTHROPIC_MODEL` 设为任意模型名（代理会替换为配置的模型）

**Claude Code 不知道代理的存在——它以为自己在直接调用 API。**

### 第三步：Claude Code 启动并验证

Claude Code 启动时会做以下操作：

1. **读取配置** — 从环境变量获取 base-url、api-key、model
2. **验证模型** — 发送 `GET /v1/models` 到代理，检查模型是否可用
3. **代理响应** — 代理返回 config.json 中所有配置的模型列表
4. **验证通过** — Claude Code 确认模型可用，进入就绪状态

### 第四步：用户发送消息

当用户在 Claude Code 中输入消息并发送时：

```
用户输入: "帮我写一个函数"
```

Claude Code 构造 HTTP 请求：

```http
POST /v1/messages?beta=true HTTP/1.1
Host: 192.168.23.145:9982
x-api-key: proxy
anthropic-version: 2023-06-01
Content-Type: application/json

{
  "model": "qwen3.7-plus",
  "max_tokens": 8192,
  "messages": [{"role": "user", "content": "帮我写一个函数"}]
}
```

### 第五步：代理处理请求

代理收到请求后执行以下流程：

1. **选择目标** — 调用 `resolveTarget()`，从轮询矩阵中选择当前可用的目标
   - 首次请求 → 选择 P0 的第一个模型（默认首选）
   - 如果 P0 在冷却中 → 选择下一个非冷却的目标

2. **替换 model** — 将请求体中的 `"model": "qwen3.7-plus"` 替换为目标 Provider 配置的模型名

3. **替换 auth** — 删除所有原始 auth header（`x-api-key`、`Authorization`），注入目标 Provider 的真实 API Key

4. **构造上游 URL** — 将目标 Provider 的 `base-url` 与请求路径拼接
   - 例：`https://opencode.ai/zen/go` + `/v1/messages?beta=true`
   - 结果：`https://opencode.ai/zen/go/v1/messages?beta=true`

5. **转发请求** — 将修改后的请求发送到上游 API

### 第六步：处理响应

**情况 A：成功（200）**
- 代理将上游响应原样返回给 Claude Code
- Claude Code 显示 AI 回复给用户
- 用户看到的和正常使用完全一样

**情况 B：限流/超时/繁忙（429/524/529）**
- 代理将当前目标标记为冷却。冷却时长以 `limiter-recovery-seconds` 为基础，若上游返回了明确的恢复时间则优先采用，重复限流则自动延长
- 自动选择轮询矩阵中的下一个目标
- 用新目标的 model + api-key + base-url 重新构造请求
- 再次转发给上游
- 即使所有目标都在冷却，代理也会保持连接等待（而非报错中断），待目标恢复后继续重试

**情况 C：认证失败（401 Unauthorized）**
- 代理自动重试当前 Key（最多 5 次，排除临时故障）
- 5 次后仍 401，判定 Key 失效，切换到下一个 Key
- 请求成功后自动重置 401 计数

**情况 D：连接失败 / 超时**
- 与 429 类似，标记当前目标短暂冷却，切换到下一个；同样保持等待直到成功，不向客户端抛错

### 第七步：冷却恢复

当某个被限流的目标冷却时间到期：
- 代理自动将其从冷却列表中移除
- 下一次请求时，如果它是矩阵中的首选目标，自动恢复使用
- 日志输出：`↻ Primary recovered → P0/qwen3.7-plus`

### 其他 CLI 工具的配置方式

所有 CLI 工具的使用原理相同——将 API Base URL 指向代理地址，代理透明处理模型切换和 Key 轮询。以下是各工具的具体配置方法。

#### Claude Code（✅ 已验证）

```jsonc
// ~/.claude/settings.json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://192.168.23.145:9982",
    "ANTHROPIC_API_KEY": "dummy",
    "ANTHROPIC_MODEL": "qwen3.7-plus"
  }
}
```

- `ANTHROPIC_API_KEY` 必须非空（任意值，代理会替换）
- `ANTHROPIC_MODEL` 设为 config.json 中任一已配置的模型名

#### Codex / OpenAI CLI（✅ 已支持）

Codex CLI 0.130+ 使用 OpenAI Responses API（`/responses` 端点）。本代理**自动将 Responses API 转换为 Chat Completions API**，兼容所有只支持 Chat Completions 的 upstream provider。

**配置方式：**

```toml
# ~/.codex/config.toml
model_provider = "Proxy"
model = "qwen3.7-plus"

[model_providers.Proxy]
name = "Proxy"
base_url = "http://<your-proxy-ip>:9982"
env_key = "TMP"
wire_api = "responses"
```

**配置说明：**
- `model_provider` / `name` — 自定义名称，保持一致即可
- `model` — 使用 config.json 中配置的任意模型名
- `base_url` — 代理地址（**不要加 `/v1`**，替换为实际代理 IP 和端口）
- `env_key` — 环境变量名（任意已存在的环境变量均可，值随意）
- `wire_api` — 必须为 `"responses"`（Codex 0.130+ 默认）

**代理自动处理：**
- ✅ 接收 Codex 的 Responses API 请求（`POST /responses`）
- ✅ 转换为 Chat Completions 格式（`POST /v1/chat/completions`）
- ✅ 将 `developer` 角色映射为 `system`（兼容国内 provider）
- ✅ 将响应转换回 Responses API 格式返回给 Codex
- ✅ 流式 SSE 格式完整转换（包含 `sequence_number`、完整事件序列）

#### Cursor（🔜 待验证）

在 Cursor 设置中配置：

1. 打开 Cursor Settings → Models
2. 找到 **Override OpenAI Base URL**
3. 填入：`http://192.168.23.145:9982/v1`
4. 设置 OpenAI API Key 为任意非空值

#### OpenClaw（✅ 已验证）

OpenClaw 使用 Coding Plan key 时必须配置为 **Anthropic 格式**：

```json
{
  "models": {
    "providers": {
      "bailian": {
        "baseUrl": "http://<proxy-ip>:9982/v1",
        "apiKey": "dummy",
        "api": "anthropic-messages",
        "models": [
          { "id": "qwen3.7-plus", "name": "qwen3.7-plus", ... },
          { "id": "qwen3.6-plus", "name": "qwen3.6-plus", ... }
        ]
      }
    }
  },
  "agents": {
    "defaults": {
      "model": { "primary": "qwen3.7-plus" },
      "models": {
        "qwen3.7-plus": {},
        "qwen3.6-plus": {}
      }
    }
  }
}
```

> **注意：** Coding Plan 的 `sk-sp-` 开头 key 仅支持 Anthropic 格式接口（`api: "anthropic-messages"`），不支持 OpenAI 格式（`api: "openai-completions"`）。代理会自动剥离 provider 前缀（如 `bailian/qwen3.7-plus` → `qwen3.7-plus`）并替换 API Key。

#### 通用配置（任何 OpenAI / Anthropic 兼容客户端）

**OpenAI 格式客户端：**
```
Base URL:  http://<proxy-ip>:9982/v1
API Key:   dummy（任意非空值）
```

**Anthropic 格式客户端：**
```
Base URL:  http://<proxy-ip>:9982
API Key:   dummy（任意非空值）
```

**关键点：**
- 所有客户端共享同一个代理，无需多处部署
- 代理自动处理认证头格式（`Authorization: Bearer` 和 `x-api-key` 都支持）
- 代理自动处理模型验证（`GET /v1/models` 返回已配置的模型列表）
- 代理自动处理 429 / 524 / 529 限流 / 524 超时 / 529 服务繁忙切换，对客户端完全透明

### 团队多人使用的流程

```
管理员操作：
  1. 在开发服务器上运行 node proxy.js
  2. 在 config.json 中配置所有成员的 API Key（每人一个 Provider）
  3. 通过 Web UI (http://server:9982/config.html) 可随时修改配置

成员操作：
  1. 在 settings.json 中设置 ANTHROPIC_BASE_URL=http://server:9982
  2. 设置 ANTHROPIC_API_KEY=dummy（任意非空值）
  3. 正常使用 Claude Code

代理自动处理：
  - 所有成员的请求共享同一组 API Key 池
  - 某个 Key 被限流 → 自动切换到其他 Key
  - 所有 Key 都被限流 → 按模型维度继续轮询；全部耗尽则保持等待，不中断
  - 配额叠加：3 个 Key = 3 倍可用配额
```

## 快速开始

### 1. 编辑 config.json

```json
{
  "limiter-recovery-seconds": 300,

  "providers": [
    {
      "base-url": "https://opencode.ai/zen/go",
      "api-key": "sk-成员A的key",
      "models": ["qwen3.7-plus", "qwen-turbo"]
    },
    {
      "base-url": "https://opencode.ai/zen/go",
      "api-key": "sk-成员B的key",
      "models": ["qwen3.6-plus", "glm5.2"]
    },
    {
      "base-url": "https://dashscope.aliyuncs.com/compatible-mode",
      "api-key": "sk-成员C的key",
      "models": ["qwen3.5-plus", "deepseek-v4-pro"]
    }
  ]
}
```

每个 provider 可以有**不同的 base-url、api-key 和可用模型列表**。

完整配置项：

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `providers` | _(必填)_ | Provider 配置数组 |
| `[].base-url` | — | 该 Provider 的 API 地址（Anthropic 格式，用于 `/v1/messages`） |
| `[].openai-base-url` | _(可选)_ | OpenAI 格式地址（用于 `/v1/chat/completions`，不配则回退到 `base-url`） |
| `[].api-key` | — | 该 Provider 的 API Key |
| `[].models` | — | 该 Provider 可用模型列表（按优先级排列） |
| `[].openai-models` | _(可选)_ | OpenAI 格式专用模型列表。配了就用此列表，没配则 `models` 兼容两种格式，空列表 `[]` 表示该 provider 不支持 OpenAI 格式 |
| `limiter-recovery-seconds` | `300` | 限流**基础**冷却时间（秒）。实际冷却会智能调整：优先采用上游返回的恢复时间，重复限流则自动延长（最长 2 天） |
| `queue-reset-interval-seconds` | `600` | **全部** target 重置回配置顺序的间隔（秒），避免失败模型长期垫底、被兜底模型持续占用。旧名 `p0-reset-interval-seconds` 仍兼容 |
| `logDebug` | `false` | 是否打印调试日志（如 image_url 位置信息） |
| `textOnlyModels` | `["deepseek-v4-pro","deepseek-v4-flash","deepseek-v3.2"]` | 纯文本模型列表。代理在转发请求给这些模型前，会**自动剥离**图片（`image`/`image_url`）、文档（`document`）、base64 等多模态内容，避免模型报错 |
| `port` | `9982` | 代理监听端口 |
| `bind` | `0.0.0.0` | 监听地址（`0.0.0.0` = 内网可访问，`127.0.0.1` = 仅本机） |
| `maxRetries` | `100` | 每次请求最大轮询次数 |
| `requestTimeoutMs` | `300000` | 上游请求超时（毫秒） |
| `auto-restart-on-error-minutes` | `5` | 上游连接错误持续多少分钟自动重启 proxy 进程（0 = 关闭）。任意一次成功响应即重置错误计数 |
| `admin-password` | `112233` | Web UI 保存配置的管理员密码。**请务必修改默认值**；`GET /api/config` 不返回此字段，`PUT /api/config` 时需校验。修改密码请直接编辑 `config.json` |

### 双格式路由说明

代理同时支持 **Anthropic**（`/v1/messages`）和 **OpenAI**（`/v1/chat/completions`）两种 API 格式，各自维护独立的轮询队列：

| 客户端请求路径 | 使用地址 | 使用模型列表 |
|--------------|---------|------------|
| `/v1/messages` (Anthropic) | `base-url` | `models` |
| `/v1/chat/completions` (OpenAI) | `openai-base-url`（如有） | `openai-models`（如有） |

- 没配 `openai-base-url` → OpenAI 请求也走 `base-url`
- 没配 `openai-models` → `models` 兼容两种格式
- `openai-models: []` → 该 provider 不支持 OpenAI 格式，自动跳过

路径补全规则：请求路径不带 `/v1` 前缀时自动补全；若 `openai-base-url` 已含 `/v1` 则不重复添加。

### 2. 设置环境变量

每位团队成员在各自的 Claude Code 中配置 `ANTHROPIC_BASE_URL` 指向代理服务器：

```bash
# 假设代理部署在内网服务器 192.168.1.100
# Windows (PowerShell)
$env:ANTHROPIC_BASE_URL = "http://192.168.1.100:9982"

# Linux / macOS
export ANTHROPIC_BASE_URL=http://192.168.1.100:9982
```

或在 Claude 的 `settings.json` 的 `env` 中永久设置：

```jsonc
// C:\Users\<用户名>\.claude\settings.json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://192.168.1.100:9982"
  }
}
```

### 3. 启动代理

**方式一：一键启动脚本（推荐）**

```bash
# Windows
start.bat

# Linux / macOS
./start.sh
```

脚本会自动检测 Node.js 环境、检查配置文件，然后启动代理。

**方式二：直接运行**

```bash
node proxy.js
```

启动后显示：

```
╔════════════════════════════════════════════════════════╗
║   llm-team-proxy-switcher v1.0.0                      ║
║   Provider + model rotation on rate limiting            ║
╚════════════════════════════════════════════════════════╝

  Proxy:      http://127.0.0.1:9982
  Providers:  3
  Targets:    6
  Recovery:   300s

  P0: sk-成员A的key...  https://opencode.ai/zen/go
      models: qwen3.7-plus, qwen-turbo
  P1: sk-成员B的key...  https://opencode.ai/zen/go
      models: qwen3.6-plus, glm5.2
  P2: sk-成员C的key...  https://dashscope.aliyuncs.com/compatible-mode
      models: qwen3.5-plus, deepseek-v4-pro
```

### 4. 验证

```bash
curl http://127.0.0.1:9982/
```

## 运行时行为

### 正常请求
```
14:41:47 → POST /v1/messages model=qwen3.7-plus [P0]
14:41:48 ← 200 P0/qwen3.7-plus (2048B)
```

### 限流触发轮询
```
14:42:00 → POST /v1/messages model=qwen3.7-plus [P0]
14:42:01 ⬤ P0/qwen3.7-plus → cooldown 300s
14:42:01 ⇄ P0/qwen3.7-plus rate-limited → P0/qwen-turbo
14:42:02 ⬤ P0/qwen-turbo → cooldown 300s
14:42:02 ⇄ P0/qwen-turbo rate-limited → P1/qwen3.6-plus
14:42:03 ← 200 P1/qwen3.6-plus (1024B)
```

### 自动恢复
```
14:47:01 ↻ Primary recovered → P0/qwen3.7-plus
```

## 请求统计面板

代理内置一个基于 SQLite 的请求统计系统，用于追踪团队成员的使用情况。

**访问地址：** `http://<proxy-ip>:9982/stats.html`

**统计维度：**
- **每日汇总** — 总请求量 / 成功量 / 错误量 / 平均延迟
- **按 IP 统计** — 每个来源 IP 的请求量与错误量
- **按 API Key 统计** — 每个 Key 的使用量（Key 已脱敏显示）
- **按模型统计** — 各模型的请求分布

**功能特性：**
- 可视化仪表盘（Chart.js）：汇总卡片、每日趋势图、模型分布饼图、可排序表格
- 日期范围筛选（默认最近 7 天，页面有「统计范围」徽章标识）
- 60 秒自动刷新
- 数据持久化到 SQLite（`data/stats.db`），重启不丢失
- 批量写入（5 秒或 100 条触发），不影响代理转发性能

**🔒 隐私保护：** 统计页面与「保存配置」共用 `admin-password` 管理员密码。首次查看时需输入密码，密码仅存于当前浏览器标签页（`sessionStorage`），关闭标签页即失效。统计 API（`/api/stats/*`）同样受密码保护，防止绕过前端直接调用。

> **说明：** 统计功能依赖 `sql.js`。若该依赖未安装，代理会降级为无统计模式继续正常转发（不会影响代理核心功能），并在启动日志中提示。

## 团队部署

将代理部署在一台内网服务器上，所有团队成员共享使用：

```
内网服务器 (192.168.1.100)
├── proxy.js      ← bind: 0.0.0.0（允许内网访问）
├── config.json   ← 团队共享的 Provider 配置
└── public/       ← Web UI

成员A 电脑: Claude Code → ANTHROPIC_BASE_URL=http://192.168.1.100:9982
成员B 电脑: Claude Code → ANTHROPIC_BASE_URL=http://192.168.1.100:9982
成员C 电脑: Claude Code → ANTHROPIC_BASE_URL=http://192.168.1.100:9982
```

**配置说明：**
- `config.json` 中配置所有团队成员的 API Key，每个成员作为一个 Provider
- `bind` 设为 `"0.0.0.0"` 以允许内网访问（默认已设置）
- 每位成员只需在 Claude Code 中设置 `ANTHROPIC_BASE_URL` 即可

**团队配额叠加：**
```
成员A: sk-aaa → RPM:600, TPM:5M  (独立配额)
成员B: sk-bbb → RPM:600, TPM:5M  (独立配额)
成员C: sk-ccc → RPM:600, TPM:5M  (独立配额)

团队总可用 = 3 × 单 Key 配额
```

## 安全说明

- 代理默认监听 `0.0.0.0`（内网可访问），如需限制本机使用可改为 `127.0.0.1`
- 不存储请求体；请求日志仅记录来源 IP、状态码、模型、延迟等元数据
- API Key 仅在转发时注入请求头，不持久化
- 启动面板和 Web UI 仅显示 Key 前 10 位（统计面板按 Key 脱敏显示）
- Web UI 配置页可查看完整 API Key，**建议仅在内网使用，不要暴露到公网**
- 统计页面与统计 API（`/api/stats/*`）受 `admin-password` 保护，防止内部使用数据泄露

## 故障排除

### 代理启动失败
```
✗ No providers configured in config.json
```
确认 `config.json` 中至少配置了一个 provider。

### 连接被拒绝
确保代理正在运行（`node proxy.js`），且 `ANTHROPIC_BASE_URL=http://127.0.0.1:9982`。

### 配置热更新
修改 `config.json` 后无需重启代理，自动生效。


## Changelog

### 2026-12-02

- **🛡️ Agent-Safe 持续重试（任务不中断）**：
  - 此前当所有目标都进入冷却时，代理会把上游错误直接返回给客户端，导致 Claude Code / Codex 任务中断
  - 现在即使所有目标都在冷却，代理也保持连接等待恢复并持续重试，不再向客户端抛错
  - 连接失败（ECONNRESET / EPIPE）与请求超时也不再直接返回 502/504，而是冷却后自动切换重试
- **🧠 智能冷却时间**：
  - `limiter-recovery-seconds` 现在是「基础冷却」，实际冷却会智能调整：优先采用上游限流响应里的明确恢复时间（如「2026-12-04 后可继续使用」），重复限流则指数退避，封顶 2 天
- **🩹 reasoning_content 自修复**：
  - 当 thinking 模型因 `reasoning_content` 回传被 LiteLLM 拒绝时，自动剥离该字段并以非思考模式重试，避免任务中断
- **⚙️ `maxRetries` 默认值 20 → 100**：配合多目标轮询，配合 10 分钟总等待上限作为兜底

### 2026-12-01

- **📊 新增请求统计面板**：
  - 基于 SQLite（`sql.js`）的请求统计，数据持久化到 `data/stats.db`
  - 统计维度：每日汇总、按 IP、按 API Key（脱敏）、按模型
  - 可视化仪表盘 `/stats.html`：汇总卡片、每日趋势图、模型分布饼图、可排序表格
  - 支持日期范围筛选（默认最近 7 天），60 秒自动刷新
  - 批量写入（5 秒或 100 条触发），不影响代理转发性能
  - `start.sh` 首次运行自动 `npm install` 依赖
- **🔒 统计隐私保护**：
  - 统计页面与统计 API（`/api/stats/*`）受 `admin-password` 保护，与「保存配置」共用同一密码
  - 前端密码弹窗，密码存于 `sessionStorage`（关闭标签页即失效），不持久化
- **📝 错误日志独立归档**：
  - 请求报错（4xx/5xx/连接错误/超时）自动写入 `log/error-YYYYMMDD.log`（按天归档）
  - 记录完整请求流（request/warn/error/response），便于事后排查
- **🐛 修复 reasoning_content 多轮对话丢失**：
  - thinking 模型（DeepSeek V4 等）多轮对话需要回传 `reasoning_content`，此前被剥离导致 LiteLLM 报 `The reasoning_content in the thinking mode must be passed back`
  - 现在保留 assistant 消息的 `reasoning_content`，支持向前/向后双向挂载
- **🐛 修复字段兼容性错误导致任务中断**：
  - 扩充 `CLIENT_ONLY_FIELDS` 剥离列表（`reasoning_effort`/`allowed_tools`/`tool_choice`/`thinking_config`/`metadata` 等 14 个字段）
  - 新增 `isCompatibilityError` / 多语言 `extractUnexpectedKeyword` 检测，对 4xx/5xx 兼容性错误自动剥离字段并重试或故障转移
- **🐛 修复启动端口占用崩溃**：
  - `proxy.js` 监听 `error` 事件，`EADDRINUSE` 时输出清晰提示而非打印堆栈崩溃
  - `start.sh` 启动前检测端口占用，`--stop` 可清理 PID 文件丢失/过期的泄漏进程

### 2026-08-25

- **🐛 修复 deepseek / OpenAI-only 模型报 `stop_sequences` 500 错误**：
  - 现象：Claude Code 用 Anthropic 格式（`/v1/messages`）请求 `deepseek-v4-pro`（LiteLLM 网关）时报 `AsyncCompletions.create() got an unexpected keyword argument 'stop_sequences'`
  - 根因：Claude Code 天然携带 Anthropic 专有字段 `stop_sequences`/`top_k`/`thinking`，代理原样转发给 LiteLLM，而 LiteLLM 的 Anthropic→OpenAI 转换不认这些字段
  - 修复：当 Anthropic 格式请求路由到 **OpenAI-only 模型**（provider 显式声明在 `openai-models` 里）时，剥离 Anthropic 专有字段（`stop_sequences`/`top_k`/`thinking`/`thinking_budget`），保留 `max_tokens`/`messages` 等可正常转换的字段

### 2026-07-25

- **🐛 修复失败模型被兜底模型长期占用的问题**：
  - 之前定时 reset 只把 **P0** 重置回队首；P1+ 一旦失败被 `moveTargetToEnd` 降级后就**永远**留在队尾，导致可用性高但能力弱的兜底模型（通常配置在最后）被一直使用
  - reset 现在恢复**全部** target 到配置顺序（`resetQueueToFront`），所有模型定期回到各自优先级，冷却仍叠加在之上
  - 配置项 `p0-reset-interval-seconds` 升级为 **`queue-reset-interval-seconds`**（默认 600s，旧名仍兼容）。想更快重试强模型就调短，想给限流模型更多缓冲就调长

### 2026-07-24 · 代码审查与安全加固（第二轮）

- **🔐 配置安全加固（Web UI 密码 + Key 脱敏）**：
  - `GET /api/config` 现返回**掩码后**的 api-key（如 `sk-sp-***e074`），不再泄露明文；同时剥离 `admin-password`
  - `PUT /api/config` 新增**管理员密码校验**：密码存于 `config.json` 的 `admin-password`（默认 `112233`），密码错误返回 403
  - 前端保存时弹窗输入密码；掩码 key 回填改为**按掩码值匹配**（不再按 base-url），修复了“多个 provider 共用同一 base-url 时保存会把 key 串改”的隐藏 bug
  - `config.html` 移除客户端脱敏逻辑，统一由服务端脱敏
- **🐛 修复 Codex 连接错误重试丢参**：
  - 连接错误（socket hang up / 超时）重试时 `retryWithTarget` 漏传 `isResponsesApi` / `modifiedUrl`，导致 Codex（Responses API）在连接级失败时无法正确 failover。已补齐
- **🐛 条件剥离 `anthropic-version`**：
  - 之前对所有请求删除 `anthropic-version`，会让 `/v1/messages` 指向严格 Anthropic 端点时报 400。现仅对非 Anthropic 目标（OpenAI 格式）剥离
- **🐛 SSE 中文/emoji 乱码修复**：
  - 流式缓冲区从字符串改为 **Buffer**，按字节 `\n` 切行后解码，避免多字节字符在 TCP chunk 边界被截断产生 U+FFFD
- **🐛 客户端断连不再 crash 进程**：
  - 流式写入统一走 `safeWrite`/`safeEnd`，客户端中途断开时不再抛 `ERR_STREAM_WRITE_AFTER_END` 崩溃（单进程，崩溃 = 全队断服）
- **🐛 Codex 多轮 `output_text` 修复**：
  - `extractResponsesMessageContent` 现同时接受 `output_text`，避免多轮对话中 assistant 历史文本被丢弃
- **🔧 看门狗重启时序优化**：
  - 重启前等待 `server.close` 优雅关闭（10s 兜底），避免新进程抢占未释放的端口；日志打印新进程 PID
- **⚡ `loadConfig` 内存缓存**：
  - 配置仅在文件变更时读盘解析，请求热路径不再每次同步 `readFileSync` + `JSON.parse`
- **🧹 清理死代码**：删除未被调用的 `chatStreamChunkToResponses` / `buildResponseObject`

### 2026-07-24

- **新增自恢复看门狗**：
  - 上游连接错误（socket hang up / 超时）连续持续 ≥ `auto-restart-on-error-minutes`（默认 5 分钟）时，自动重启 proxy 进程
  - spawn 一个 detached 新进程后优雅退出当前进程
  - 任意一次成功响应即重置错误计数，避免无限重启；空闲期（2 分钟无新错误）不触发
  - 新增 `restart.bat`（Windows 重启脚本，匹配已有的 `restart.sh`）
- **修复 Codex 工具调用流式转换**：
  - Responses API 流式响应中 `delta.tool_calls` 之前被完全忽略，导致 Codex 收不到 function_call 事件、工具调用无下文
  - 新增完整转换：`output_item.added` → `function_call_arguments.delta` → `function_call_arguments.done` → `output_item.done`
  - 流式结束始终发出 `response.completed`（修复上游不发 `finish_reason` 时 Codex 卡住的问题）
- **修复 vLLM / OpenAI 兼容性**：
  - 转发请求前剥离 `accept-encoding`、`content-encoding`、`transfer-encoding`
  - 解决 `transfer-encoding: chunked` 与 `content-length` 同时存在导致 vLLM 直接断连（socket hang up）的协议冲突
  - 避免 gzip 压缩的 SSE 数据被当文本解析导致乱码
- **修复 CC Switch 重复 `tool_call_id` 报错**：
  - 新增 `deduplicateToolCallIds`，转发前去重多轮 tool call 场景下重复的 `tool_call_id`，解决上游返回 `400 Duplicate value for 'tool_call_id'`
- **日志增强**：
  - `[request]` / `[response]` 日志末尾追加掩码来源 IP（如 `*.*.21.190`，仅显示后两段）
  - 上游 4xx/5xx 错误时记录响应体前 500 字符，便于排查根因
  - 超时 / 连接错误日志附带目标 URL，多 provider 场景快速定位

### 2026-07-08

- **新增 Codex CLI 支持**：
  - 支持 Codex 0.130+ 的 Responses API（`/responses` 端点）
  - 自动将 Responses API 请求转换为 Chat Completions 格式，兼容所有 upstream provider
  - 自动将 `developer` 角色映射为 `system`（兼容国内 provider）
  - 流式 SSE 格式完整转换（包含 `sequence_number`、完整事件序列）
  - 支持非流式和流式响应、工具调用（function_call）转换
- **新增 401 Unauthorized 智能重试**：
  - API Key 失效（401）时自动重试当前 Key 最多 5 次
  - 5 次后仍失败，自动切换到下一个 Key
  - 请求成功后自动重置 401 计数
  - 与 429/524/529 的立即切换不同，401 有重试缓冲，避免临时故障导致误切换

### 2026-06-23

- **新增动态队列轮询算法**：
  - 报错目标移到队列末尾，所有目标轮流尝试
  - P0 目标每隔 `p0-reset-interval-seconds`（默认 600s）重置到队列头部，保持最高优先级
  - 冷却机制保留：报错后短暂冷却，避免立即重试
- 新增 524、529 状态码自动切换：
  - `429`：配额/请求频率超限
  - `524`：上游服务响应超时
  - `529`：上游服务繁忙或过载
- 上述状态码会让当前目标进入冷却，并自动切换到下一个 Provider / Model。

## License

[Apache License 2.0](LICENSE)

---

<div align="center">

**Author:** [endcy](https://github.com/endcy)  
**GitHub:** [https://github.com/endcy/llm-team-proxy-switcher](https://github.com/endcy/llm-team-proxy-switcher)

如果这个项目对你有帮助，欢迎 Star ⭐ 支持！

</div>
