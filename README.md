# loon-scripts

Loon 插件集合。

## 夸克扫描王自动签到

- `quark-scan-signin.plugin` — 插件入口
- `quark-scan-cookie.js` — 凭证抓取（打开 App 签到页自动保存 Cookie/ut/kp）
- `quark-scan-signin.js` — 每日 09:35 自动签到 + 通知

## 66y / bydk 百度网盘资源站去广告

- `loon-66y-bydk-adblock.plugin` — 插件地址：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/loon-66y-bydk-adblock.plugin
  网页：拦 yiweiads / mvpmob(Mintegral) / laiyagushi 的曝光、点击、转化打点，屏蔽顶部、底部、轮播广告位素材图。
  App：拦 inner.hzzfcm.com（自建广告服务器，返回空 JSON），「跳过 4」的白底开屏不再出现；顺带拦 litemob / ujuadx / aishuttler / GDT。纯规则，不需要 MITM 与证书。

## Telegram 外链跳转客户端

- `tg-link-redirect.plugin` — 插件地址：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/tg-link-redirect.plugin
- `tg-link-redirect.js` — 跳转脚本：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/tg-link-redirect.js
  点开 t.me / telegram.me / telegram.dog 直接 302 到客户端（纯 Rewrite 实现，不下载脚本、不依赖「脚本」开关；需 Loon ≥ 3.5.1(978) + MitM + 复写开关）

## X / Twitter 去广告

- `x-adblock/x-adblock.plugin` — 插件地址：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/x-adblock/x-adblock.plugin
- `x-adblock/strip-ads.js` — GraphQL 响应剥离推广条目（entry_id 以 promoted 开头 / 含 promoted_metadata 等键）
- `x-adblock/block-logs.js` — 拦截 /1.1/promoted_content/ 广告上报
  仅网页版（Safari 打开 x.com）生效：MITM 只开 `x.com`，脚本拦 `x.com/i/api/graphql` 响应。X App 的 feed 走 api.x.com + HTTP/3，把 api.x.com 加进 MITM 会让 App 时间线无法载入（已实测），所以 App 内推广去不掉。需开启 MITM 与脚本开关。

## Loon 流量统计

- `loon-traffic.plugin` — 插件地址：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/loon-traffic.plugin
- `loon-traffic.js` — Loon 侧脚本：https://raw.githubusercontent.com/MrAcT-Cat/loon-scripts/main/loon-traffic.js
  拦截 http://1.1.1.1/loon-traffic/data（备用 8.8.8.8），用 $httpClient 调本机 MCP（127.0.0.1:9270/mcp）的 loon_request_top（groupBy=policy），按策略组汇总累计流量排行（DIRECT / REJECT 也各占一行），给 Scripting 的「Loon 流量」小组件用。
  需要在插件参数里填 MCP Token（Loon → 设置 → MCP 服务器），并在 Loon 打开「调试 → 保留请求记录」。
