/*
 * Telegram 外链跳转客户端 — Loon http-request 脚本
 * 把 https://t.me/<...> 变成对应客户端的 deep link，并用 302 抛回去。
 * 逻辑参考：cactus20201010/telegram-loon-plugin（原 Egern 模块 IBL3ND/module）、
 *          your98k/Loon-Hub、TomCatXue/MyCookieCenter
 */
var SCHEMES = {
  Telegram: "tg",
  Nagram: "tg",
  Swiftgram: "sg",
  Turrit: "turrit",
  iMe: "ime",
  Nicegram: "nicegram",
  Lingogram: "lingogram",
  Regram: "regram",
  Teleplus: "tg"
};

// 这些路径是 Telegram 的网页功能（帮助、法律、下载页…），留在浏览器里，不劫持
var WEB_ONLY = {
  apps: 1, blog: 1, faq: 1, privacy: 1, tos: 1, contact: 1, dl: 1,
  login: 1, iv: 1, setlanguage: 0, im: 1, addtheme: 1
};

// resolve 时允许透传的查询参数（起参、置顶评论等）
var PASS_QUERY = { start: 1, startgroup: 1, startapp: 1, startattach: 1, post: 1, single: 1, comment: 1, thread: 1, t: 1 };

function pickClient(arg) {
  var raw = arg;
  if (raw == null) return "Telegram";
  if (typeof raw === "string") {
    var s = raw.trim();
    if (!s) return "Telegram";
    if (s.charAt(0) === "{" || s.charAt(0) === "[") {
      try { raw = JSON.parse(s); } catch (e) { return s; }
    } else {
      return s.replace(/^"|"$/g, "");
    }
  }
  if (Object.prototype.toString.call(raw) === "[object Array]") {
    return raw.length ? String(raw[0]) : "Telegram";
  }
  if (typeof raw === "object") {
    var v = raw.CLIENT || raw.client || raw.Client || raw.tg_client;
    if (v) return String(v);
    for (var k in raw) {
      if (typeof raw[k] === "string" && raw[k]) return raw[k];
    }
  }
  return "Telegram";
}

function encode(v) {
  return encodeURIComponent(v == null ? "" : String(v));
}

function pickQuery(query, keys) {
  if (!query) return "";
  var out = [];
  var pairs = query.split("&");
  for (var i = 0; i < pairs.length; i++) {
    var p = pairs[i] || "";
    if (!p) continue;
    var idx = p.indexOf("=");
    var k = idx < 0 ? p : p.slice(0, idx);
    if (!keys[k]) continue;
    out.push(p);
  }
  return out.join("&");
}

/** 把网址里的 path/query 映射成 deep link，映射不了就返回空串（=不处理） */
function deeplink(scheme, path, query) {
  var seg = path.split("/").filter(function (x) { return x !== ""; });
  if (!seg.length) return "";

  // 频道网页预览 t.me/s/<name>[/postId] → 去掉 s/
  if (seg[0] === "s" && seg.length > 1) seg.shift();

  var head = seg[0];

  // 邀请链接
  if (head.charAt(0) === "+") {
    return scheme + "://join?invite=" + encode(head.slice(1));
  }
  if (head === "joinchat" && seg[1]) {
    return scheme + "://join?invite=" + encode(seg[1]);
  }
  // 贴纸 / 表情包
  if (head === "addstickers" && seg[1]) {
    return scheme + "://addstickers?set=" + encode(seg[1]);
  }
  if (head === "addemoji" && seg[1]) {
    return scheme + "://addemoji?set=" + encode(seg[1]);
  }
  // 分享面板
  if (head === "share" && seg[1] === "url") {
    var u = "", t = "";
    (query || "").split("&").forEach(function (p) {
      var i = p.indexOf("=");
      if (i < 0) return;
      var k = p.slice(0, i), v = p.slice(i + 1);
      if (k === "url") u = v;
      if (k === "text") t = v;
    });
    return scheme + "://msg_url?url=" + (u || "") + "&text=" + (t || "");
  }
  // MTProto / SOCKS5 代理
  if (head === "proxy" || head === "socks") {
    return query ? scheme + "://" + head + "?" + query : "";
  }
  // 语言包
  if (head === "setlanguage" && seg[1]) {
    return scheme + "://setlanguage?lang=" + encode(seg[1]);
  }
  // 私有频道帖子 t.me/c/<channelId>/<postId>
  if (head === "c" && seg[1] && seg[2]) {
    return scheme + "://privatepost?channel=" + encode(seg[1]) + "&post=" + encode(seg[2]);
  }
  // 网页功能页放行
  if (WEB_ONLY[head]) return "";

  // 普通频道 / 用户 / 机器人，可能带 postId
  var pass = pickQuery(query, PASS_QUERY);
  if (seg[1] && /^\d+$/.test(seg[1])) {
    return scheme + "://resolve?domain=" + encode(head) + "&post=" + encode(seg[1]) + (pass ? "&" + pass : "");
  }
  if (seg.length === 1) {
    return scheme + "://resolve?domain=" + encode(head) + (pass ? "&" + pass : "");
  }
  // 更深的自定义路径（如 /abc/def）不处理，避免点开别的东西
  return "";
}

function main() {
  try {
    var url = ($request && $request.url) ? String($request.url) : "";
    var m = url.match(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/([^#]*)/i);
    if (!m) return $done({});

    var tail = m[1] || "";
    var qi = tail.indexOf("?");
    var path = qi < 0 ? tail : tail.slice(0, qi);
    var query = qi < 0 ? "" : tail.slice(qi + 1);

    // 只看 GET 页面请求，POST 之类原样放行
    if ($request && $request.method && String($request.method).toUpperCase() !== "GET") {
      return $done({});
    }

    var client = pickClient(typeof $argument === "undefined" ? null : $argument);
    var scheme = SCHEMES[client] || (client.indexOf(":") === -1 ? String(client).toLowerCase() : String(client));
    var target = deeplink(scheme, path, query);
    if (!target) return $done({});

    return $done({
      response: {
        status: 302,
        headers: {
          "Location": target,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "Pragma": "no-cache"
        },
        body: ""
      }
    });
  } catch (e) {
    return $done({});
  }
}

main();
