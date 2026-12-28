// Telegram 外链跳转 —— 由 $argument 选择客户端，302 到对应 deep link
// 参考 dcpengx/Loon 的 tg-redirect.plugin 规则，改为脚本实现以便选项显示全名
(function () {
  var url = ($request && $request.url) || "";

  // $argument 可能是字符串，也可能是对象
  var arg = "";
  try {
    if (typeof $argument === "string") arg = $argument;
    else if ($argument && typeof $argument === "object") arg = $argument.scheme || $argument.client || "";
  } catch (e) {}
  arg = String(arg || "").trim();

  var MAP = {
    "Telegram / Nagram": "tg",
    "Telegram/Nagram": "tg",
    "Swiftgram": "sg",
    "Turrit": "turrit",
    "iMe": "ime",
    "Nicegram": "ng",
    "Lingogram": "lingo",
    // 兼容直接写 scheme 的旧值
    "tg": "tg",
    "sg": "sg",
    "turrit": "turrit",
    "ime": "ime",
    "ng": "ng",
    "lingo": "lingo"
  };
  var scheme = MAP[arg] || MAP[arg.toLowerCase()] || "tg";

  var H = "(?:t\\.me|telegram\\.me|telegram\\.dog)";
  var SKIP = "(?!(?:\\+|c\\/)|(?:addemoji|addlist|addstickers|addstyle|addtheme|auction|auth|bg|boost|call|confirmphone|contact|giftcode|invoice|joinchat|login|m|nft|proxy|setlanguage|share|socks|web|a|k|z|www)(?:[\\/?#]|$))";
  var NAME = "([A-Za-z0-9_]{5,32})";

  function rx(p) { return new RegExp(p, "i"); }

  var rules = [
    // 公开用户名 / 群组 / 频道
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "$"),
      function (m) { return scheme + "://resolve?domain=" + m[1]; }],
    // 公开用户名 + 查询参数
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "\\?(?!(?:boost|direct|videochat|livestream|voicechat|album)(?:[=&?#]|$))(.+)$"),
      function (m) { return scheme + "://resolve?domain=" + m[1] + "&" + m[2]; }],
    // 手机号码
    [rx("^https?:\\/\\/" + H + "\\/\\+([0-9]+)$"),
      function (m) { return scheme + "://resolve?phone=" + m[1]; }],
    [rx("^https?:\\/\\/" + H + "\\/\\+([0-9]+)\\?(.+)$"),
      function (m) { return scheme + "://resolve?phone=" + m[1] + "&" + m[2]; }],
    // 邀请链接
    [rx("^https?:\\/\\/" + H + "\\/\\+([A-Za-z0-9_-]*[A-Za-z_-][A-Za-z0-9_-]*)$"),
      function (m) { return scheme + "://join?invite=" + m[1]; }],
    [rx("^https?:\\/\\/" + H + "\\/joinchat\\/([^\\/?#]+)$"),
      function (m) { return scheme + "://join?invite=" + m[1]; }],
    // 公开消息
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "\\/([0-9]+)$"),
      function (m) { return scheme + "://resolve?domain=" + m[1] + "&post=" + m[2]; }],
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "\\/([0-9]+)\\?(.+)$"),
      function (m) { return scheme + "://resolve?domain=" + m[1] + "&post=" + m[2] + "&" + m[3]; }],
    // 公开消息（主题/线程）
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "\\/([0-9]+)\\/([0-9]+)$"),
      function (m) { return scheme + "://resolve?domain=" + m[1] + "&thread=" + m[2] + "&post=" + m[3]; }],
    [rx("^https?:\\/\\/" + H + "\\/" + SKIP + NAME + "\\/([0-9]+)\\/([0-9]+)\\?(.+)$"),
      function (m) { return scheme + "://resolve?domain=" + m[1] + "&thread=" + m[2] + "&post=" + m[3] + "&" + m[4]; }],
    // 私有频道消息
    [rx("^https?:\\/\\/" + H + "\\/c\\/([0-9]+)\\/([0-9]+)$"),
      function (m) { return scheme + "://privatepost?channel=" + m[1] + "&post=" + m[2]; }],
    [rx("^https?:\\/\\/" + H + "\\/c\\/([0-9]+)\\/([0-9]+)\\?(.+)$"),
      function (m) { return scheme + "://privatepost?channel=" + m[1] + "&post=" + m[2] + "&" + m[3]; }],
    // 私有频道消息（主题/线程）
    [rx("^https?:\\/\\/" + H + "\\/c\\/([0-9]+)\\/([0-9]+)\\/([0-9]+)$"),
      function (m) { return scheme + "://privatepost?channel=" + m[1] + "&post=" + m[3] + "&thread=" + m[2]; }],
    [rx("^https?:\\/\\/" + H + "\\/c\\/([0-9]+)\\/([0-9]+)\\/([0-9]+)\\?(.+)$"),
      function (m) { return scheme + "://privatepost?channel=" + m[1] + "&post=" + m[3] + "&thread=" + m[2] + "&" + m[4]; }],
    // 贴纸包 / Emoji
    [rx("^https?:\\/\\/" + H + "\\/addstickers\\/([^\\/?#]+)$"),
      function (m) { return scheme + "://addstickers?set=" + m[1]; }],
    [rx("^https?:\\/\\/" + H + "\\/addemoji\\/([^\\/?#]+)$"),
      function (m) { return scheme + "://addemoji?set=" + m[1]; }],
    // 分享链接
    [rx("^https?:\\/\\/" + H + "\\/(?:share|share\\/url|msg\\/url)\\/?\\?url=([^&]+)&text=(.*)$"),
      function (m) { return scheme + "://msg_url?url=" + m[1] + "&text=" + m[2]; }],
    [rx("^https?:\\/\\/" + H + "\\/(?:share|share\\/url|msg\\/url)\\/?\\?url=([^&]+)$"),
      function (m) { return scheme + "://msg_url?url=" + m[1]; }]
  ];

  for (var i = 0; i < rules.length; i++) {
    var m = rules[i][0].exec(url);
    if (m) {
      var target = rules[i][1](m);
      $done({ response: { status: 302, headers: { Location: target, "Content-Type": "text/plain" }, body: "" } });
      return;
    }
  }
  $done({});
})();
