# Native Provider Default Downgrade Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 普通 Neon 请求默认交付已核实的 Hydrogen 回答，不增加请求参数、后台开关或界面。

**Architecture:** 在当前隔离工作树的未提交实现上只移除策略设置。保留 native provider 的模型核实、交付层的实际模型标记及账号记录；HTTP 网关根据路由及请求模型在内部决定是否适用。已有慢响应改动不重做。

**Tech Stack:** Node.js ≥22、`node:test`、现有 HTTP/合成 protobuf 夹具。

**Spec:** [默认降级交付需求](../specs/2026-12-02-native-provider-reliability-design.md)

## Global Constraints

- 基线 `a66fa43`，继续当前隔离工作树中已实现并离线验证过的未提交降级交付代码。旧的 80/80 结果不能替代本修订后的测试。
- 仅公共普通 Chat/Responses Neon（含 Argon 别名）→ Hydrogen；同一已解析帧核实模式 `1`、Hydrogen 归因、原因码 `5`，且尚未提交模型事件或读到正文。保留不完整交付、工具边界与整轮截止（最大 `600000 ms`）。
- 无请求参数、环境变量或等价开关，无新界面；输出中的实际 `model`、`requested_model`、`model_downgraded` 仍保留。
- 不自动停用账号，不记录真实用户内容或凭据。无需现在新增真实请求、提交、合并、推送或部署。

## Review Focus

- 无设置的普通请求仍会交付已验证降级；未核实证据不能漏过（任务 1、2）。
- 管理台账号验证不是普通生成，不得把 Hydrogen 当成 Neon 验证通过（任务 1）。
- 已取消的请求参数遵循现有未知字段错误，不是一个仍生效的隐藏选项（任务 1）。
- 续接保持相同的实际模型元数据且仍只共享相同请求，不因为移除设置而扩大共享范围（任务 2）。
- 部分回答的终结事件按实际模型标记，半截工具调用不放行（任务 2）。

---

### 任务 1：移除两个控制，把普通 HTTP 路由设为默认支持

**文件：** `src/gateway/app.mjs`（决定内部允许范围）；`src/gateway-server.mjs`、`src/openai-contract.mjs`、`src/native-provider.mjs`（移除设置）；`compose.yaml`、`.env.example`（移除部署配置）；`test/gateway-fixture.mjs`、`test/gateway-environment.test.mjs`、`test/gateway-flash.test.mjs`（测试）。不改 UI。

**接口：** `createGateway(...)` 不再收 `neonFallback`；Chat/Responses 正常规范化不再接收 `require_requested_model`。`runTurn(..., context)` 仍只接收内部布尔 `allowNeonFallback`，不是新配置。公共普通 Neon 命中时为 `true`，其它入口为 `false`。

- [ ] 先改测试：使用无策略参数的 fixture，普通 Neon 遇到已核实的替代帧，断言 `200`、`model === 'gemini-hydrogen'`、`requested_model === 'gemini-neon'`、`model_downgraded === true`；相同替代帧在 `/admin/api/accounts/:id/test` Neon 测试断言 `502 MODEL_DOWNGRADE_REJECTED`。对两种 API 传旧草案请求字段，断言 `400 UNSUPPORTED_PARAMETER` 和 `param === 'require_requested_model'`，不会启动 provider。环境测试不再期待已取消的变量导致启动错误。
- [ ] 跑 `node --test test/gateway-flash.test.mjs test/gateway-environment.test.mjs`。预期先失败，因为当前代码未配置仍拒绝合格降级、仍接受旧请求字段。
- [ ] 删除启动端的设置与全部配置例子，删除两个规范化入口的旧参数及 provider 内的对应判断。仅让现有 `execute` 的公共普通 Neon 路由通过内部布尔标记；原生搜索、YouTube、MCP、管理台测试及独立调用保持不允许替代。不要改变模型证据、发布边界、超时或验证逻辑。
- [ ] 重跑同一命令，要求全部通过。

### 任务 2：复测标记、续接、账号状态与发布文档

**文件：** `test/gateway-flash.test.mjs`、`test/gateway-request-resumption.test.mjs`、`test/gateway-subscription.test.mjs`；`docs/API_SUPPORT.md`、`docs/COMPLETION_CONTRACT.md`、`docs/OPERATIONS.md`。

**接口：** 沿用 `model`（实际模型）、`requested_model`、`model_downgraded` 和 `incomplete`。原有上下文、调用方和请求摘要隔离不变；不改 `RequestResumption` 协议。

- [ ] 用无需配置的 fixture 复测 Chat/Responses × JSON/SSE；断言所有带模型事件身份一致、正常 Neon 没有降级字段、未知/矛盾证据仍失败。如果一个已核实的回合在工具围栏里停滞，断言保留有效正文、`incomplete === true`、实际模型仍为 Hydrogen、无半截工具内容。降级不刷新 Neon 资格、不自动拉黑账号。
- [ ] 将已撤销的「宽松请求不能与严格参数请求共享」测试改为真实续接约束：完全相同的普通请求可续接同一 Hydrogen 结果（包含相同模型元数据，只有一次 provider 生成），不同请求正文仍采用独立生成。保留已有正常调用方/会话隔离回归测试。
- [ ] 更新三份产品文档：无开关、无请求参数、无新增界面；灰度用独立实例或现有部署分流，未经授权不触碰线上；需要回退时切回上一验证镜像。
- [ ] 执行 `git diff --check`、`node scripts/check-release.mjs`、`npm test`。预期检查无错误，离线 runner `programsRun: 80`、`passed: true`。线上是否已观察到合格帧和完整答复另记为未验证，不能用本地通过代替。
