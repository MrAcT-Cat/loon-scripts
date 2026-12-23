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
    // 分别按上传、下载各取一次 top（limit 50），合并 key，避免某些组只出现在一个排序里
    var res = await Promise.all([
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'downloadBytes', limit: 50 }),
      mcpCall(token, 'loon_policy_list', { limit: 100 }),
    ])
    var a = res[0], b = res[1], pol = res[2]
    var available = []
    if (pol && !pol.error && pol.items) {
      for (var p = 0; p < pol.items.length; p++) {
        var pn = pol.items[p] && pol.items[p].name
        if (pn) available.push(String(pn))
      }
    }
    if (a.error && b.error) return respond(200, { ok: false, error: a.error, message: '读取 Loon 请求统计失败：' + a.error })

    // 额外信息：今日（本机 0 点起）、近 1 小时、最费域名 Top5；拒绝（拦截）条数从策略组里取
    var now = new Date()
    var midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    var res2 = await Promise.all([
      mcpCall(token, 'loon_request_stats', { since: new Date(midnight).toISOString() }),
      mcpCall(token, 'loon_request_stats', { since: '1h' }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'uploadBytes', limit: 5 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'downloadBytes', limit: 5 }),
      fetchSub(),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: new Date(midnight).toISOString(), orderBy: 'uploadBytes', limit: 50 }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: new Date(midnight).toISOString(), orderBy: 'downloadBytes', limit: 50 }),
    ])
    function statPair(s) {
      if (!s || s.error) return { up: 0, down: 0, count: 0 }
      return { up: Number(s.uploadBytes) || 0, down: Number(s.downloadBytes) || 0, count: Number(s.count) || 0 }
    }
    var today = statPair(res2[0])
    var recent = statPair(res2[1])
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
    absorbDom(res2[2])
    absorbDom(res2[3])
    var subInfo = res2[4] || null
    // 今日直连 / 代理拆分：groupBy=node 的最终节点（DIRECT=直连，REJECT 不计，其余算代理）
    var nmap = {}
    function absorbNode(r) {
      if (!r || r.error) return
      var items = r.items || []
      for (var ni = 0; ni < items.length; ni++) {
        var it = items[ni]
        var k = String(it.key == null ? '' : it.key)
        if (!k) continue
        var e = nmap[k] || (nmap[k] = { up: 0, down: 0 })
        e.up = Math.max(e.up, Number(it.uploadBytes) || 0)
        e.down = Math.max(e.down, Number(it.downloadBytes) || 0)
      }
    }
    absorbNode(res2[5])
    absorbNode(res2[6])
    var tDirect = 0, tProxy = 0
    Object.keys(nmap).forEach(function (k) {
      var e = nmap[k]
      var bb = e.up + e.down
      if (k === 'DIRECT') tDirect += bb
      else if (k !== 'REJECT') tProxy += bb
    })
    today.direct = tDirect
    today.proxy = tProxy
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

    var total = { up: 0, down: 0 }
    for (var j = 0; j < groups.length; j++) { total.up += groups[j].up; total.down += groups[j].down }
    var reject = 0
    for (var rj = 0; rj < groups.length; rj++) if (groups[rj].key === 'REJECT') reject = groups[rj].count

    // 策略组图标：Loon 配置里的 img-url（DIRECT / REJECT 是内置策略，没有配置，视图里用 SF Symbol）
    var names = groups.map(function (g) { return g.key }).filter(function (k) { return k !== 'DIRECT' && k !== 'REJECT' })
    if (names.length) {
      var icons = await Promise.all(names.map(function (k) { return mcpCall(token, 'loon_policy_get', { group: k, limit: 1 }) }))
      for (var n = 0; n < names.length; n++) {
        var cfg = icons[n] && icons[n].config ? String(icons[n].config) : ''
        var m = cfg.match(/img-url\s*=\s*([^,\s]+)/)
        if (!m) continue
        for (var q = 0; q < groups.length; q++) if (groups[q].key === names[n]) groups[q].icon = m[1]
      }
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
      sub: subInfo || undefined,
    })
  } catch (e) {
    respond(200, { ok: false, error: String((e && e.message) || e) })
  }
})()
