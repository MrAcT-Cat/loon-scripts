// loon-traffic.js — Loon 流量统计面板的数据端（跑在 Loon 里）
// 由插件拦截 http://1.1.1.1/loon-traffic/data 触发；用 $httpClient 调本机 MCP（loon_request_stats）
// 把「直连 / 代理 / 拒绝」的字节汇总成 JSON 回给 Scripting 小组件。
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

function mcpStats(token, args) {
  return new Promise(function (resolve) {
    var body = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'loon_request_stats', arguments: args || {} },
    })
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

function bucket(s) {
  return { up: Number(s.uploadBytes) || 0, down: Number(s.downloadBytes) || 0, count: Number(s.count) || 0 }
}

;(async function () {
  try {
    var token = ($argument && $argument.token) || ''
    if (!token) {
      return respond(200, { ok: false, error: 'no_token', message: '在 Loon → 插件 → Loon 流量统计 里填 MCP Token' })
    }
    var all = await Promise.all([
      mcpStats(token, {}),
      mcpStats(token, { policy: 'DIRECT' }),
      mcpStats(token, { policy: 'REJECT' }),
    ])
    var total = all[0], direct = all[1], reject = all[2]
    if (total.error) return respond(200, { ok: false, error: total.error, message: '读取 Loon 请求统计失败：' + total.error })
    var T = bucket(total)
    var D = direct.error ? { up: 0, down: 0, count: 0 } : bucket(direct)
    var R = reject.error ? { up: 0, down: 0, count: 0 } : bucket(reject)
    var P = {
      up: Math.max(0, T.up - D.up - R.up),
      down: Math.max(0, T.down - D.down - R.down),
      count: Math.max(0, T.count - D.count - R.count),
    }
    respond(200, {
      ok: true, t: Date.now(), neId: total.neId || 0,
      total: T, direct: D, proxy: P, reject: R,
      statuses: total.statuses || {},
      types: total.types || {},
    })
  } catch (e) {
    respond(200, { ok: false, error: String((e && e.message) || e) })
  }
})()
