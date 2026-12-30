// loon-traffic.js — Loon 流量统计的数据端（跑在 Loon 里）
// 插件拦截 http://1.1.1.1/loon-traffic/data：
//   · 不带参数 → 全量主数据：策略组排行 + 今日/近1h + 订阅 + VPN 运行状态 + 今日 Top 域名/规则/规则集
//                + 节点排行 + 今日分时（每小时）+ 累计校准用的种子（todayNodes / todayGroups / groupNodes / maxId）
//   · ?afterId=N&from=ISO&until=ISO → 增量模式：只统计记录编号 > N 且时间在窗口内的新记录，返回新增部分
//                （客户端把新增量累加到本地账本，平时只走这条，不再全库扫描十万条）
//   · ?policy=<策略组名> → 该策略组详情：今日/近1h/累计统计 + 今日 Top 域名/规则 + 节点分布
// token 来自插件 [Argument] token（$argument.token），不写进本文件。

var MCP_URL = 'http://127.0.0.1:9270/mcp'

// 统计口径：排除被拦截（rejected）的请求 —— 它们不是真实代理流量（比如 Block QUIC 的尝试）
var OK_STATUS = ['active', 'completed', 'failed', 'canceled', 'mitm_failed']
// 非策略组（本地节点 / 代理链）没有 img-url 时用的兑底图标
var EXTRA_ICONS = { 'Tailscale': 'builtin:tailscale' }
var FALLBACK_ICON = 'sf:link'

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

function num(v) {
  var n = Number(v)
  return isFinite(n) ? n : 0
}

function queryParam(url, name) {
  try {
    var s = String(url || '')
    var i = s.indexOf('?')
    if (i < 0) return ''
    var parts = s.slice(i + 1).split('#')[0].split('&')
    for (var k = 0; k < parts.length; k++) {
      var kv = parts[k].split('=')
      if (decodeURIComponent(kv[0] || '') === name) return decodeURIComponent((kv.slice(1).join('=') || '').replace(/\+/g, ' '))
    }
  } catch (e) {}
  return ''
}

// 把 loon_request_top 的结果合并进 map（upload/download 两路排序结果取较大值）
function absorbTop(map, r) {
  if (!r || r.error) return
  var items = r.items || []
  for (var i = 0; i < items.length; i++) {
    var it = items[i]
    var k = String(it.key == null ? '' : it.key)
    if (!k) continue
    var e = map[k] || (map[k] = { key: k, up: 0, down: 0, count: 0, failed: 0, avgMs: 0 })
    e.up = Math.max(e.up, num(it.uploadBytes))
    e.down = Math.max(e.down, num(it.downloadBytes))
    e.count = Math.max(e.count, num(it.count))
    e.failed = Math.max(e.failed, num(it.failed))
    e.avgMs = Math.max(e.avgMs, num(it.avgDurationMs))
  }
}

function topArr(map, n) {
  var arr = Object.keys(map).map(function (k) { return map[k] })
  arr.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })
  return arr.slice(0, n)
}

function statPair(s) {
  if (!s || s.error) return { up: 0, down: 0, count: 0, failed: 0, avgMs: 0 }
  return {
    up: num(s.uploadBytes),
    down: num(s.downloadBytes),
    count: num(s.count),
    failed: num(s.failed),
    avgMs: Math.round(num(s.avgDurationMs)),
  }
}

// 单个策略组详情（?policy=xxx）
async function respondDetail(token, policy, iso) {
  var r = await Promise.all([
    mcpCall(token, 'loon_request_stats', { policy: policy, since: iso, status: OK_STATUS }),
    mcpCall(token, 'loon_request_stats', { policy: policy, since: '1h', status: OK_STATUS }),
    mcpCall(token, 'loon_request_stats', { policy: policy, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'domain', policy: policy, since: iso, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'domain', policy: policy, since: iso, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'rule', policy: policy, since: iso, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'rule', policy: policy, since: iso, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'node', policy: policy, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
    mcpCall(token, 'loon_request_top', { groupBy: 'node', policy: policy, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
  ])
  if (r[0] && r[0].error && r[1] && r[1].error) {
    return respond(200, { ok: false, policy: policy, error: r[0].error, message: '读取策略组详情失败：' + r[0].error })
  }
  var dm = {}, rm = {}, nm = {}
  absorbTop(dm, r[3]); absorbTop(dm, r[4])
  absorbTop(rm, r[5]); absorbTop(rm, r[6])
  absorbTop(nm, r[7]); absorbTop(nm, r[8])
  respond(200, {
    ok: true,
    policy: policy,
    t: Date.now(),
    today: statPair(r[0]),
    recent: statPair(r[1]),
    all: statPair(r[2]),
    todayDomains: topArr(dm, 8),
    todayRules: topArr(rm, 8),
    nodes: topArr(nm, 8),
  })
}

// 策略组图标：Loon 配置里的 img-url；用 Loon 的 $persistentStore 缓存 6 小时（过期才批量调 loon_policy_get）
async function getIconMap(token, names) {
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
  var allNames = []
  for (var ai = 0; ai < names.length; ai++) if (names[ai] && allNames.indexOf(names[ai]) < 0) allNames.push(names[ai])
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
  return iconMap
}

// 节点延迟：loon_benchmark_node 测当前节点，$persistentStore 缓存 10 分钟
async function getNodeMsMap(token, nodeNames) {
  var NODEMS_KEY = 'loon-traffic.nodems.v1'
  var NODEMS_TTL = 10 * 60 * 1000
  var msMap = {}
  try {
    if (typeof $persistentStore !== 'undefined' && $persistentStore && $persistentStore.read) {
      var rawMs = $persistentStore.read(NODEMS_KEY)
      if (rawMs) {
        var parsedMs = JSON.parse(String(rawMs))
        if (parsedMs && typeof parsedMs === 'object') msMap = parsedMs
      }
    }
  } catch (e) {}
  var targetNodes = []
  for (var ni2 = 0; ni2 < nodeNames.length && targetNodes.length < 8; ni2++) {
    var nn2 = nodeNames[ni2]
    if (nn2 && targetNodes.indexOf(nn2) < 0) targetNodes.push(nn2)
  }
  var msDirty = false
  var msNow = Date.now()
  for (var tn = 0; tn < targetNodes.length; tn++) {
    var tnName = targetNodes[tn]
    var msEnt = msMap[tnName]
    if (msEnt && (msNow - (Number(msEnt.t) || 0)) < NODEMS_TTL) continue
    var bm = await mcpCall(token, 'loon_benchmark_node', { node: tnName })
    if (bm && !bm.error && bm.results && bm.result && /success/i.test(String(bm.result))) {
      var bv = bm.results[tnName]
      if (!bv) { for (var bk in bm.results) { bv = bm.results[bk]; break } }
      var bMatches = String(bv || '').match(/(\d+(?:\.\d+)?)\s*ms/g) || []
      var bBest = 0
      for (var bmi = 0; bmi < bMatches.length; bmi++) {
        var bmv = parseFloat(bMatches[bmi])
        if (bmv > 0 && (!bBest || bmv < bBest)) bBest = bmv
      }
      if (bBest) { msMap[tnName] = { ms: Math.round(bBest), t: msNow }; msDirty = true }
    }
  }
  if (msDirty) {
    try {
      if (typeof $persistentStore !== 'undefined' && $persistentStore && $persistentStore.write) {
        $persistentStore.write(JSON.stringify(msMap), NODEMS_KEY)
      }
    } catch (e) {}
  }
  return msMap
}

// 当前选中链路 → 最终节点（如 GitHub → 日本优选 → 🇯🇵 日本 02 | SS | JP）
function resolveCurNodeOf(pMap, name, depth) {
  if (!name || depth > 8) return ''
  if (name === 'DIRECT' || name === 'REJECT') return ''
  var p = pMap[name]
  if (p && p.selected) return resolveCurNodeOf(pMap, String(p.selected), depth + 1)
  if (p) return ''
  return String(name)
}

// 把 loon_status / loon_memory / loon_policy_list / loon_request_stats 的原始结果整理成客户端字段
function buildStatus(st) {
  if (!st || st.error) return undefined
  return {
    startedAt: num(st.startedAt),
    uptimeSeconds: num(st.uptimeSeconds),
    flowMode: st.flowMode ? String(st.flowMode) : '',
    activeProfile: st.activeProfile ? String(st.activeProfile) : '',
    connections: st.connections ? { total: num(st.connections.total), proxy: num(st.connections.proxy), direct: num(st.connections.direct), reject: num(st.connections.reject) } : undefined,
    traffic: st.traffic ? { totalBytes: num(st.traffic.totalBytes), proxyBytes: num(st.traffic.proxyBytes), directBytes: num(st.traffic.directBytes) } : undefined,
  }
}

function buildPolicies(pol) {
  var available = []
  var policies = []
  if (pol && !pol.error && pol.items) {
    for (var p = 0; p < pol.items.length; p++) {
      var pi = pol.items[p]
      if (!pi || !pi.name) continue
      var pnm = String(pi.name)
      available.push(pnm)
      var pinfo = { name: pnm }
      if (pi.type) pinfo.type = String(pi.type)
      if (pi.selected) pinfo.selected = String(pi.selected)
      if (typeof pi.count === 'number') pinfo.count = pi.count
      policies.push(pinfo)
    }
  }
  return { available: available, policies: policies }
}

// ── 增量模式（?afterId=N&from=ISO&until=ISO）──────────────────────────────
// 只统计记录编号 > afterId 且时间在 [from, until] 内的新记录，返回「新增部分」。
// 一次只扫几百条新记录，比全量快一个数量级。
async function respondDelta(token, afterId, fromIso, untilIso) {
  function wq(name, args) {
    var a = { afterId: afterId }
    if (fromIso) a.since = fromIso
    if (untilIso) a.until = untilIso
    if (args) for (var k in args) a[k] = args[k]
    return mcpCall(token, name, a)
  }
  var untilQ = untilIso || new Date().toISOString()
  var r = await Promise.all([
    wq('loon_request_stats', { status: OK_STATUS }),                                   // 0 增量总览（不含被拦截）
    wq('loon_request_top', { groupBy: 'policy', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }), // 1 增量策略组（raw）
    wq('loon_request_top', { groupBy: 'node', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }),  // 2 增量节点
    wq('loon_request_top', { groupBy: 'domain', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }), // 3
    wq('loon_request_top', { groupBy: 'domain', status: OK_STATUS, orderBy: 'uploadBytes', limit: 50 }),  // 4
    wq('loon_request_top', { groupBy: 'rule', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }),  // 5
    wq('loon_request_top', { groupBy: 'rule', status: OK_STATUS, orderBy: 'uploadBytes', limit: 50 }),    // 6
    wq('loon_request_top', { groupBy: 'subscription', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }), // 7
    wq('loon_request_top', { groupBy: 'subscription', status: OK_STATUS, orderBy: 'uploadBytes', limit: 50 }),   // 8
    mcpCall(token, 'loon_request_list', { until: untilQ, limit: 1 }),                  // 9 窗口内最大记录编号
    mcpCall(token, 'loon_request_stats', { since: '1h', status: OK_STATUS }),          // 10 近 1 小时总览
    mcpCall(token, 'loon_request_top', { groupBy: 'policy', since: '1h', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }), // 11
    mcpCall(token, 'loon_request_top', { groupBy: 'node', since: '1h', status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 }),   // 12
    mcpCall(token, 'loon_policy_list', { limit: 100 }),                                // 13
    mcpCall(token, 'loon_status', {}),                                                 // 14
    mcpCall(token, 'loon_memory', {}),                                                 // 15
    mcpCall(token, 'loon_request_stats', {}),                                          // 16 实时总览（active）
    fetchSub(),                                                                        // 17
    wq('loon_request_stats', { status: ['rejected'] }),                                // 18 被拦截条数（不算流量）
  ])
  var st = r[0]
  if (st && st.error) {
    return respond(200, { ok: false, delta: true, error: st.error, message: '增量统计失败：' + st.error })
  }
  // 增量策略组（raw）
  var gmap = {}
  absorbTop(gmap, r[1])
  var gkeys = Object.keys(gmap)
  // 每个有新增的策略组，再按最终节点拆一次（和全量口径一致：客户端排除 DIRECT / REJECT* 后才是代理量）
  // 链名（含 '<···>'）或名字是别的组名子串的（如 Tailscale 是链名的子串）：不拆，整组当代理
  // （MCP 的 policy 过滤是「包含」匹配，会把同名前缀的其它组也拉进来）
  function collideDelta(k) {
    for (var ci = 0; ci < gkeys.length; ci++) if (gkeys[ci] !== k && gkeys[ci].indexOf(k) >= 0) return true
    return false
  }
  var gnRes = await Promise.all(gkeys.map(function (k) {
    if (k.indexOf('<···>') >= 0 || collideDelta(k)) return Promise.resolve(null)
    return wq('loon_request_top', { groupBy: 'node', policy: k, status: OK_STATUS, orderBy: 'downloadBytes', limit: 50 })
  }))
  var groupNodes = {}
  for (var gi = 0; gi < gkeys.length; gi++) {
    if (gkeys[gi].indexOf('<···>') >= 0 || collideDelta(gkeys[gi])) {
      var cg0 = gmap[gkeys[gi]]
      groupNodes[gkeys[gi]] = [{ key: gkeys[gi], up: num(cg0.up), down: num(cg0.down), count: num(cg0.count) }]
      continue
    }
    var nm = {}
    absorbTop(nm, gnRes[gi])
    // 链节点名（形如 "Tailscale <···> mitmhub"）是别的策略的，policy 包含匹配会误拉进来，排除
    var lst = Object.keys(nm).filter(function (k2) { return k2.indexOf('<···>') < 0 || k2 === gkeys[gi] }).map(function (k2) { return { key: k2, up: num(nm[k2].up), down: num(nm[k2].down), count: num(nm[k2].count) } })
    if (lst.length) groupNodes[gkeys[gi]] = lst
  }
  var nmap = {}
  absorbTop(nmap, r[2])
  var dmap = {}, rmap = {}, smap = {}
  absorbTop(dmap, r[3]); absorbTop(dmap, r[4])
  absorbTop(rmap, r[5]); absorbTop(rmap, r[6])
  absorbTop(smap, r[7]); absorbTop(smap, r[8])
  var recG = {}, recN = {}
  absorbTop(recG, r[11]); absorbTop(recN, r[12])
  var maxId = afterId
  if (r[9] && !r[9].error && r[9].items && r[9].items.length) maxId = num(r[9].items[0].id) || afterId
  var pol = buildPolicies(r[13])
  var pMap = {}
  for (var pm = 0; pm < pol.policies.length; pm++) pMap[pol.policies[pm].name] = pol.policies[pm]
  // 当前选中节点 / 图标 / 延迟（跟全量一个口径，带 $persistentStore 缓存）
  var metaCur = {}, metaIcon = {}, metaMs = {}
  var benchNames = []
  for (var mg2 = 0; mg2 < gkeys.length; mg2++) {
    var gk = gkeys[mg2]
    if (gk === 'DIRECT' || gk === 'REJECT') continue
    var cn = resolveCurNodeOf(pMap, gk, 0)
    if (cn) metaCur[gk] = cn
    var bestN = '', bestB = 0
    var gnl = groupNodes[gk] || []
    for (var gn2 = 0; gn2 < gnl.length; gn2++) {
      var gnk = gnl[gn2].key
      if (gnk === 'DIRECT' || gnk.indexOf('REJECT') === 0) continue
      var gb = num(gnl[gn2].up) + num(gnl[gn2].down)
      if (gb > bestB) { bestB = gb; bestN = gnk }
    }
    var bn = cn || bestN
    if (bn && benchNames.indexOf(bn) < 0 && benchNames.length < 8) benchNames.push(bn)
  }
  var iconMapD = await getIconMap(token, gkeys.concat(pol.available))
  for (var ik in iconMapD) metaIcon[ik] = iconMapD[ik]
  for (var ik2 = 0; ik2 < gkeys.length; ik2++) {
    var ikn = gkeys[ik2]
    if (metaIcon[ikn]) continue
    if (EXTRA_ICONS[ikn]) metaIcon[ikn] = EXTRA_ICONS[ikn]
    else if (pol.available.indexOf(ikn) < 0) metaIcon[ikn] = FALLBACK_ICON
  }
  var msMapD = await getNodeMsMap(token, benchNames)
  for (var mk in msMapD) if (msMapD[mk] && msMapD[mk].ms) metaMs[mk] = msMapD[mk].ms
  var mem = r[15]
  var statsAll = r[16]
  respond(200, {
    ok: true,
    delta: true,
    t: Date.now(),
    neId: num(st.neId),
    maxId: maxId,
    stats: (function () {
      var rj = (r[18] && !r[18].error) ? num(r[18].count) : 0
      return { up: num(st.uploadBytes), down: num(st.downloadBytes), count: num(st.count) + rj, failed: num(st.failed), rejected: rj }
    })(),
    groups: gkeys.map(function (k) { var g = gmap[k]; return { key: k, up: num(g.up), down: num(g.down), count: num(g.count), failed: num(g.failed), avgMs: num(g.avgMs) } }),
    groupNodes: groupNodes,
    nodes: Object.keys(nmap).map(function (k) { var n = nmap[k]; return { key: k, up: num(n.up), down: num(n.down), count: num(n.count) } }),
    domains: topArr(dmap, 40),
    rules: topArr(rmap, 40),
    subs: topArr(smap, 40),
    recent: {
      stats: statPair(r[10]),
      groups: Object.keys(recG).map(function (k) { return { key: k, up: num(recG[k].up), down: num(recG[k].down) } }),
      nodes: Object.keys(recN).map(function (k) { return { key: k, up: num(recN[k].up), down: num(recN[k].down) } }),
    },
    status: buildStatus(r[14]),
    memory: (mem && !mem.error) ? { usedBytes: num(mem.usedBytes), peakBytes: num(mem.peakBytes), availableBytes: num(mem.availableBytes) } : undefined,
    active: (statsAll && !statsAll.error && statsAll.statuses) ? num(statsAll.statuses.active) : undefined,
    liveCount: (statsAll && !statsAll.error) ? num(statsAll.count) : undefined,
    available: pol.available,
    policies: pol.policies,
    meta: { curNode: metaCur, icon: metaIcon, nodeMs: metaMs },
    sub: r[17] || undefined,
  })
}

;(async function () {
  try {
    var token = ($argument && $argument.token) || ''
    if (!token) {
      return respond(200, { ok: false, error: 'no_token', message: '在 Loon → 插件 → Loon 流量统计 里填 MCP Token' })
    }
    var now = new Date()
    var midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    var iso = new Date(midnight).toISOString()
    var reqUrl = (typeof $request !== 'undefined' && $request && $request.url) ? String($request.url) : ''
    var policyQ = queryParam(reqUrl, 'policy')
    if (policyQ) return await respondDetail(token, policyQ, iso)
    var afterIdQ = queryParam(reqUrl, 'afterId')
    if (afterIdQ !== '') return await respondDelta(token, Math.max(0, Math.floor(Number(afterIdQ) || 0)), queryParam(reqUrl, 'from'), queryParam(reqUrl, 'until'))

    // 今日分时：0 点起每小时一个窗口（当前小时截到 now）
    var hourNow = now.getHours()
    var hourCalls = []
    for (var hh = 0; hh <= hourNow; hh++) {
      var hs = new Date(midnight + hh * 3600000)
      var he = hh === hourNow ? now : new Date(midnight + (hh + 1) * 3600000)
      hourCalls.push(mcpCall(token, 'loon_request_stats', { since: hs.toISOString(), until: he.toISOString(), status: OK_STATUS }))
    }

    var baseCalls = [
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_policy_list', { limit: 100 }),
      mcpCall(token, 'loon_request_stats', { since: iso, status: OK_STATUS }),
      mcpCall(token, 'loon_request_stats', { since: '1h', status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'uploadBytes', limit: 5, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', orderBy: 'downloadBytes', limit: 5, status: OK_STATUS }),
      fetchSub(),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: iso, orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: iso, orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: '1h', orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', since: '1h', orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'node', orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_status', {}),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', since: iso, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'domain', since: iso, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'rule', since: iso, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'rule', since: iso, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'subscription', since: iso, orderBy: 'downloadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'subscription', since: iso, orderBy: 'uploadBytes', limit: 20, status: OK_STATUS }),
      mcpCall(token, 'loon_memory', {}),
      mcpCall(token, 'loon_request_stats', {}),
      // 今日 / 近 1 小时 按策略（规则命中入口）的流量，供小组件「统计范围」切换
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', since: iso, orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', since: iso, orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', since: '1h', orderBy: 'uploadBytes', limit: 50, status: OK_STATUS }),
      mcpCall(token, 'loon_request_top', { groupBy: 'policy', since: '1h', orderBy: 'downloadBytes', limit: 50, status: OK_STATUS }),
    ]
    var HOUR_START = baseCalls.length
    var MAXID_IDX = HOUR_START + hourCalls.length
    var r = await Promise.all(baseCalls.concat(hourCalls).concat([mcpCall(token, 'loon_request_list', { limit: 1 })]))
    var maxIdFull = 0
    if (r[MAXID_IDX] && !r[MAXID_IDX].error && r[MAXID_IDX].items && r[MAXID_IDX].items.length) maxIdFull = num(r[MAXID_IDX].items[0].id)

    var a = r[0], b = r[1], pol = r[2]
    var available = []
    var policies = []
    if (pol && !pol.error && pol.items) {
      for (var p = 0; p < pol.items.length; p++) {
        var pi = pol.items[p]
        if (!pi || !pi.name) continue
        var pnm = String(pi.name)
        available.push(pnm)
        var pinfo = { name: pnm }
        if (pi.type) pinfo.type = String(pi.type)
        if (pi.selected) pinfo.selected = String(pi.selected)
        if (typeof pi.count === 'number') pinfo.count = pi.count
        policies.push(pinfo)
      }
    }
    var pMap = {}
    for (var qi = 0; qi < policies.length; qi++) pMap[policies[qi].name] = policies[qi]
    if (a && a.error && b && b.error) return respond(200, { ok: false, error: a.error, message: '读取 Loon 请求统计失败：' + a.error })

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
          var e = nm[k] || (nm[k] = { key: k, up: 0, down: 0, count: 0, failed: 0, avgMs: 0 })
          e.up = Math.max(e.up, num(it.uploadBytes))
          e.down = Math.max(e.down, num(it.downloadBytes))
          e.count = Math.max(e.count, num(it.count))
          e.failed = Math.max(e.failed, num(it.failed))
          e.avgMs = Math.max(e.avgMs, num(it.avgDurationMs))
        }
      }
      ab(ra); ab(rb)
      var out = { direct: 0, directUp: 0, directDown: 0, proxy: 0, proxyUp: 0, proxyDown: 0, list: [], map: nm }
      Object.keys(nm).forEach(function (k) {
        var e = nm[k]
        var bb = e.up + e.down
        if (k === 'DIRECT') { out.direct += bb; out.directUp += e.up; out.directDown += e.down }
        else if (k.indexOf('REJECT') !== 0) { out.proxy += bb; out.proxyUp += e.up; out.proxyDown += e.down; out.list.push(e) }
      })
      out.list.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })
      return out
    }
    // 近 1 小时、累计的节点分布（只为了算「代理」口径的合计/近1时）
    var splitToday = nodeSplit(r[8], r[9])
    var splitRecent = nodeSplit(r[10], r[11])
    var splitAll = nodeSplit(r[12], r[13])
    today.direct = splitToday.direct
    today.directUp = splitToday.directUp
    today.directDown = splitToday.directDown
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
        var e = map[k] || (map[k] = { key: k, up: 0, down: 0, count: 0, failed: 0, avgMs: 0 })
        e.up = Math.max(e.up, Number(it.uploadBytes) || 0)
        e.down = Math.max(e.down, Number(it.downloadBytes) || 0)
        e.count = Math.max(e.count, Number(it.count) || 0)
        e.failed = Math.max(e.failed, num(it.failed))
        e.avgMs = Math.max(e.avgMs, num(it.avgDurationMs))
      }
    }
    absorb(a)
    absorb(b)

    var groups = Object.keys(map).map(function (k) { return map[k] })
    groups.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })

    var reject = 0
    if (r[22] && !r[22].error) reject = num(r[22].rejected)

    // 规则直连（policy 第一段直接是 DIRECT 的流量）：不属于任何策略组，单独给客户端补一行
    var directRule = null
    for (var dri = 0; dri < groups.length; dri++) {
      if (groups[dri].key === 'DIRECT') {
        directRule = { up: num(groups[dri].up), down: num(groups[dri].down), count: num(groups[dri].count) }
        break
      }
    }

    // 只算「代理」部分：每个策略组再按最终节点(node)拆一次，掉 DIRECT / REJECT* 的流量
    // （像「全球直连」、或选到直连的「Final 兜底」代理量变 0 → 不参与排行）
    var keySet = groups.map(function (g) { return g.key })
    function collide(k) {
      for (var ci = 0; ci < keySet.length; ci++) if (keySet[ci] !== k && keySet[ci].indexOf(k) >= 0) return true
      return false
    }
    var splitRes = await Promise.all(groups.map(function (g) {
      if (g.key === 'DIRECT' || g.key === 'REJECT') return Promise.resolve(null)
      if (g.key.indexOf('<···>') >= 0 || collide(g.key)) return Promise.resolve(null)
      return mcpCall(token, 'loon_request_top', { groupBy: 'node', policy: g.key, orderBy: 'downloadBytes', limit: 50, status: OK_STATUS })
    }))
    var groupNodes = {}
    for (var si = 0; si < groups.length; si++) {
      var g = groups[si]
      if (g.key === 'DIRECT' || g.key === 'REJECT') { g.up = 0; g.down = 0; continue }
      var rr = splitRes[si]
      var pu = 0, pd = 0, bestNode = '', bestBytes = 0
      if (g.key.indexOf('<···>') >= 0 || collide(g.key)) {
        // 链名 / 名字撞车的组：不拆节点，整组当代理（避免包含匹配把前缀相同的其它组拉进来）
        pu = Number(g.up) || 0
        pd = Number(g.down) || 0
        bestNode = g.key
        bestBytes = pu + pd
        groupNodes[g.key] = [{ key: g.key, up: pu, down: pd, count: Number(g.count) || 0 }]
      } else if (rr && !rr.error && rr.items) {
        var gnList = []
        for (var ri = 0; ri < rr.items.length; ri++) {
          var nit = rr.items[ri]
          var nk = String(nit.key == null ? '' : nit.key)
          if (nk.indexOf('<···>') >= 0 && nk !== g.key) continue
          gnList.push({ key: nk, up: num(nit.uploadBytes), down: num(nit.downloadBytes), count: num(nit.count) })
          if (nk === 'DIRECT' || nk.indexOf('REJECT') === 0) continue
          var nb = (Number(nit.uploadBytes) || 0) + (Number(nit.downloadBytes) || 0)
          pu += Number(nit.uploadBytes) || 0
          pd += Number(nit.downloadBytes) || 0
          if (nb > bestBytes) { bestBytes = nb; bestNode = nk }
        }
        groupNodes[g.key] = gnList
      }
      // 保留策略组原始总量（含最终节点是 DIRECT / REJECT 的部分），客户端可在行里展示
      g.rawUp = Number(g.up) || 0
      g.rawDown = Number(g.down) || 0
      g.up = pu
      g.down = pd
      if (bestNode) { g.node = bestNode; g.nodeBytes = bestBytes }
    }
    // 保留代理量为 0 的策略组（up/down=0），让客户端可以把它们置灰列出来
    groups = groups.filter(function (g) { return g.key !== 'DIRECT' && g.key !== 'REJECT' })
    groups.sort(function (x, y) { return (y.up + y.down) - (x.up + x.down) })

    var total = { up: 0, down: 0 }
    for (var j = 0; j < groups.length; j++) { total.up += groups[j].up; total.down += groups[j].down }

    // 当前选中链路 → 最终节点（如 GitHub → 日本优选 → 🇯🇵 日本 02 | SS | JP）
    // pMap 来自 loon_policy_list：策略组有 selected，节点不在 pMap 里（就是终点）
    function resolveCurNode(name, depth) {
      if (!name || depth > 8) return ''
      if (name === 'DIRECT' || name === 'REJECT') return ''
      var p = pMap[name]
      if (p && p.selected) return resolveCurNode(String(p.selected), depth + 1)
      if (p) return ''
      return String(name)
    }
    for (var cg = 0; cg < groups.length; cg++) {
      var cn = ''
      try { cn = resolveCurNode(groups[cg].key, 0) } catch (e) {}
      if (cn) groups[cg].curNode = cn
    }

    // 节点延迟：对排行靠前的策略组测其当前节点延迟（loon_benchmark_node），$persistentStore 缓存 10 分钟
    var targetNodes = []
    for (var mg = 0; mg < groups.length && targetNodes.length < 8; mg++) {
      var mgG = groups[mg]
      var mgNode = mgG.curNode || mgG.node
      if (!(mgG.up + mgG.down > 0) || !mgNode) continue
      if (targetNodes.indexOf(mgNode) < 0) targetNodes.push(mgNode)
    }
    var msMap = await getNodeMsMap(token, targetNodes)
    for (var ag = 0; ag < groups.length; ag++) {
      var agNode = groups[ag].curNode || groups[ag].node
      if (agNode && msMap[agNode] && msMap[agNode].ms) groups[ag].nodeMs = msMap[agNode].ms
    }

    // 策略组图标（缓存 6 小时）
    var allNames = []
    for (var gi0 = 0; gi0 < groups.length; gi0++) if (allNames.indexOf(groups[gi0].key) < 0) allNames.push(groups[gi0].key)
    for (var ai = 0; ai < available.length; ai++) if (allNames.indexOf(available[ai]) < 0) allNames.push(available[ai])
    var iconMap = await getIconMap(token, allNames)
    for (var gi = 0; gi < groups.length; gi++) {
      if (!groups[gi].icon && iconMap[groups[gi].key]) groups[gi].icon = iconMap[groups[gi].key]
    }
    // 透传策略组当前选中的子策略 / 类型（loon_policy_list 的 selected / type）
    for (var pg = 0; pg < groups.length; pg++) {
      var pinf = pMap[groups[pg].key]
      if (pinf) {
        if (pinf.selected) groups[pg].selected = pinf.selected
        if (pinf.type) groups[pg].type = pinf.type
      }
    }
    // available 里没流量的策略组也补进来（0 值，带图标），客户端可以灰显列出
    for (var avi = 0; avi < available.length; avi++) {
      var an = available[avi]
      if (an === 'DIRECT' || an === 'REJECT') continue
      var found = false
      for (var gj = 0; gj < groups.length; gj++) if (groups[gj].key === an) { found = true; break }
      if (!found) {
        var zero = { key: an, up: 0, down: 0, count: 0, icon: iconMap[an] }
        if (pMap[an] && pMap[an].selected) zero.selected = pMap[an].selected
        if (pMap[an] && pMap[an].type) zero.type = pMap[an].type
        groups.push(zero)
      }
    }
    // 不是策略组但会出现在 policy 里的条目（如 [Proxy] 节点 Tailscale）：内置兜底图标
    // sf:<SF Symbol 名> 由 Scripting 视图当系统图标渲染
    for (var eg = 0; eg < groups.length; eg++) {
      if (groups[eg].icon) continue
      if (EXTRA_ICONS[groups[eg].key]) groups[eg].icon = EXTRA_ICONS[groups[eg].key]
      else if (available.indexOf(groups[eg].key) < 0) groups[eg].icon = FALLBACK_ICON
    }

    // 今日 / 近 1 小时 按策略的流量（规则命中入口）：loon_request_top groupBy=policy since
    var polTodayMap = {}, polHourMap = {}
    function absorbPolMap(t, r1, r2) {
      var arr = [r1, r2]
      for (var ai2 = 0; ai2 < arr.length; ai2++) {
        var rr2 = arr[ai2]
        if (!rr2 || rr2.error) continue
        var its = rr2.items || []
        for (var ii2 = 0; ii2 < its.length; ii2++) {
          var it2 = its[ii2]
          var k2 = String(it2.key == null ? '' : it2.key)
          if (!k2) continue
          var e2 = t[k2] || (t[k2] = { up: 0, down: 0 })
          e2.up = Math.max(e2.up, num(it2.uploadBytes))
          e2.down = Math.max(e2.down, num(it2.downloadBytes))
        }
      }
    }
    absorbPolMap(polTodayMap, r[23], r[24])
    absorbPolMap(polHourMap, r[25], r[26])
    for (var tg = 0; tg < groups.length; tg++) {
      var tv = polTodayMap[groups[tg].key]
      if (tv) { groups[tg].todayUp = tv.up; groups[tg].todayDown = tv.down }
      var hv = polHourMap[groups[tg].key]
      if (hv) { groups[tg].hourUp = hv.up; groups[tg].hourDown = hv.down }
    }

    // 今日 Top 域名 / 规则 / 规则集（订阅）
    var tdMap = {}, trMap = {}, tsMap = {}
    absorbTop(tdMap, r[15]); absorbTop(tdMap, r[16])
    absorbTop(trMap, r[17]); absorbTop(trMap, r[18])
    absorbTop(tsMap, r[19]); absorbTop(tsMap, r[20])

    // 今日分时
    var hours = []
    for (var hi = 0; hi <= hourNow; hi++) {
      var hr = r[HOUR_START + hi]
      if (hr && !hr.error) hours.push({ h: hi, up: num(hr.uploadBytes), down: num(hr.downloadBytes), count: num(hr.count) })
      else hours.push({ h: hi, up: 0, down: 0, count: 0 })
    }

    // VPN 运行状态（loon_status）
    var st = r[14]
    var status
    if (st && !st.error) {
      status = {
        startedAt: num(st.startedAt),
        uptimeSeconds: num(st.uptimeSeconds),
        flowMode: st.flowMode ? String(st.flowMode) : '',
        activeProfile: st.activeProfile ? String(st.activeProfile) : '',
        connections: st.connections ? { total: num(st.connections.total), proxy: num(st.connections.proxy), direct: num(st.connections.direct), reject: num(st.connections.reject) } : undefined,
        traffic: st.traffic ? { totalBytes: num(st.traffic.totalBytes), proxyBytes: num(st.traffic.proxyBytes), directBytes: num(st.traffic.directBytes) } : undefined,
      }
    }

    var memRes = r[21]
    var statsAll = r[22]
    var memory
    if (memRes && !memRes.error) {
      memory = { usedBytes: num(memRes.usedBytes), peakBytes: num(memRes.peakBytes), availableBytes: num(memRes.availableBytes) }
    }
    var activeCount
    var allCount = 0
    if (statsAll && !statsAll.error) {
      allCount = num(statsAll.count)
      if (statsAll.statuses) activeCount = num(statsAll.statuses.active)
    }

    respond(200, {
      ok: true,
      t: Date.now(),
      neId: (a && a.neId) || (b && b.neId) || 0,
      count: allCount || (a && a.count) || (b && b.count) || 0,
      groupCount: groups.length,
      total: total,
      groups: groups,
      available: available,
      policies: policies,
      today: today,
      recent: recent,
      domains: domains,
      reject: reject,
      proxyRecent: proxyRecent,
      proxyRecentUp: splitRecent.proxyUp,
      proxyRecentDown: splitRecent.proxyDown,
      proxyTotal: proxyTotal,
      proxyUp: splitAll.proxyUp,
      proxyDown: splitAll.proxyDown,
      directRecent: directRecent,
      directTotal: directTotal,
      directRule: directRule || undefined,
      memory: memory,
      active: activeCount,
      sub: subInfo || undefined,
      status: status,
      todayDomains: topArr(tdMap, 8),
      todayRules: topArr(trMap, 8),
      todaySubs: topArr(tsMap, 8),
      nodeTop: splitAll.list.slice(0, 30),
      hours: hours,
      // 增量账本校准种子（客户端全量刷新时用来重置本地账本）
      maxId: maxIdFull,
      groupNodes: groupNodes,
      todayNodes: splitToday.map,
      allNodes: splitAll.map,
      todayGroups: polTodayMap,
    })
  } catch (e) {
    respond(200, { ok: false, error: String((e && e.message) || e) })
  }
})()
