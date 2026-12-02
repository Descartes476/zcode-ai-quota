# zcode-ai-quota

ZCode 插件：一条命令查完所有 AI provider 的额度，并**区分它是订阅制 coding plan
还是计量计费**。dsh-ai-quota 移植成 ZCode 原生 MCP 插件（数据与覆盖项自动迁移）。

```
AI 额度 · 3/3 个 provider 可用 · 18:05:10

● DeepSeek 账号 — 计量 · 置信度 95%
  deepseek-account · https://platform.deepseek.com · 登录态
  余额 ¥46.65（赠金 ¥37.94 / 充值 ¥8.71） · 可用 · 累计消费 ¥124.26

● GLM Coding（国内） — 订阅制 coding plan · 置信度 98%
  套餐 GLM Coding Lite（lite · quarterly · 2026-12-28 续订）
  周窗口     █████████░  88%  8,897 / 10,000 学分   5 天后重置

● 公司AI网关 — 计量 · 置信度 92%
  已用 ¥23.62（US$3.28 × 7.2） · 上限≈无上限
  日额度  ░░░░░░░░░░   —  — / ¥20.00
  月额度  ██░░░░░░░░  16%  ¥23.62 / ¥150.00   [修正]
```

## 装到 ZCode

```powershell
node install.mjs          # 拷进 local-marketplace 并注册、启用
```

重启 ZCode 后：说「**看看我的额度**」→ Agent 调 `quota_report`；侧栏「AI 额度」面板
自动弹出（工具带 `_meta.ui`）。面板支持：上次查询时间、全部查询、逐卡后台刷新
（manualOnly 的网关不自动查）、月额度「修正」内联输入框、深浅双主题。

## MCP 工具（server 名 `ai-quota`，全部带 `_meta.ui`）

| 工具 | 说明 | 外部请求 |
|---|---|---|
| `quota_report` | 文本报告（terms 过滤、refresh 绕过缓存）——`/quota` 的等价物 | 查询 |
| `quota_snapshot` | 上次快照 JSON + known 清单（含 manualOnly 标记） | 无 |
| `quota_refresh_one` | 单卡刷新并回快照（串行锁防并发覆盖） | 仅该账户 |
| `quota_refresh_all` | 全部重查覆盖快照 | 全部 |
| `quota_correct_monthly` | 月额度纠正：carryOver = 目标 − 台账实测，写覆盖项、快照立即生效 | 无 |

## 支持的 provider

| type | 端点 | 内容 | 判定 |
|---|---|---|---|
| `deepseek-account` | `/api/v0/users/get_user_summary`（DSH 登录态） | 充值/赠金/累计消费 | 计量 |
| `chatgpt` | `wham/usage`（Codex 登录态 `~/.codex/auth.json`） | 5h/周窗口 + 重置卡 | 订阅制 |
| `zai-coding` | `quota/limit` + `subscription/list` | 窗口用量、套餐 | 订阅制 |
| `litellm` | `/key/info`，403 退化 1-token chat 读 `x-litellm-*` 头 | spend/max_budget + carryOver + spendScope | 计量 |
| `openai` | 组织 costs（Admin key） | 今日/本月金额 | 计量 |
| `deepseek` | `/user/balance` | 余额/赠金/充值 | 计量 |

自动发现：环境变量标准名、凭证库 refs、`~/.dsh/profiles/*/cordis.patch.yml` 的
providers 段、DSH DeepSeek 登录态、Codex 登录态。

## 网关额度口径（spendScope）

| spendScope | 日额度 | 月额度 |
|---|---|---|
| `'day'`（网关每天重置） | 计数读数本身 | 本月每个业务日「最后一次计数」之和（同日取最大） |
| `'month'`（按月重置） | 本地台账增量 | 计数读数本身 |
| 不配（纯累计值） | 本地台账增量 | 本地台账增量 + carryOver |

- `dayStartHour: 8` → 业务日从 08:00 起算（网关每天 08:00 刷新计数时配它）；
- `carryOver: { month: "YYYY-MM", amount }` → 补录启用前的花费，**跨月自动失效**；
- `captureAt: "20:00"` → 每日定时抓取 + 启动补抓（错过且业务日未重置才补），timer `unref`；
- 没有完整采样基线时显示 `—`，不用 0 冒充。

## 数据与迁移

- 数据根：`<ZCODE_PLUGIN_DATA>/ai-quota/`（默认 `~/.zcode/plugin-data/ai-quota/`）
  — `state.json` 台账 / `last.json` 快照 / `overrides.json` 覆盖项 / `config.json` 显式账户；
- 首次读取若本地没有而 DSH 有（`~/.dsh/ai-quota-state.json` / `ai-quota-last.json` /
  `ai-quota.json`）→ 整文件复制迁移，**不动 DSH 原件**；
- 覆盖项合并：DSH `ai-quota.json` 只读作底 + 本机 overrides.json 按账户优先
  （`{...legacy[id], ...zcode[id]}`）；`writeOverrides` 只写 ZCode 文件。

## 开发

```powershell
node --test                 # 引擎 + 移植层 + server 协议 + stdio 帧（fixture 驱动，不联网）
node test/panel-host.mjs    # HTTP 包装真实 createMethodHandler + 模拟宿主，浏览器截图核对
node scripts/live-check.mjs # 用本机真实凭证跑一遍（DeepSeek 登录态 / Codex / GLM / 网关）
```

零依赖：Node ≥ 18，无 npm install。

## 桌面端部署注意（宿主壳模式）

侧栏面板（MCP App surface）在 ZCode 桌面端要求 MCP server 通过**官方宿主壳**启动：

```
command: <ZCode桌面安装目录>/ZCode.exe（或 ZCode Preview.exe）
args:    [<同目录>/resources/glm/zcode.cjs, "__zcode-plugin-host", "${ZCODE_PLUGIN_ROOT}/server/server.mjs"]
env:     { ELECTRON_RUN_AS_NODE: "1", ZCODE_PLUGIN_ID: "<name>@<marketplace>" }
```

直接 `node server/server.mjs` 工具调用一切正常，但面板会报 **"MCP App connection is unavailable"**
（面板沙箱由 `plugin-ui-bridge.prepareSandbox` 建立，只有宿主壳提供）。

- CLI 场景不受影响，`node` 直启即可；
- 本仓库的 `install.mjs`（在 local-marketplace 目录）装完会自动把缓存副本的 manifest 改写成宿主壳模式，源码保持可移植；
- 另注意：宿主壳不依赖系统 Node；但若走 `node` 直启（CLI），需要机器上有 Node ≥ 18。
