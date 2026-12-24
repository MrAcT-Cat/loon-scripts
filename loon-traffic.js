// loon-traffic.js — Loon 流量统计（策略组排行）的数据端（跑在 Loon 里）
// 由插件拦截 http://1.1.1.1/loon-traffic/data 触发；用 $httpClient 调本机 MCP 的 loon_request_top，
// 按 policy（policyPath 第一段 = 策略组/DIRECT/REJECT）汇总累计字节，排行后以 JSON 回给 Scripting 小组件。
// token 来自插件 [Argument] token（$argument.token），不写进本文件。

var MCP_URL = 'http://127.0.0.1:9270/mcp'

function respond(status, obj) {
  $done({
    response: {
      status: status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      body: JSON.stringify(obj),
    },
  })
}

function mcpCall(token, name, args) {
  return new Promise(function (resolve) {
    var body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args || {} } })
    $httpClient.post({
      url: MCP_URL,
      timeout: 8000,
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: body,
    }, function (err, resp, data) {
      if (err) return resolve({ error: String(err) })
      if (!resp || resp.status !== 200) return resolve({ error: 'MCP HTTP ' + (resp ? resp.status : '?') })
      try {
        var j = JSON.parse(String(data))
        if (j.error) return resolve({ error: (j.error && j.error.message) || 'MCP error' })
        var r = j.result || {}
        var s = r.structuredContent
        if (!s && r.content && r.content.length) s = JSON.parse(r.content[0].text)
        if (!s) return resolve({ error: 'empty result' })
        resolve(s)
      } catch (e) {
        resolve({ error: 'parse: ' + ((e && e.message) || e) })
      }
    })
  })
}

// 机场订阅流量：拉一次订阅 URL，读响应头 Subscription-Userinfo
// （upload=…; download=…; total=…; expire=…），只返回数字，不保存订阅内容。
// 订阅 URL 来自插件参数 sub（含 token，不写进仓库）；subname 是显示名。
function fetchSub() {
  return new Promise(function (resolve) {
    var url = ($argument && $argument.sub) || ''
    if (!url) return resolve(null)
    $httpClient.get({
      url: url,
      timeout: 10000,
      headers: { 'User-Agent': 'Loon/3.5.4' },
    }, function (err, resp, data) {
      if (err || !resp) return resolve(null)
      var h = resp.headers || {}
      var raw = ''
      for (var k in h) {
        if (String(k).toLowerCase() === 'subscription-userinfo') raw = String(h[k])
      }
      if (!raw) return resolve(null)
      var up = 0, down = 0, total = 0, expire = 0
      var parts = raw.split(';')
      for (var i = 0; i < parts.length; i++) {
        var kv = parts[i].split('=')
        if (kv.length < 2) continue
        var key = kv[0].trim().toLowerCase()
        var val = Number(kv[1].trim()) || 0
        if (key === 'upload') up = val
        else if (key === 'download') down = val
        else if (key === 'total') total = val
        else if (key === 'expire') expire = val
      }
      if (!(total > 0)) return resolve(null)
      // 订阅正文里还有「⏳ 距离重置流量：27 天」之类的信息行，拿来算月度清零日
      var resetIn = -1
      var txt = String(data || '')
      var rm = txt.match(/(?:距离)?重置[^0-9]{0,6}(\d+)\s*天/)
      if (rm) resetIn = Number(rm[1])
      resolve({
        name: ($argument && $argument.subname) || '',
        up: up,
        down: down,
        total: total,
        expire: expire,
        resetIn: resetIn,
        resetAt: resetIn >= 0 ? Date.now() + resetIn * 86400000 : 0,
      })
    })
  })
}

;(async function () {
  try {
    var token = ($argument && $argument.token) || ''
    if (!token) {
      return respond(200, { ok: false, error: 'no_token', message: '在 Loon → 插件 → Loon 流量统计 里填 MCP Token' })
    }
    // 所有数据一次并发（原来分 3 轮串行，小组件刷新要等 3 个来回，快点回来）
    var now = new Date()
    var midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    var iso = new Date(midnight).toISOString()
    var r = await Promise.all([
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'downloadBytes', limit: 50 }),
      mcpCall(token, 'loon_policy_list', { limit: 100 }),
      mcpCall(token, 'loon_request_stats', { since: iso }),
      mcpCall(token, 'loon_request_stats', { since: '1h' }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'uploadBytes', limit: 5 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'downloadBytes', limit: 5 }),
      fetchSub(),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: iso, orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: iso, orderBy: 'downloadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: '1h', orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: '1h', orderBy: 'downloadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', orderBy: 'downloadBytes', limit: 50 }),
    ])
    var a = r[0], b = r[1], pol = r[2]
    var available = []
    if (pol && !pol.error && pol.items) {
      for (var p = 0; p < pol.items.length; p++) {
        var pn = pol.items[p] && pol.items[p].name
        if (pn) available.push(String(pn))
      }
    }
    if (a && a.error && b && b.error) return respond(200, { ok: false, error: a.error, message: '读取 Loon 请求统计失败：' + a.error })

    function statPair(s) {
      if (!s || s.error) return { up: 0, down: 0, count: 0 }
      return { up: Number(s.uploadBytes) || 0, down: Number(s.downloadBytes) || 0, count: Number(s.count) || 0 }
    }
    var today = statPair(r[3])
    var recent = statPair(r[4])
    var dmap = {}
    function absorbDom(r) {
      if (!r || r.error) return
      var items = r.items || []
      for (var i = 0; i < items.length; i++) {
        var it = items[i]
        var k = String(it.key == null ? '' : it.key)
        if (!k) continue
        var e = dmap[k] || (dmap[k] = { key: k, up: 0, down: 0, count: 0 })
        e.up = Math.max(e.up, Number(it.uploadBytes) || 0)
        e.down = Math.max(e.down, Number(it.downloadBytes) || 0)
        e.count = Math.max(e.count, Number(it.count) || 0)
      }
    }
    absorbDom(r[5])
    absorbDom(r[6])
    var subInfo = r[7] || null
    // 按最终节点（groupBy=node）拆分：DIRECT=直连，REJECT* 不计，其余=代理
    function nodeSplit(ra, rb) {
      var nm = {}
      function ab(r) {
        if (!r || r.error) return
        var items = r.items || []
        for (var ni = 0; ni < items.length; ni++) {
          var it = items[ni]
          var k = String(it.key == null ? '' : it.key)
          if (!k) continue
          var e = nm[k] || (nm[k] = { up: 0, down: 0 })
          e.up = Math.max(e.up, Number(it.uploadBytes) || 0)
          e.down = Math.max(e.down, Number(it.downloadBytes) || 0)
        }
      }
      ab(ra); ab(rb)
      var out = { direct: 0, proxy: 0, proxyUp: 0, proxyDown: 0 }
      Object.keys(nm).forEach(function (k) {
        var e = nm[k]
        var bb = e.up + e.down
        if (k === 'DIRECT') out.direct += bb
        else if (k.indexOf('REJECT') !== 0) { out.proxy += bb; out.proxyUp += e.up; out.proxyDown += e.down }
      })
      return out
    }
    // 近 1 小时、累计的节点分布（只为了算「代理」口径的合计/近1时）
    var splitToday = nodeSplit(r[8], r[9])
    var splitRecent = nodeSplit(r[10], r[11])
    var splitAll = nodeSplit(r[12], r[13])
    today.direct = splitToday.direct
    today.proxy = splitToday.proxy
    today.proxyUp = splitToday.proxyUp
    today.proxyDown = splitToday.proxyDown
    var proxyRecent = splitRecent.proxy
    var proxyTotal = splitAll.proxy
    var directRecent = splitRecent.direct
    var directTotal = splitAll.direct
    var domains = Object.keys(dmap).map(function (k) { return dmap[k] })
    domains.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })
    domains = domains.slice(0, 5)

    var map = {}
    function absorb(r) {
      if (!r || r.error) return
      var items = r.items || []
      for (var i = 0; i < items.length; i++) {
        var it = items[i]
        var k = String(it.key == null ? '' : it.key)
        if (!k) continue
        var e = map[k] || (map[k] = { key: k, up: 0, down: 0, count: 0 })
        e.up = Math.max(e.up, Number(it.uploadBytes) || 0)
        e.down = Math.max(e.down, Number(it.downloadBytes) || 0)
        e.count = Math.max(e.count, Number(it.count) || 0)
      }
    }
    absorb(a)
    absorb(b)

    var groups = Object.keys(map).map(function (k) { return map[k] })
    groups.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })

    var reject = 0
    for (var rj = 0; rj < groups.length; rj++) if (groups[rj].key === 'REJECT') reject = groups[rj].count

    // 只算「代理」部分：每个策略组再按最终节点(node)拆一次，掉 DIRECT / REJECT* 的流量
    // （像「全球直连」、或选到直连的「Final 兜底」代理量变 0 → 不参与排行）
    var splitRes = await Promise.all(groups.map(function (g) {
      if (g.key === 'DIRECT' || g.key === 'REJECT') return Promise.resolve(null)
      return mcpCall(token, 'loon_request_top', { groupBy: 'node', policy: g.key, orderBy: 'downloadBytes', limit: 50 })
    }))
    for (var si = 0; si < groups.length; si++) {
      var g = groups[si]
      if (g.key === 'DIRECT' || g.key === 'REJECT') { g.up = 0; g.down = 0; continue }
      var rr = splitRes[si]
      var pu = 0, pd = 0, bestNode = '', bestBytes = 0
      if (rr && !rr.error && rr.items) {
        for (var ri = 0; ri < rr.items.length; ri++) {
          var nit = rr.items[ri]
          var nk = String(nit.key == null ? '' : nit.key)
          if (nk === 'DIRECT' || nk.indexOf('REJECT') === 0) continue
          var nb = (Number(nit.uploadBytes) || 0) + (Number(nit.downloadBytes) || 0)
          pu += Number(nit.uploadBytes) || 0
          pd += Number(nit.downloadBytes) || 0
          if (nb > bestBytes) { bestBytes = nb; bestNode = nk }
        }
      }
      g.up = pu
      g.down = pd
      if (bestNode) { g.node = bestNode; g.nodeBytes = bestBytes }
    }
    // 保留代理量为 0 的策略组（up/down=0），让客户端可以把它们置灰列出来
    groups = groups.filter(function (g) { return g.key !== 'DIRECT' && g.key !== 'REJECT' })
    groups.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })

    var total = { up: 0, down: 0 }
    for (var j = 0; j < groups.length; j++) { total.up += groups[j].up; total.down += groups[j].down }

    // 策略组图标：Loon 配置里的 img-url；用 Loon 的 $persistentStore 缓存 6 小时（过期才批量调 loon_policy_get）
    var ICON_KEY = 'loon-traffic.icons.v1'
    var ICON_TTL = 6 * 3600 * 1000
    var iconMap = {}
    var iconTs = 0
    try {
      if (typeof $persistentStore !== 'undefined' && $persistentStore && $persistentStore.read) {
        var rawIcons = $persistentStore.read(ICON_KEY)
        if (rawIcons) {
          var parsedIcons = JSON.parse(String(rawIcons))
          if (parsedIcons && parsedIcons.map) { iconMap = parsedIcons.map; iconTs = Number(parsedIcons.t) || 0 }
        }
      }
    } catch (e) {}
    var names = groups.map(function (g) { return g.key })
    var allNames = names.slice()
    for (var ai = 0; ai < available.length; ai++) if (allNames.indexOf(available[ai]) < 0) allNames.push(available[ai])
    var iconStale = (Date.now() - iconTs) > ICON_TTL
    var need = allNames.filter(function (k) { return iconStale || iconMap[k] === undefined })
    if (need.length) {
      var icons = await Promise.all(need.map(function (k) { return mcpCall(token, 'loon_policy_get', { group: k, limit: 1 }) }))
      for (var n = 0; n < need.length; n++) {
        var cfg = icons[n] && icons[n].config ? String(icons[n].config) : ''
        var m = cfg.match(/img-url\s*=\s*([^,\s]+)/)
        if (m) iconMap[need[n]] = m[1]
      }
      try {
        if (typeof $persistentStore !== 'undefined' && $persistentStore && $persistentStore.write) {
          $persistentStore.write(JSON.stringify({ t: Date.now(), map: iconMap }), ICON_KEY)
        }
      } catch (e) {}
    }
    for (var gi = 0; gi < groups.length; gi++) {
      if (!groups[gi].icon && iconMap[groups[gi].key]) groups[gi].icon = iconMap[groups[gi].key]
    }
    // available 里没流量的策略组也补进来（0 值，带图标），客户端可以灰显列出
    for (var avi = 0; avi < available.length; avi++) {
      var an = available[avi]
      if (an === 'DIRECT' || an === 'REJECT') continue
      var found = false
      for (var gj = 0; gj < groups.length; gj++) if (groups[gj].key === an) { found = true; break }
      if (!found) groups.push({ key: an, up: 0, down: 0, count: 0, icon: iconMap[an] })
    }
    // 不是策略组但会出现在 policy 里的条目（如 [Proxy] 节点 Tailscale）：内置兜底图标
    // sf:<SF Symbol 名> 由 Scripting 视图当系统图标渲染
    var EXTRA_ICONS = { 'Tailscale': 'builtin:tailscale' }
    for (var eg = 0; eg < groups.length; eg++) {
      if (!groups[eg].icon && EXTRA_ICONS[groups[eg].key]) groups[eg].icon = EXTRA_ICONS[groups[eg].key]
    }

    respond(200, {
      ok: true,
      t: Date.now(),
      neId: (a && a.neId) || (b && b.neId) || 0,
      count: (a && a.count) || (b && b.count) || 0,
      groupCount: groups.length,
      total: total,
      groups: groups,
      available: available,
      today: today,
      recent: recent,
      domains: domains,
      reject: reject,
      proxyRecent: proxyRecent,
      proxyTotal: proxyTotal,
      directRecent: directRecent,
      directTotal: directTotal,
      sub: subInfo || undefined,
    })
  } catch (e) {
    respond(200, { ok: false, error: String((e && e.message) || e) })
  }
})()
