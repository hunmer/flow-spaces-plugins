# LibTV Workflow Node 调试指南

针对本插件（`workflow.libtv`）的 workflow 节点调试方法，全部命令已在本机实测通过。

## 场景速查

| 症状 | 先看 |
|---|---|
| 节点执行失败 / 结果不符合预期 | §1 执行记录 |
| 想不重启 server 快速验证 action | §2 测试 harness |
| 改了插件代码不生效 | §3 生效方式 |
| 只想测 shared.js 里的纯函数 | §4 最小单测 |
| 怀疑画布状态不对（节点被覆盖/丢失） | §5 画布侧检查 |

---

## 1. 从执行记录入手（第一步）

每次 workflow 执行都会落一份 JSON：

```
flow-spaces-data/workflows/<workflowId>/execution_history/<executionId>.json
```

结构要点：

- 顶层 `steps` 数组，每步含 `nodeId`、节点标签、`status`、输入参数、输出、`logs`
- **先看失败/可疑 step 的 `logs`**——action 里所有 `ctx.logger.info(...)` 都会写到这里，包括 `shared.js` 每次 CLI 调用的前后日志
- 定位 action：workflow.json 里节点 `type`（如 `libtv_edit_image`）对应 `actions.js` 中同名 `name` 的 action；节点 `data` 里的字段就是 `run(ctx, args)` 收到的 args

实战示例（节点覆盖 bug）：执行记录 logs 中出现

```
image ref node reused: 工作流编辑图-ref-1
reused existing canvas node via update+run fallback
```

顺藤摸瓜到 `shared.js` 的 `runNodeWithReuse`（同名 create 失败转 update+run 复用）与 `ensureImageRefNode`（同名 ref 节点直接 `-u` 更新覆盖），确认根因是**固定节点名**。LibTV 画布按节点名寻址，同名即覆盖。

---

## 2. 本地测试 harness（免重启 server，首选）

server 自带插件测试 runner：`packages/server/src/dev/plugin-test-runner.ts`。
它加载插件时会 `delete require.cache`（见 `plugin-test-harness.ts:43`），**永远读磁盘最新代码**，改完即测，无需重启。

```bash
cd E:/flow_spaces/packages/server

# 列出全部 action
node ./node_modules/tsx/dist/cli.mjs src/dev/plugin-test-runner.ts \
  --plugin "E:/flow_spaces/packages/server/flow-spaces-data/plugins/libtv" \
  --code "console.log(plugin.listActions().join(', '))"

# 执行某个 action（node_list 只读，可放心跑）
node ./node_modules/tsx/dist/cli.mjs src/dev/plugin-test-runner.ts \
  --plugin "E:/flow_spaces/packages/server/flow-spaces-data/plugins/libtv" \
  --code "const r = await plugin.runAction('libtv_node_list', {}); console.log(JSON.stringify(r, null, 2))"
```

要点：

- `plugin.runAction(name, args)` / `plugin.listActions()`；`--config '<json>'` 注入插件配置，`--mock-api <file>` mock 运行时 API
- 也可以写测试文件：`--test <file>`，文件须 `export default async (plugin) => { ... }`
- **只读安全的 action**：`libtv_status`、`libtv_project_list`、`libtv_model_search`、`libtv_node_list`
- **会产生副作用**：`libtv_generate_*`、`libtv_edit_image`、`libtv_upload` 会真实调 CLI 在画布建节点（可能计费）
- 坑：Windows 下别用 `npx`（`C:\Program Files` 空格导致 `'C:\Program' is not recognized`），直接 `node ./node_modules/tsx/dist/cli.mjs`

---

## 3. 改动如何生效

| 途径 | 是否重载本插件代码 | 说明 |
|---|---|---|
| **重启 server 进程** | ✅ 唯一可靠方式 | 生产验证必走这步 |
| 界面停用→启用插件 | ❌ | `setPluginEnabled`（plugin.ts:815）不清 require.cache，`activatePlugin` 见 `activated` 直接 return |
| 修改插件配置 | ❌（对本插件无效） | `refreshPluginRuntimeConfig` 只重跑 main.js 源码，main.js 里 `require('./actions')` 命中全局 require.cache 返回旧模块 |
| 测试 harness | ✅（仅测试进程） | 每次强制 `delete require.cache`，但不影响生产进程 |
| 界面"重装/更新插件" | ⚠️ **禁止** | `installTemplatePlugin` 会从远程/模板源拉文件，**覆盖本地手改的代码** |

---

## 4. 最小单测（不依赖 tsx）

`packages/server/package.json` 是 `"type": "module"`，裸 `node -e "require('./shared')"` 会按 ESM 解析，得到空 namespace `[Module: null prototype] {}`。

按宿主 `plugin.ts:650` 的加载方式（`vm.Script` CJS 包裹）即可：

```bash
cd E:/flow_spaces/packages/server/flow-spaces-data/plugins/libtv
node -e "
const fs = require('fs')
const m = { exports: {} }
new Function('require','module','exports','__filename','__dirname',
  fs.readFileSync('shared.js','utf8'))(require, m, m.exports, __filename, __dirname)
console.log(Object.keys(m.exports))   // 应含 uniqueNodeName / resolveNodeName
"
```

`actions.js` 同理；它是 `module.exports = (t) => [...]`，包一层调用即可拿到 action 数组（mock `t` 用 `(key, fallback) => fallback`）。

---

## 5. LibTV 画布侧检查

用 §2 的 `libtv_node_list` 查看画布现状。示例输出（覆盖 bug 现场——固定名节点只留一份）：

```
节点数: 6
 - 工作流语音
 - 工作流编辑图-ref-2
 - 工作流编辑图-ref-1
 - 编辑测试-SD55
 - 工作流编辑图
 - 工作流生图
```

- **节点名即寻址键**：同名 create/update 会复用并覆盖旧节点。新建节点务必唯一名（本插件已内置 `shared.js` 的 `uniqueNodeName`，默认自动加后缀；action 参数 `reuseNode=true` 可显式恢复固定名复用）
- 更底层的 CLI 直调（绕过插件）：参考 skill `libtv-cli` 的命令手册（`libtv node list`、`libtv project list` 等）

---

## 6. 日志在哪

| 环境 | 位置 |
|---|---|
| harness | 控制台，前缀 `[plugin-test:libtv]` |
| 生产 server | 控制台 `[plugin:workflow.libtv]` 前缀 + 执行记录 step 的 `logs` 数组 |
| CLI 调用层 | `shared.js` 的 `runCli` 每次调用前后都有 `logger.info`（命令、耗时、结果摘要） |
