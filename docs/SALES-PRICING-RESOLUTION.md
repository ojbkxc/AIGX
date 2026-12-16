# 历史销售价格冲突：离线核对清单

此工具只读受支持的 v1 明文备份。先使用 `tools/sales_pricing_preflight.py` 查看定价、映射和旧计价单位的风险；CloudSync 未包含某些记录时，不能认为在线目录也没有这些记录。

1. 在有权查看备份的隔离环境运行 `python3 tools/sales_pricing_resolution.py backup.json`，提取输出中的 `manifest_template`。模板与此份备份中相关的报价记录、原始名称、映射、声明与旧单位标记绑定。
2. 对每项明确选择 `hold`（保留现状待查）、`manual_sale_review`（人工补充或核对独立售价），或 `select_exact_alias_record`（选同一销售名下、确已核实的记录）。第三种必须附该名称下的 `exact_alias_record_id`；其他两种留空。只在人工核对后填写 `verified: true`。
3. 用 `python3 tools/sales_pricing_resolution.py backup.json --manifest-stdin < manifest.json` 验证清单。相关记录或备份类型变化后重新生成；工具不会继承上游售价、校验真实旧单位、修改价格、批准写入或更新历史订单。

报告保留待核对销售名称的原始大小写和空格以区分重复记录，不输出价格值或凭据，不应公开分享。正式应用仍须另行审核、备份并演练回滚；旧数据单位不明时保留现状。
