# Chat 推理档位与签入模型目录

普通聊天（含同一 Chat 组件的会话入口）只读取登录会话有权访问的 `GET /api/models/available`。此端点按原有定价、上架、隐藏状态和用户分组过滤，不另开入口或加权限。仅对已可见条目返回有限的 Chat 协议档位数组 `reasoning_levels`；不返回管理员覆盖内容、来源、路由或渠道配置。只有站点在该模型条目显式配置的档位才发布，不用模型名、前缀、单独的“支持推理”标签或社区目录推断。字段缺失（旧后端）或数组为空时显示“跟随模型”，不发送 `reasoning_effort`。该文案表示不覆盖，不表示关闭思考。

OpenAI 官方 [GPT-6.3 Astra 模型页](https://developers.openai.com/api/docs/models/gpt-6.3-astra) 和[推理指南](https://developers.openai.com/api/docs/guides/reasoning?site_locale=en)列出 `low`、`medium`、`high`、`xhigh`、`max`，不含 `off`、`none`。Responses 使用 `reasoning.effort`，Chat Completions 使用 `reasoning_effort`。官方模型能力不是同名第三方渠道的保障。配置方应确认具体路由接受所声明的值。Chat 的 `xhigh`、`max` 仅在确切的 `gpt-6.3-astra` 条目显式声明时发布；仅在 OpenAI 兼容直连路径且请求名、映射后上游名都确切相同才转发。不会把这两个档位映射成别的值，也不会复制到别名或原生协议桥；不改变既有低/中/高转发、Responses、管理员模型测试或模型本身的行为。本实现不声明 GPT Pro、图片输出、持久会话或第三方服务支持。
