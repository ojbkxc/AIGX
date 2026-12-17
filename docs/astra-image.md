# 在 AIGX 画图页使用 GPT-6.3 Astra

`gpt-6.3-astra` 接受图片输入，但不会从 Chat Completions 直接返回图片。AIGX 的
`gpt-6.3-astra-image` 是独立的画图入口：上游仍由 Astra 调用
`gpt-image-2.5-flare`，网关把完成的图片转为现有 Images API 的 `data[0].b64_json`。
参考 [OpenAI 生图工具文档](https://developers.openai.com/api/docs/guides/tools-image-generation)。

## 配置

1. 在直连官方 `https://api.openai.com/v1` 的 OpenAI 兼容渠道中，手动添加
   `gpt-6.3-astra-image` 到渠道模型列表。用有生图权限的上游凭证，不设置
   此模型的渠道映射、备用地址或请求体覆盖。网关仅在生图入口映射到 Astra，
   避免把普通聊天转成按次收费。不要把密钥写到文档或版本库。
2. 为 `gpt-6.3-astra-image` 配置正数按次价并上架，向所需分组和 Key 开放。
   如分组采用按次套餐，需要给该模型显式设置套餐按次价；未定价不会发出上游请求。
   不要修改普通 `gpt-6.3-astra` 的价格。
3. 打开「聊天 → 画图」，用允许该模型的 AIGX Key 刷新模型列表，选择
   `gpt-6.3-astra-image`。每次生成一张、使用默认尺寸。普通聊天、编辑和
   MCP 生图不接管此入口。

已有调用方也可向 `POST /v1/images/generations` 发送：

```json
{"model":"gpt-6.3-astra-image","prompt":"一张雨后城市街景","n":1}
```

若返回结果不确定，请先用请求编号查用量，避免重试造成重复生成。
