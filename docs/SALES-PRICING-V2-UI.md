# 批量基础价与模型倍率：管理端接入条件

本设计包含 V2 写入与管理员目录的读合同。**在页面单独接入并验证前，这两个入口维持隐藏**；批量上下架（V1）不受影响。

## 读合同与就绪条件

管理员 `GET /api/pricing?include_relationships=true` 继续保留原有 `data`、`sales_catalog` 和 V1 marker。同时附带下面的 V2 合同：

```ts
interface PricingBatchCapability {
  version: 2;
  base_prices: 'ready' | 'unavailable';
  model_ratios: 'ready' | 'unavailable';
}
interface RawModelRatio {
  model_name: string;
  state: 'configured' | 'absent' | 'conflict';
  value?: number;  // 仅 configured 时必填；明确保存的 0 和 1 不得隐藏。
}
// [仅 admin] 同一个响应顶层：
// pricing_batch_capability?: PricingBatchCapability
// model_ratio_expectations?: RawModelRatio[]  // 优先投影到当前已核实的对外销售名。
```

- 客户/public 接口不得附带该投影。消费者仅接收严格的 `version === 2`；版本未知、缺失或 V1 marker 永远不能授权 V2 操作。读路径只在管理目录启用。
- 服务器只在存储加载并核实后将相应域标为 `ready`。启动失败、损坏、加载中或持久化结果未知均不是空目录。倍率域需要独立的已加载状态；遇到 verified missing ratio key 时，清除旧内存快照后才可确认 absent。相应 V2 写入口也必须在服务端拒绝未就绪状态，不能只依赖隐藏按钮。如果无法确认倍率目录或销售名来源，服务端省略倍率投影，客户端显示未知。
- 已确认同名规则：trim + ASCII case fold；冲突不能选取某一条，Unicode 字符不做大小写折叠。返回 `absent` 才能发送 `expected: null`；缺少该模型行、缺少投影、无效值、候选重复、异常响应一律 unknown。仅支持正面对外销售名，不复制上游倍率。
- 不从公开 `model_ratio`（有效值）或现有 `GET /api/ratios`（缺少持久性完整状态）取 CAS 比对值。这样也无需为定价页额外下发分组倍率。

## 交互及提交约束

在管理员价格目录中提供两个单独入口「批量调基础价」「批量调模型倍率」，不共用对比勾选、上下架状态或请求。每批 1–50 个明确模型，选择范围遵守当前搜索/筛选；无「全部应用」和无默认填写；管理员退出管理视图或列数据刷新后必须重新核对变化。草稿与确认分开。

**基础价**：仅纳入唯一且已确认的 token/count 售价记录。复用完整原始记录校验，检查 12 个字段（含 null 字段、上下架值、创建/更新时间）；不能依赖 UI 换算或补零。分别按量（CNY/百万 Token）与按次（CNY/次）显示。按量输入、输出、缓存各有「保持／设置」，仅缓存增加「清除」；按次只有基础入价，不涉及单独的套餐按次价。空白输入不是 0 或清除。设置时严格解析十进制并校验 0–1,000,000,000，禁止无变更、类型不适用、或收费行有效基础价全变为零。以逐项原值 → 新值展示实际变更，不展示预计最终账单。请求仅为 `{capability_version:2,base_price_changes:[{model,expected,patch}]}`。

**模型倍率**：仅纳入唯一已确认的销售名和原始倍率状态。逐项显示「显式 ×n」「未覆盖」「存在冲突」或「未知」；后两者禁止提交。拟清除时显示「清除此对外名的显式覆盖，最终倍率取决于匹配规则」：正式销售计费按销售名读取；历史兼容路径可能另有匹配行为。此处不预报最终计费倍率，也不保证 ×1。手动设置只收有限正数；旧显式 0 仍须如实显示，不能批量新增 0。保持与清除不同，不混入分组倍率、工单或其他定价设置。请求仅为 `{capability_version:2,model_ratio_changes:[{model,expected,value}]}`；`expected:null` 只表示已确认无覆盖，`value:null` 只表示明确清除。

确认前重新核对资格、版本、读域就绪状态、唯一身份、完整旧值和实际字段变动；已确认的 expectation 若不同，不替换成新值后自动送出，必须回到审核。连点仅提交一次。根据服务器逐条按 `model` 渲染结果，校验响应 `data.capability_version === 2`、唯一键及请求项逐一相符。即使顶层 `success:false` 仍核对有效结果。支持 `applied`、`unchanged`、`stale`、`missing`、`ambiguous`、`invalid_existing_price`、`unsafe_zero_price`、`storage_unknown`、`not_attempted`。未知响应视为结果未知，不显示「本批未写入」。刷新报价和原始期望，绝不自动重试旧批次。不得把基础价逐键写入与倍率共享 KV 写入说成共同事务；倍率持久化结果未知时，共享写入的所有参与项都不得报告成功。

## 接入验收

1. 非管理员不读取 V2 投影；缺能力/旧能力/未知版本、加载或部分失败不得提交，V1 列表行为不变。
2. 仅提交明确选定的 1–50 项；复核显示原值与修改，未勾选、未设置、冲突、重复、无改动行均不进入 payload。
3. 按量单位与按次单位不可混用；null 和省略语义分开，按次不得发输出/缓存，不能借空值或全零转免费；请求不含上架、官方价、套餐按次或分组倍率字段。
4. 倍率覆盖缺失、显式 0、显式 1、大小写冲突和未加载分别测试，只有 verified absent 可发 `expected:null`；清除不显示「恢复 1 倍」。
5. 确认期间记录、marker 或 readiness 变化时取消确认；价格 stale/ahead、`unsafe_zero_price`、存储未知以及倍率共享写入未知分别展示。包括部分成功、HTTP 非成功/丢失响应、不匹配回包均不自动重新发送。
6. 服务端覆盖首次加载失败、不完整读取、已确认缺省、同名冲突、持久化未知后的拒写和运维重新加载；前端覆盖窄屏表单、键盘选项、取消零写入及无并发重复提交。
