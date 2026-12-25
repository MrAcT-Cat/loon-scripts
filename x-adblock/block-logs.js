// X / Twitter 广告上报本地拦截（移植自 Reukix/mitmhub presets/x-adblock）
// Loon http-request 脚本版
console.log('X 去广告: 拦截广告日志 ' + $request.url);
$done({
  response: {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: '{}'
  }
});