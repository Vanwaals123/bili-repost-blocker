# BiliPai 规则插件

适用于 Android 客户端 [BiliPai](https://github.com/jay3-yy/BiliPai)，基于它的 JSON 规则插件系统（`core/plugin/json/JsonRulePlugin.kt`）。

## 两个版本，按需选

| 文件 | 行为 | 什么时候用 |
|---|---|---|
| `brb-feature-guard.json` | 强特征直接 **隐藏** | 默认用这个 |
| `brb-feature-watch.json` | 只打标签/折叠，**不隐藏** | 先跑几天看看准不准 |
| `brb-feature-guard.bpx.json` | 同上，新 `.bpx` 格式 | BiliPai 支持 bpx 导入时用 |
| `brb-mid-blocklist.json` | 按 mid 精确屏蔽 | 配合网页端导出的名单 |

两个 `.json` 和 `.bpx.json` 内容等价，区别只是外层包装：`.json` 带 `"type": "feed"` 走旧版 `JsonRulePlugin` 路径，`.bpx.json` 带 `bpxVersion / mounts / author` 走 bpx 路径。哪份能导入成功就用哪份。

## 装

App 里进插件管理，选「导入」，挑 `brb-feature-guard.json`。启用后生效于首页推荐、搜索、空间等所有走 `feed.pipe` 的位置。

如果当前版本没有文件导入入口，也可以把 JSON 放到 App 私有目录下的 `plugins/` 子目录里再重启。

## 规则做了什么

规则引擎能用的字段只有 `title`、`duration`、`bvid`、`tid`、`owner.mid`、`owner.name`、`stat.*`——**读不到标签、简介、发布时间**，所以标题是主要抓手。

**隐藏档**（`guard`）的 8 条规则：

| 命中条件 | 动作 |
|---|---|
| 标题含 `抖音号 / 抖音ID / dy号 / 快手号` | 隐藏 |
| 标题以 `@账号` 结尾 | 隐藏 |
| 标题含平台词 **且** 含搬运语境词（神评/合集/盘点/网友/评论区…） | 隐藏 |
| 标题含贴吧/知乎/小红书 **且** 含帖子类词（帖子/提问/回答/吧友/高赞…） | 隐藏 |
| 时长 ≤ 20 秒 **且** 标题含平台词 | 隐藏 |
| 标题含神评/热评/合集/盘点/精选（没提平台） | 折叠 |
| UP 名含搬运/解说/精选/合集/每日更新 | 打标签「搬运号候选」 |
| 时长 < 25 秒 **且** 点赞 < 20 | 折叠 |

关键在第三条的「共现」设计：只出现「抖音」不拦（否则「抖音运营教程」这类正经内容会被误伤），必须同时出现搬运语境词才拦。

**观察档**（`watch`）把这些隐藏动作全部降级成「打标签」，一条都不隐藏。

## 精确名单

标题特征只能拦明显的那批。想让识别过的号也上黑名单，用网页端导出的名单编译：

```bash
node tools/build-bilipai-rule.mjs --export brb-export-2026-12-08.json
```

生成 `brb-mid-blocklist.json`，规则是一条 `owner.mid in [...]`（每 200 个 mid 一条规则，方便逐条启停）。同时生成 `blocked-mids.txt`，每行一个 mid，方便贴到 App 的「屏蔽用户」设置里。

用 mid 而不是昵称做匹配，是因为 UP 主可以随便改名，同名号也很多。

## 为什么不能全靠它

BiliPai 的规则引擎是**无状态**的：每条视频独立匹配，不记得前因后果，也读不到推荐流历史。所以它没法像网页端那样「这个 UP 已经发了 5 条抖音合集了」——它只能看当前这一条。

因此它是网页端方案的执行端，不是替代品。想让它自动变聪明，就定期在网页端重新导出、重新编译。

## 兼容性备忘

- 规则里的字段名、操作符、动作都对照过 `RuleEngine.kt` 的 `RuleOperator` 与 `RuleAction` 常量表。
- 没有使用 `tone` 字段：`Rule` 数据类里没有这个属性，多写一个未知字段在某些序列化配置下会整份加载失败。
- 复合条件用的是 `{"and": [...]}` / `{"or": [...]}`，与官方 `plugins/samples/advanced_filter.json` 的写法一致。
- `duration` 是秒数，官方示例（`advanced_filter.json`）里就是这么用的。
