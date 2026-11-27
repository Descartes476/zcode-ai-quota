---
name: quota
description: 查询 AI provider 额度的工具用法：什么时候用哪个工具、修正月额度的时机
---

# AI 额度（zcode-ai-quota）

用户问「我的额度」「还剩多少」「网关这个月用了多少」时，用下面这些 MCP 工具（server 名 `ai-quota`）。
凭证从环境变量 / `~/.dsh/.credentials.yaml` refs / 登录态自动解析，任何输出都不含明文。

## 工具速查

| 工具 | 用途 | 外部请求 |
|---|---|---|
| `quota_report` | 文本报告（所有 provider 的额度+模式判定） | 有（5 分钟缓存内不重复打） |
| `quota_snapshot` | 上次快照 JSON + 账户清单 | **无** |
| `quota_refresh_one` | 只重查一家，并回快照 | 有（仅这一家） |
| `quota_refresh_all` | 全部重查并覆盖快照 | 有（全部） |
| `quota_correct_monthly` | 月额度手动修正（写 carryOver） | 无 |

## 用法建议

- 「看看我的额度」→ `quota_report`（不带参数）。结果里每个 provider 标了
  **订阅制 coding plan / 计量** 与置信度，照着念就行。
- 想省流量先 `quota_snapshot` 看上次结果；快照超过用户可接受的时间再 `refresh`。
- `terms` 过滤：`{"terms": ["网关"]}` 只报匹配的（匹配 id/label/type）。
- `manualOnly: true` 的账户（要发探测请求的网关）不会出现在自动查询里，
  报告里它们要么用上次快照、要么标「未查询」——需要的话对它单独 `quota_refresh_one`。

## 月额度修正

网关这类「人工设的 150/月」账户，接口查不到额度，靠本地台账估算；
启用插件之前的花费没有基线。对着网关后台看到实际值后：

```
quota_correct_monthly { id: "公司ai网关", monthly: 87.5 }
```

会自动写 `carryOver = 目标值 − 台账实测`（只对本月生效，跨月自动失效），
并把快照里该账户的「月额度」窗口立即改成新值。用户在面板「修正」按钮里做的就是同一件事。

## 数据

- 数据根：`<ZCODE_PLUGIN_DATA>/ai-quota/`（state.json 台账 / last.json 快照 /
  overrides.json 覆盖项 / config.json 显式账户）。
- 首次使用自动从 DSH 老插件（`~/.dsh/ai-quota-*.json`）迁移；DSH 的
  `ai-quota.json` 覆盖项永远只读，本机 overrides.json 才可写。
- 不要手改数据文件；修正与刷新都走工具。
