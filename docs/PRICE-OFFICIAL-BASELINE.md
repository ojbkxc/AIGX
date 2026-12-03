# 生产模型官方价基准清单（PRICE-OFFICIAL-BASELINE · 定稿 v2）

> 调研日期：2026-12-03 ｜ 定稿：2026-12-03（lead 拍板 v2：加入售价口径）
> 口径：**元 / 百万 token**，输入 / 输出 / 缓存命中。
> **取价规则（lead 定稿）**：官方基准 = 厂商官网真实价，**分档/闲峰一律取闲时·最低档**，只落静态单值（系统计费无时段概念，不做动态）。
> **售价规则（lead 定稿 v2）**：`sale_* = official_* × 0.1`（真 1 折）。official 存官网原值，sale 存 official×0.1。
> 换算：Google Gemini 官方仅给 USD，按 **1 USD ≈ 7.3 CNY** 折算；其余用 CNY 官网价。
> 本文件是**生产配置的唯一依据**；机器可读段见第五节。生产模型清单来自 `/api/pricing/public` 实测（41 个）。

## 一、定稿总表（官方单值，已取闲时/最低档）

| # | 模型名 | 官方 in | 官方 out | 官方 cache | 售价 in(×0.1) | 售价 out(×0.1) | 售价 cache(×0.1) | 取值档位 | 来源 | 置信度 |
|---:|---|---:|---:|---:|---:|---:|---:|---|---|---|
| 1 | deepseek-ai/deepseek-v4-flash | 1.0 | 4.0 | 0.02 | 0.1 | 0.4 | 0.002 | 空闲档 | api-docs.deepseek.com/zh-cn/quick_start/pricing | 中 |
| 2 | deepseek-v4-flash | 1.0 | 4.0 | 0.02 | 0.1 | 0.4 | 0.002 | 空闲档 | 同上 | 高 |
| 3 | deepseek-v4-flash-0731 | 0.95 | 1.68 | 0.91 | — | — | — | 参考价，sale 待定 | openrouter.ai/api/v1/models | 需确认 |
| 4 | deepseek-v4-flash-free | 0 | 0 | 0 | — | — | — | 免费，sale 待定 | —（名称推断） | 需确认 |
| 5 | deepseek-v4-flash-search | 1.0 | 4.0 | 0.02 | 0.1 | 0.4 | 0.002 | 空闲档 | api-docs.deepseek.com/zh-cn/quick_start/pricing | 中 |
| 6 | deepseek-v4-pro | 4.5 | 13.5 | 0.15 | 0.45 | 1.35 | 0.015 | 空闲档 | 同上 | 高 |
| 7 | deepseek-v4-pro-0813 | 4.5 | 13.5 | 0.15 | 0.45 | 1.35 | 0.015 | 空闲档 | 同上 | 高 |
| 8 | deepseek-v4.1-flash | 1.0 | 4.0 | 0.02 | 0.1 | 0.4 | 0.002 | 空闲档 | 同上 | 高 |
| 9 | gemini-2.5-flash | 2.19 | 18.25 | 0.22 | 0.219 | 1.825 | 0.022 | $0.30/$2.50/$0.03×7.3 | cloud.google.com/vertex-ai/generative-ai/pricing | 高 |
| 10 | gemini-2.5-flash-lite | 0.73 | 2.92 | 0.07 | 0.073 | 0.292 | 0.007 | $0.10/$0.40/$0.01×7.3 | 同上 | 高 |
| 11 | gemini-2.5-flash-thinking | 2.19 | 18.25 | 0.22 | 0.219 | 1.825 | 0.022 | 同 2.5 Flash | 同上 | 中 |
| 12 | gemini-2.5-pro | 9.13 | 73.00 | 0.91 | 0.913 | 7.3 | 0.091 | ≤200K 档×7.3 | 同上 | 高 |
| 13 | glm-4.7 | 2 | 8 | 0.4 | 0.2 | 0.8 | 0.04 | [0,32K)+输出[0,0.2K) 低档 | docs.bigmodel.cn/cn/guide/start/pricing | 高 |
| 14 | glm-4.7-flash | 0 | 0 | 0 | 0 | 0 | 0 | 全免费 | 同上 | 高 |
| 15 | glm-5 | 4 | 18 | 1.0 | 0.4 | 1.8 | 0.1 | [0,32K) 低档 | 同上 | 高 |
| 16 | glm-5-turbo | 5 | 22 | 1.2 | 0.5 | 2.2 | 0.12 | [0,32K) 低档 | 同上 | 高 |
| 17 | glm-5.2 | 8 | 28 | 2 | 0.8 | 2.8 | 0.2 | 单一档 | 同上 | 高 |
| 18 | glm-5.3 | 8 | 28 | 2 | 0.8 | 2.8 | 0.2 | 单一档 | 同上 | 高 |
| 19 | glm-5.3-flash | 0.8 | 2.8 | 0.23 | 0.08 | 0.28 | 0.023 | 标准价（非五折） | 同上 | 高 |
| 20 | glm-5v-turbo | 5 | 22 | 1.2 | 0.5 | 2.2 | 0.12 | [0,32K) 低档 | 同上 | 高 |
| 21 | hy3-preview | 0.60 | 2.41 | 0.15 | — | — | — | 参考价（OpenRouter 闲时），sale 待定 | openrouter.ai/api/v1/models | 需确认 |
| 22 | hy3-preview-agent | 0.60 | 2.41 | 0.15 | — | — | — | 参考 hy3，sale 待定 | 参考 hy3 | 需确认 |
| 23 | kimi-k2.6 | 6.50 | 27.00 | 1.10 | 0.65 | 2.7 | 0.11 | 单一档 | platform.kimi.com/docs/pricing/chat | 高 |
| 24 | kimi-k3 | 20.00 | 100.00 | 2.00 | 2.0 | 10.0 | 0.2 | 单一档 | 同上 | 高 |
| 25 | mimo-v2.5 | 1.00 | 2.00 | 0.02 | — | — | — | 已下线转 v2.6-flash，sale 待定 | mimo.mi.com/docs/en-US/price/pay-as-you-go | 需确认 |
| 26 | mimo-v2.5-pro | 3.00 | 6.00 | 0.025 | — | — | — | 已下线转 v2.6-pro，sale 待定 | 同上 | 需确认 |
| 27 | mimo-v2.6-flash | 1.00 | 2.00 | 0.02 | 0.1 | 0.2 | 0.002 | 单一档 | 同上 | 高 |
| 28 | minimax-m3 | 2.10 | 8.40 | 0.42 | 0.21 | 0.84 | 0.042 | ≤512K 五折价 | platform.minimaxi.com/document/price | 高 |
| 29 | qwen3.7-max | 12 | 36 | 2.4 | 1.2 | 3.6 | 0.24 | 单一档 | help.aliyun.com/zh/model-studio/qwen3-7-max | 高 |
| 30 | qwen3.7-plus | 2 | 8 | 0.4 | 0.2 | 0.8 | 0.04 | ≤256K 低档 | help.aliyun.com/zh/model-studio/qwen3-7-plus | 高 |
| 31 | qwen3.8-flash | 0.8 | 2.7 | 0.1 | 0.08 | 0.27 | 0.01 | 单一档 | help.aliyun.com/zh/model-studio/qwen3-8-flash | 高 |
| 32 | qwen3.8-max | 12 | 36 | 1.5 | 1.2 | 3.6 | 0.15 | 单一档 | help.aliyun.com/zh/model-studio/qwen3-8-max | 高 |
| 33 | raccoon-090dd3 | null | null | null | — | — | — | 无公开价 | — | 需确认 |
| 34 | raccoon-19b265 | null | null | null | — | — | — | 无公开价 | — | 需确认 |
| 35 | raccoon-405a1c | null | null | null | — | — | — | 无公开价 | — | 需确认 |
| 36 | sn-deepseek-v4-1-flash-1017 | 1.0 | 4.0 | 0.02 | — | — | — | 参考 DeepSeek 空闲档，sale 待定 | 参考 api-docs.deepseek.com | 需确认 |
| 37 | sn-glm-5-3 | 8 | 28 | 2 | — | — | — | 参考智谱 GLM-5.3，sale 待定 | 参考 docs.bigmodel.cn | 需确认 |
| 38 | sn-qwen4-max | 10 | 30 | null | — | — | — | 参考阿里 qwen4-max，cache 无公开价 | 参考 help.aliyun.com/zh/model-studio/qwen4-max | 需确认 |
| 39 | sn-sensenova-6-8-flash | null | null | null | — | — | — | 商汤自研积分制 | platform.sensenova.cn | 需确认 |
| 40 | sn-sensenova-6-8-flash-lite | null | null | null | — | — | — | 同上 | 同上 | 需确认 |
| 41 | spark-x2.6 | 0.9 | 3.6 | 0.08 | 0.09 | 0.36 | 0.008 | 限时 6 折价 | xinghuo.xfyun.cn/sparkapi | 高 |

> 售价列 `—` = 该模型属 14 个「需确认」项，`sale_*` 暂留 null，待 lead 定（建议值见第三节）。
> 分档/闲峰模型一律取最低档单值；限时促销价按当前官网挂牌价取。

## 二、校准锚点结论（已定案）

用户原口径：`deepseek-v4.1-flash` 现价 0.3/0.6 = 官方 1 折 → 反推官方 3.0/6.0/0.025。**该反推错误**（3.0/6.0/0.025 恰为小米 MiMo-V2.6-Pro 价，非 DeepSeek 价）。

**定案（v2）**：
- 官方基准 = DeepSeek 官网**空闲档 1.0 / 4.0 / 0.02**（高峰 2.0/8.0/0.04，不取）。
- 售价 = 官方 × 0.1 = **0.1 / 0.4 / 0.002**（原生产价 0.3/0.6 需改为这组）。
- 售价/official = 0.1 → 徽标「官方价 1 折」（前端 `officialDealOf` 容差 0.005 可命中）。
- 连带：前端种子 `frontend/src/lib/officialPricing.ts` 的 `input: 3.0` 应改为 **1.0**（由前端线处理，本清单只记录结论）。

## 三、需确认项（14 个内部名，待用户/lead 最终确认）

生产配置时这些**先跳过**（sale=null）。下表给「建议官方参考价」与「建议售价 = 参考×0.1」，供 lead 决定是否采用。

| 模型 | 建议官方 in/out/cache | 建议售价 in/out/cache（×0.1） | 依据 / 原因 |
|---|---|---|---|
| deepseek-v4-flash-0731 | 0.95 / 1.68 / 0.91 | 0.095 / 0.168 / 0.091 | 官方快照已下线，取 OpenRouter 第三方价（$0.13/$0.23/0.125×7.3） |
| deepseek-v4-flash-free | 0 / 0 / 0 | 0 / 0 / 0 | 官方无独立 free 条目，按名称推断免费 |
| hy3-preview | 0.60 / 2.41 / 0.15 | 0.06 / 0.241 / 0.015 | 腾讯混元迁 TokenHub，官网未列；取 OpenRouter 闲时档 |
| hy3-preview-agent | 0.60 / 2.41 / 0.15 | 0.06 / 0.241 / 0.015 | 无独立价，参考 hy3 |
| mimo-v2.5 | 1.00 / 2.00 / 0.02 | 0.1 / 0.2 / 0.002 | 小米 2026-10-21 下线，转 v2.6-flash 计费 |
| mimo-v2.5-pro | 3.00 / 6.00 / 0.025 | 0.3 / 0.6 / 0.0025 | 已下线，转 v2.6-pro 计费 |
| raccoon-090dd3 | 无 | 无 | 小浣熊内部 ID，App 订阅/积分制，无公开 ¥ 单价 |
| raccoon-19b265 | 无 | 无 | 同上 |
| raccoon-405a1c | 无 | 无 | 同上 |
| sn-deepseek-v4-1-flash-1017 | 1.0 / 4.0 / 0.02 | 0.1 / 0.4 / 0.002 | 商汤转售 DeepSeek V4.1 Flash 1017，积分制；参考 DeepSeek 空闲档 |
| sn-glm-5-3 | 8 / 28 / 2 | 0.8 / 2.8 / 0.2 | 商汤转售 GLM-5.3，积分制；参考智谱 |
| sn-qwen4-max | 10 / 30 / 无 | 1.0 / 3.0 / 无 | 商汤转售 Qwen4-Max，积分制；参考阿里，cache 无公开价 |
| sn-sensenova-6-8-flash | 无 | 无 | 商汤日日新自研，积分制（滚动 5h/周窗口），无 ¥/百万 单价 |
| sn-sensenova-6-8-flash-lite | 无 | 无 | 同上 |

## 四、关键说明

1. **DeepSeek 分闲/峰**：取空闲档（1.0/4.0/0.02；pro 4.5/13.5/0.15），不做动态。
2. **智谱多档**：GLM-4.7 / GLM-5 / GLM-5-Turbo / GLM-5V-Turbo 按输入（及输出）长度分档，取最低档；GLM-4.7-Flash 免费。
3. **阿里 Qwen 分档**：qwen3.7-plus 256K 以上翻倍，取 ≤256K 低档；qwen4-max 缓存单价阿里公开页未直接列（sn-qwen4-max cache=null）。
4. **Gemini**：无 CNY 官网价，全按 USD→CNY 7.3；2.5-pro 取 ≤200K 档。
5. **商汤 `sn-*`、小浣熊 `raccoon-*`**：积分/订阅制，无 ¥/百万 公开单价，给参考价或 null。
6. **小米 MiMo V2.5 / V2.5-Pro**：2026-10-21 已下线，生产仍挂旧名，需确认是否改映射 v2.6。
7. **售价口径**：所有已确认模型 sale = official×0.1；14 个待确认项 sale=null 待定。

## 五、机器可读最终基准（verify 生产配置直接照抄）

字段：`model_name, official_input, official_output, official_cache, sale_input, sale_output, sale_cache`（单位 元/百万 token）。
- 27 个已确认模型：official 与 sale 均有值，sale = official×0.1。
- 14 个「需确认」模型：`sale_*` 一律 `null`（先跳过）；official 列有值的为**参考价（未确认）**，无值为 null。建议值见第三节。

```json
[
  {"model_name": "deepseek-ai/deepseek-v4-flash", "official_input": 1.0, "official_output": 4.0, "official_cache": 0.02, "sale_input": 0.1, "sale_output": 0.4, "sale_cache": 0.002},
  {"model_name": "deepseek-v4-flash", "official_input": 1.0, "official_output": 4.0, "official_cache": 0.02, "sale_input": 0.1, "sale_output": 0.4, "sale_cache": 0.002},
  {"model_name": "deepseek-v4-flash-0731", "official_input": 0.95, "official_output": 1.68, "official_cache": 0.91, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "deepseek-v4-flash-free", "official_input": 0.0, "official_output": 0.0, "official_cache": 0.0, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "deepseek-v4-flash-search", "official_input": 1.0, "official_output": 4.0, "official_cache": 0.02, "sale_input": 0.1, "sale_output": 0.4, "sale_cache": 0.002},
  {"model_name": "deepseek-v4-pro", "official_input": 4.5, "official_output": 13.5, "official_cache": 0.15, "sale_input": 0.45, "sale_output": 1.35, "sale_cache": 0.015},
  {"model_name": "deepseek-v4-pro-0813", "official_input": 4.5, "official_output": 13.5, "official_cache": 0.15, "sale_input": 0.45, "sale_output": 1.35, "sale_cache": 0.015},
  {"model_name": "deepseek-v4.1-flash", "official_input": 1.0, "official_output": 4.0, "official_cache": 0.02, "sale_input": 0.1, "sale_output": 0.4, "sale_cache": 0.002},
  {"model_name": "gemini-2.5-flash", "official_input": 2.19, "official_output": 18.25, "official_cache": 0.22, "sale_input": 0.219, "sale_output": 1.825, "sale_cache": 0.022},
  {"model_name": "gemini-2.5-flash-lite", "official_input": 0.73, "official_output": 2.92, "official_cache": 0.07, "sale_input": 0.073, "sale_output": 0.292, "sale_cache": 0.007},
  {"model_name": "gemini-2.5-flash-thinking", "official_input": 2.19, "official_output": 18.25, "official_cache": 0.22, "sale_input": 0.219, "sale_output": 1.825, "sale_cache": 0.022},
  {"model_name": "gemini-2.5-pro", "official_input": 9.13, "official_output": 73.0, "official_cache": 0.91, "sale_input": 0.913, "sale_output": 7.3, "sale_cache": 0.091},
  {"model_name": "glm-4.7", "official_input": 2.0, "official_output": 8.0, "official_cache": 0.4, "sale_input": 0.2, "sale_output": 0.8, "sale_cache": 0.04},
  {"model_name": "glm-4.7-flash", "official_input": 0.0, "official_output": 0.0, "official_cache": 0.0, "sale_input": 0.0, "sale_output": 0.0, "sale_cache": 0.0},
  {"model_name": "glm-5", "official_input": 4.0, "official_output": 18.0, "official_cache": 1.0, "sale_input": 0.4, "sale_output": 1.8, "sale_cache": 0.1},
  {"model_name": "glm-5-turbo", "official_input": 5.0, "official_output": 22.0, "official_cache": 1.2, "sale_input": 0.5, "sale_output": 2.2, "sale_cache": 0.12},
  {"model_name": "glm-5.2", "official_input": 8.0, "official_output": 28.0, "official_cache": 2.0, "sale_input": 0.8, "sale_output": 2.8, "sale_cache": 0.2},
  {"model_name": "glm-5.3", "official_input": 8.0, "official_output": 28.0, "official_cache": 2.0, "sale_input": 0.8, "sale_output": 2.8, "sale_cache": 0.2},
  {"model_name": "glm-5.3-flash", "official_input": 0.8, "official_output": 2.8, "official_cache": 0.23, "sale_input": 0.08, "sale_output": 0.28, "sale_cache": 0.023},
  {"model_name": "glm-5v-turbo", "official_input": 5.0, "official_output": 22.0, "official_cache": 1.2, "sale_input": 0.5, "sale_output": 2.2, "sale_cache": 0.12},
  {"model_name": "hy3-preview", "official_input": 0.6, "official_output": 2.41, "official_cache": 0.15, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "hy3-preview-agent", "official_input": 0.6, "official_output": 2.41, "official_cache": 0.15, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "kimi-k2.6", "official_input": 6.5, "official_output": 27.0, "official_cache": 1.1, "sale_input": 0.65, "sale_output": 2.7, "sale_cache": 0.11},
  {"model_name": "kimi-k3", "official_input": 20.0, "official_output": 100.0, "official_cache": 2.0, "sale_input": 2.0, "sale_output": 10.0, "sale_cache": 0.2},
  {"model_name": "mimo-v2.5", "official_input": 1.0, "official_output": 2.0, "official_cache": 0.02, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "mimo-v2.5-pro", "official_input": 3.0, "official_output": 6.0, "official_cache": 0.025, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "mimo-v2.6-flash", "official_input": 1.0, "official_output": 2.0, "official_cache": 0.02, "sale_input": 0.1, "sale_output": 0.2, "sale_cache": 0.002},
  {"model_name": "minimax-m3", "official_input": 2.1, "official_output": 8.4, "official_cache": 0.42, "sale_input": 0.21, "sale_output": 0.84, "sale_cache": 0.042},
  {"model_name": "qwen3.7-max", "official_input": 12.0, "official_output": 36.0, "official_cache": 2.4, "sale_input": 1.2, "sale_output": 3.6, "sale_cache": 0.24},
  {"model_name": "qwen3.7-plus", "official_input": 2.0, "official_output": 8.0, "official_cache": 0.4, "sale_input": 0.2, "sale_output": 0.8, "sale_cache": 0.04},
  {"model_name": "qwen3.8-flash", "official_input": 0.8, "official_output": 2.7, "official_cache": 0.1, "sale_input": 0.08, "sale_output": 0.27, "sale_cache": 0.01},
  {"model_name": "qwen3.8-max", "official_input": 12.0, "official_output": 36.0, "official_cache": 1.5, "sale_input": 1.2, "sale_output": 3.6, "sale_cache": 0.15},
  {"model_name": "raccoon-090dd3", "official_input": null, "official_output": null, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "raccoon-19b265", "official_input": null, "official_output": null, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "raccoon-405a1c", "official_input": null, "official_output": null, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "sn-deepseek-v4-1-flash-1017", "official_input": 1.0, "official_output": 4.0, "official_cache": 0.02, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "sn-glm-5-3", "official_input": 8.0, "official_output": 28.0, "official_cache": 2.0, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "sn-qwen4-max", "official_input": 10.0, "official_output": 30.0, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "sn-sensenova-6-8-flash", "official_input": null, "official_output": null, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "sn-sensenova-6-8-flash-lite", "official_input": null, "official_output": null, "official_cache": null, "sale_input": null, "sale_output": null, "sale_cache": null},
  {"model_name": "spark-x2.6", "official_input": 0.9, "official_output": 3.6, "official_cache": 0.08, "sale_input": 0.09, "sale_output": 0.36, "sale_cache": 0.008}
]
```

> 说明：14 个「需确认」项的 official 列若为非 null，均为**未确认参考价**；sale 一律 null。verify 生产配置时这 14 项先跳过，待 lead 从第三节选定建议价（或保持跳过）。

## 六、抓取方法与失败记录

- 智谱/月之暗面/阿里/商汤/腾讯/火山/百度等站点直连 TLS 握手失败（`schannel SSL/TLS handshake failed`），改用 `https://r.jina.ai/<url>` 阅读代理抓取成功。
- Google Gemini：`ai.google.dev/...` 301 跳转 `aistudio.google.com/docs/pricing`，2.5 Pro/Flash 标准档在 Vertex AI 定价页取到完整行。
- 智谱 `open.bigmodel.cn/pricing` 首屏只有 GLM-5.4/5.3-Flash，完整表在 `docs.bigmodel.cn/cn/guide/start/pricing`。
- 商汤 `sensenova.cn/pricing` 与 `/doc?path=/price/...` 均 404，从 `platform.sensenova.cn/` 确认积分制、无公开单价。
- 腾讯混元旧定价页未列 hy3，提示迁往 TokenHub。
- OpenRouter（`openrouter.ai/api/v1/models`）仅作第三方交叉参考，不作官方价来源。
