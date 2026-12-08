# 账本（ledger）

读执行日志，统计模型用量，按价目表算参考金额，并给出页面图表。只读，不拦请求，不改宿主任何文件。

## 装之前

- 不需要额外的程序、Python 或网络。
- 它读的是宿主已经写下的两份数据：`logs/executions/**/*.jsonl`（每次模型调用的记录）和 `memory/sessions/*/episodes/*.jsonl`（会话里的累计用量）。没有记录就是空的。

## 怎么装

从插件商店装，或者手动：

```sh
git clone https://github.com/SSSSmallSlimeSmile/whalelife-plugin-ledger plugins/ledger
```

重启宿主后，插件页里会出现「账本」，地址 `/plugins/ledger/`。

## 用起来

### 两个统计口径

| 口径 | 数据源 | 覆盖 | 工具 |
|---|---|---|---|
| 日志 | `logs/executions/**/*.jsonl` 里每一次 `model_result` | 100% | `usage_daily` |
| 会话 | `memory/sessions/*/episodes/*.jsonl` 的 `request_usage` | 约 10% | `ledger_today`、宿主的 `usage_today` |
| 会话累计 | `ctx.sessions.context()` 的全量计数 | 100% | `usage_sessions` |

会话口径每轮对话只写一次（收尾那一笔），一轮里跑了十几次模型也只留最后一次。所以看真实花销用 `usage_daily`，它末尾会带一行对账，写明会话口径覆盖了多少。

### 工具

- `ledger_today`：今天按模型的用量和参考金额（会话口径）
- `usage_daily`：按天、按模型，带缓存命中率、参考金额、账本覆盖率（日志口径）
- `usage_sessions`：每个会话的累计请求与 token

### 页面

- `/plugins/ledger/`：24 小时图（按模型分段）、每日柱、模型排名、会话累计、价目表。卡片、柱图、排名三块各有自己的范围切换（今日 / 近 7 日 / 近 30 日），排名还能在「按 token」和「按金额」之间切。
- `/plugins/ledger/detail`：1 / 7 / 30 天切换加明细表。

数据接口：`/plugins/ledger/data`（会话口径，含按小时）、`/plugins/ledger/log`（日志口径）。

几个数字的读法：

- **缓存命中**是全部模型、所有请求的 `cached` 之和除以 `input` 之和，按 token 量加权，不是各模型命中率的平均。
- **近 30 日**第一次查要扫几千个执行文件，大约 4 秒；页面会先显示「正在统计」。
- **金额**按下面那份价目表重算，单位美元/百万 token，算不出来显示「—」，不猜。

## 设置项

`data/config.json` 里是价目表，字段是 `provider|modelId` 到 `{ input, output, cached }` 的映射，单位美元/百万 token。页面下方可以直接编辑或导入。

表单保存走 `POST /plugins/ledger/save`，成功 303 回 `/plugins/ledger/`；价目表单独走 `POST /plugins/ledger/price`（JSON）。

## 边界

- **只读。** 只读 `logDir` 下的 `*.jsonl`，文件名以 `YYYYMMDD` 开头，按天数先筛再读。唯一会写的是自己的 `data/config.json`。
- **不清日志。** 想清执行日志腾空间，得自己动手，插件不碰。
- **统计范围在读取之前定下。** 普通调用只按自己的会话 id 取一次，不会先列全部会话再过滤；需要全局汇总的视图只出现在 `full` 权限入口和需要登录的插件页面里。

调用者权限不同，能看到的东西不同：

| 调用者权限 | `usage_daily` | `usage_sessions` | `ledger_today` | 对账 |
|---|---|---|---|---|
| `full` | 全部会话的日志 | 全部会话 | 今日各模型用量与金额 | 执行 |
| `ask` / `off` | 只有自己那条会话 | 只有自己那条会话 | 只有本会话 | 跳过，回执写明「对账需要 full 权限」 |

既不是 `full`、又拿不到会话 id 时，直接回「没有可统计的范围」，不返回数据，也不退回读全实例。

**全局视图只开在插件页面**，这些页面要求控制台登录，未登录返回 401。

## 已知短板

- **金额是参考值，不是账单。** 按本地价目表重算，跟服务商实际扣费可能不同。
- **会话口径覆盖低。** 一轮多笔请求只留最后一笔，所以别拿它算总量。
- **近 30 日要扫全部执行文件。** 现在读之前先按文本粗筛，只解析 `model_result` / `context` 两类；文件再多会继续变慢。
- 执行日志被清掉或换机器后，历史统计就没了——它不另存副本。

## 许可与来源

自建插件，没有上游。许可见 [LICENSE](LICENSE)。

版本变更见 [CHANGELOG.md](CHANGELOG.md)。
