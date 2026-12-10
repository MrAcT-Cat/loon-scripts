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
