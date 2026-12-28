# Seko 画布与短剧

在运行 Flow Spaces 服务的同一用户下安装官方 seko@seko，并执行 `codex mcp login seko`。使用支持 `mcpServer/tool/call` 的 Codex CLI，已测试 0.180.0-alpha.5.1。每次调用启动临时 Codex app-server，复用本地授权，不发起模型对话。仅在可信的个人环境启用，运行工作流的人可以使用该账号。

1. 运行「列出画布」，从 data.canvases 获取画布 ID。运行「查看工具与参数」获取实时 inputSchema。
2. 用「列出模型」和「查询模型参数」查询 generate_image、generate_omni_video 或 generate_image_to_video，按模型要求填写画幅、分辨率等编号。参考节点来自同一画布。
3. 短剧使用「列出短剧模型」和「准备导入短剧分镜」。storyboard 按 import_storyboard 的 schema 填 JSON 数组。其他开放工具使用「调用其他工具」，传工具名和 JSON 对象。
4. 每个新操作使用唯一幂等键。success 仅表示工具调用成功。在工作流弹出的 Seko 官方卡片内核对参数与积分，再确认或取消。卡片最多等待 30 分钟。关闭弹窗只会停止本地等待，需要取消远端操作时使用卡片内的取消按钮。旧版宿主可把 resume 发送到 Codex 恢复卡片。不要重复创建或提前轮询。
5. 确认后用 operation_id 查询生成记录，再用 task_id 查询任务。短剧使用「查询短剧任务」。
