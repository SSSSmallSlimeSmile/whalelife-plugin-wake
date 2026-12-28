# 自我唤醒 · selfcare/wake

「自诊」（`selfcare`）的子插件：**到点自己开一轮**。间隔、唤醒内容、落哪条会话都能单独设；默认自己建一条专用会话，不碰主会话。

> 单独建库：父插件在 [whalelife-plugin-selfcare](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-selfcare)。
> 先装「自诊」，再装这个（解压到 `<宿主>/plugins/selfcare/sub/wake/`），重启或 reload。

## 工具

| 工具 | 权限 | 干什么 |
|---|---|---|
| `self_wake_now` | ask | 立刻唤一轮（开关关着时不行；`force` 越不过开关） |
| `self_wake_status` | safe | 看分页：开没开、多久一次、这小时几次、上次用的是哪条内容 |
| `self_wake_off` | safe | 关掉自己那个分页（或全部分页） |

## 分页设置

间隔（分钟）、每小时上限、权限（关 / 询问 / 全权）、会话模式（自建专用会话 / 跟随当前会话）、唤醒内容；`max_total`（一共最多醒几次）与 `until`（到点自己关）到点自己关掉，`force` 越不过。

## 页面

`/plugins/selfcare/wake/`：分页、开关与节奏（滑块）、落在哪条会话、唤醒内容。

## 状态

`data/config.json`（分页设置）、`data/sessions` 之类的运行产物。`data/` 不入库。
