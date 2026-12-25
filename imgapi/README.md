# ImgAPI 生图

服务端使用 Node.js 18+，在插件配置中填写 16 位十六进制密钥 `IMGAPI_CARD_KEY`。生图和续查优先使用当前配置方案，留空时读取服务端同名环境变量。非空但格式错误时会停止请求。仅在可信工作流环境中启用，能执行节点的用户会共享该账户的积分。

- **ImgAPI 生图** 默认使用 G-image 2.6、1K。选择模型，填写提示词，可附 HTTPS 参考图（每行一张）。模型默认参数和限制由客户端处理。Seedream 5.5 可选透明 PNG。
- **等待出图** 返回 `image`、`taskId`、`status`。**仅提交** 可先保存任务 ID，若已直接出图则无需查询。
- **ImgAPI 查询一次**（imgapi_query）只请求一次原任务状态，返回 status 和已完成的图片，不会创建新任务。
- **ImgAPI 续查任务** 输入已有 ID，最多等待约 10 分钟。任务 ID 也会写入运行日志。中断时只运行续查节点。提交结果不明且无 ID 时先核对服务端记录，避免重复扣费。

[官方指南](https://www.imgapi.vip/integration/guide.md) · [client.mjs 原始文件](https://www.imgapi.vip/integration/imgapi-docs-client-20261029.mjs)
