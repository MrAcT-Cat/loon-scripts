// 酷安去广告 - JS 版响应过滤（替代耗时的 jq 改写）
(function () {
  var url = "";
  try { url = ($request && $request.url) || ""; } catch (e) {}
  var body = $response && $response.body;
  if (!body) return $done({});
  var obj;
  try { obj = JSON.parse(body); } catch (e) { return $done({}); }
  if (!obj || typeof obj !== "object") return $done({});

  function keepId(x) { return x && x.id !== undefined && x.id !== null; }

  if (/\/v6\/page\/dataList/.test(url)) {
    if (Array.isArray(obj.data) && obj.data.length > 0) {
      obj.data = obj.data.filter(function (x) {
        return x && x.title !== "酷安热搜" && x.entityTemplate !== "imageScaleCard" && x.entityTemplate !== "sponsorCard";
      });
    }
  } else if (/\/v6\/main\/dataList/.test(url)) {
    if (Array.isArray(obj.data) && obj.data.length > 0) {
      obj.data = obj.data.filter(function (x) {
        return x && x.entityTemplate !== "sponsorCard" && x.title !== "精选配件";
      });
    }
  } else if (/\/v6\/main\/indexV8/.test(url)) {
    if (Array.isArray(obj.data) && obj.data.length > 0) {
      var drop = [8639, 29349, 33006, 32557];
      obj.data = obj.data.filter(function (x) {
        if (!x) return false;
        if (x.entityTemplate === "sponsorCard") return false;
        if (drop.indexOf(x.entityId) >= 0) return false;
        var t = typeof x.title === "string" ? x.title : "";
        if (/值得买|红包/.test(t)) return false;
        return true;
      });
    }
  } else if (/\/v6\/main\/init/.test(url)) {
    if (Array.isArray(obj.data)) {
      obj.data = obj.data.filter(function (x) {
        if (!x) return false;
        if ([944, 945, 6390].indexOf(x.entityId) >= 0) return false;
        if (x.entityId === 20131 && Array.isArray(x.entities)) {
          x.entities = x.entities.filter(function (e) { return e && e.title !== "酷品"; });
        }
        return true;
      });
    }
  } else if (/\/v6\/feed\/detail/.test(url)) {
    if (obj.data && typeof obj.data === "object") {
      if (Array.isArray(obj.data.hotReplyRows)) obj.data.hotReplyRows = obj.data.hotReplyRows.filter(keepId);
      if (Array.isArray(obj.data.topReplyRows)) obj.data.topReplyRows = obj.data.topReplyRows.filter(keepId);
      obj.data.detailSponsorCard = [];
      obj.data.include_goods = [];
      obj.data.include_goods_ids = [];
    }
  } else if (/\/v6\/feed\/replyList/.test(url)) {
    if (Array.isArray(obj.data) && obj.data.length > 0) obj.data = obj.data.filter(keepId);
  }

  $done({ body: JSON.stringify(obj) });
})();
