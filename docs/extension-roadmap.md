# AgentPilot 扩展路线图（执行版）

> 目标：把 AgentPilot 从“可用”推进到“可长期维护、可扩展、可协作”的工程化状态。

## 迭代原则

- **先稳再强**：优先做安全与可观测性，再扩功能。
- **向后兼容**：不破坏现有 `npm run run` / `npm run agent` 使用习惯。
- **每周可验收**：每个阶段都产出可测试的结果。

---

## Phase 1（第 1-2 周）：安全与可观测性基线

### 1.1 执行策略引擎（Policy Engine）

**目标**：控制高风险命令与文件操作，避免误删误覆盖。

**改动点**

- 新增 `agent/policy.json`：
  - `allowed_commands` / `denied_commands`
  - `allowed_paths`
  - `require_approval_for`（如 `delete`, `git push`, 覆盖写）
- 在 `agent/executor.py` 执行前增加 `policy_check`。
- 在 `agent/file_ops.py` 对 `delete/move/write/patch` 增加路径白名单校验。

**验收标准**

- 非白名单路径写入被拒绝并返回清晰错误。
- 高风险命令在审批模式下不会直接执行。

### 1.2 统一结构化日志

**目标**：可快速定位 Chat/CDP/执行三段链路问题。

**改动点**

- Node 端（`src/api-server.js`, `src/agent.js`）统一 JSON 日志格式：
  - `timestamp`, `level`, `requestId`, `agentId`, `event`, `durationMs`
- Python 端（`agent/agent_loop.py`, `agent/executor.py`）对齐同字段。
- `/health` 增加最近错误与最近成功时间。

**验收标准**

- 同一请求能在 Node + Python 日志中通过 `requestId` 串起来。

---

## Phase 2（第 3-4 周）：跨平台与协议能力升级

### 2.1 跨平台执行后端

**目标**：支持 macOS/Linux 基础任务执行。

**改动点**

- `agent/executor.py` 增加平台分发：Windows -> PowerShell；Unix -> bash。
- `agent/env_context.py` 增加非 Windows 路径收集逻辑。
- README 增加平台差异说明（命令、限制、已验证能力）。

**验收标准**

- 在 Linux/macOS 上完成：创建文件、读取文件、执行简单 shell 命令。

### 2.2 受控 Tool Calling（替代全局禁用）

**目标**：兼容 OpenAI 风格工具调用，但默认安全。

**改动点**

- `src/api-server.js` 不再对 `tools` 强行注入 “Do not use tools...”。
- 新增工具注册表（allowlist + schema + timeout + maxCalls）。
- Tool 执行失败时返回结构化错误，不让请求整体崩溃。

**验收标准**

- 配置开启后可成功执行白名单工具调用。
- 超出白名单的调用被拒绝并给出原因。

---

## Phase 3（第 5-6 周）：任务系统化与产品化 API

### 3.1 任务队列 API（异步）

**目标**：支持长任务提交、查询、取消。

**改动点**

- 新增接口：
  - `POST /v1/tasks`（提交）
  - `GET /v1/tasks/:id`（状态）
  - `DELETE /v1/tasks/:id`（取消）
- 任务状态：`queued/running/succeeded/failed/cancelled`
- 可选 `SSE` 推送阶段事件。

**验收标准**

- 60 秒以上任务可异步执行且可追踪。

### 3.2 会话记忆与产物索引

**目标**：多轮任务连续可追踪，降低“上下文遗忘”。

**改动点**

- 新增 `session_store`（短期会话记忆）。
- 新增 artifacts 索引（生成/修改文件清单、来源步骤）。
- CLI 输出新增“本轮新增/修改文件摘要”。

**验收标准**

- 同一会话多轮任务可复用前轮关键路径与产物信息。

---

## 建议优先级（如果只做两件事）

1. **Policy Engine**（风险最高，收益最大）
2. **结构化日志 + health 扩展**（排障效率提升最明显）

---

## 风险与缓解

- **风险：安全策略过严影响可用性**
  - 缓解：先默认“告警模式”，记录再逐步改为强阻断。
- **风险：跨平台支持导致复杂度上升**
  - 缓解：先定义最小能力集（文件+基础 shell），高级能力后置。
- **风险：Tool Calling 引入攻击面**
  - 缓解：默认关闭 + 白名单 + 参数 schema 严格校验。

---

## 里程碑检查清单

- [ ] 有策略文件且默认策略可用
- [ ] 请求链路日志可跨 Node/Python 对齐
- [ ] Linux/macOS 基础执行可跑通
- [ ] Tool Calling 仅在 allowlist 内可执行
- [ ] 异步任务 API 能提交/查询/取消
- [ ] 产物索引可回溯“谁在何时生成了什么”
