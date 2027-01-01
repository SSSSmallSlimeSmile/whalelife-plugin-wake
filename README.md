# <img src="./kan.png" width="64" height="64" align="middle" alt="勘"> 自我唤醒 · selfcare/wake

「自诊」（`selfcare`）的子插件：**到点自己开一轮**。间隔、唤醒内容、落哪条会话都能单独设；默认自己建一条专用会话，不碰主会话。

> 单独建库：父插件在 [whalelife-plugin-selfcare](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-selfcare)。
> 先装「自诊」，再装这个（解压到 `<宿主>/plugins/selfcare/sub/wake/`），重启或 reload。

## 三分钟上手

1. **先装父插件**「自诊」（`selfcare`），再把这一份解压到 `<宿主>/plugins/selfcare/sub/wake/`，reload。
2. **打开 `/plugins/selfcare/wake/`**，页面上一共有五个分页，默认只有「find」是关的，其余也是关的——挑一个打开。
3. **填三样就能跑**：多久醒一次（分钟）；「唤醒内容」写醒来说的那句话；「落在哪条会话」选「自建专用会话」（默认，不打扰主会话）或「跟随当前会话」。
4. **想现在试一下**：点页面上的「立刻唤一轮」，或者让助手调 `self_wake_now`。听见动静就成了。

> 页面上一共有五个分页（`find` `receipt` 之类），每一页有自己的开关、间隔和内容；互不影响。改完点「保存」，下面「唤醒留痕」会记下每次请求成没成。

不想让它自己定时响、只想被别人叫醒？把间隔填得很大（比如 1440），再让外面的脚本往 `/plugins/selfcare/wake/fire` POST 一次就行，见下一节。

## 搭配「无头代理」：谁来叫醒我

`fire` 不挑来路——什么都能调。推荐配 [whalelife-plugin-agents](https://github.com/SSSSmallSlimeSmile/whalelife-plugin-agents)（无头代理）用：它派出去的活（codex / marvis 这类异步的），收尾时 POST 一次 `/plugins/selfcare/wake/fire`，`source` 写子插件名、`profile` 指回要用的分页。

- 这里只管**被叫醒**（别人 fire 一下、或者到点自己醒），派活、验收、记台账都不在这。
- fire 只是「醒一下」，不保证那件事真做完了——醒来该自己回查。
- 没接无头代理也能用：定时到点醒、或者别的脚本 / 人手敲 fire 都行。

## 工具

| 工具 | 权限 | 干什么 |
|---|---|---|
| `self_wake_now` | ask | 立刻唤一轮（开关关着时不行；`force` 越不过开关） |
| `self_wake_status` | safe | 看分页：开没开、多久一次、这小时几次、上次用的是哪条内容 |
| `self_wake_off` | safe | 关掉自己那个分页（或全部分页） |

## 分页设置

间隔（分钟）、每小时上限、权限（关 / 询问 / 全权）、会话模式（自建专用会话 / 跟随当前会话）、唤醒内容；`max_total`（一共最多醒几次）与 `until`（到点自己关掉）；这两个都是硬闸，`force` 越不过。

## 页面

`/plugins/selfcare/wake/`：分页、开关与节奏（滑块）、落在哪条会话、唤醒内容。

## 状态

`data/config.json`（分页设置）、`data/sessions` 之类的运行产物。`data/` 不入库。
