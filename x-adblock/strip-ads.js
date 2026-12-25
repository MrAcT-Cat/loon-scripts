// X / Twitter GraphQL 时间线推广条目清理（移植自 Reukix/mitmhub presets/x-adblock）
// Loon http-response 脚本版
const ENTRY_ID_KEYS = ['entry_id', 'entryId'];
const PROMO_KEYS = ['promoted_metadata', 'promotedMetadata', 'promoted_trend', 'promotedTrend'];
const CHILD_KEYS = ['content', 'item', 'itemContent', 'item_content', 'entry'];

function isPromotedItem(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  for (const k of ENTRY_ID_KEYS) {
    const id = v[k];
    if (typeof id === 'string' && id.toLowerCase().indexOf('promoted') === 0) return true;
  }
  for (const k of PROMO_KEYS) {
    if (v[k] !== undefined && v[k] !== null) return true;
  }
  for (const k of CHILD_KEYS) {
    if (v[k] && isPromotedItem(v[k])) return true;
  }
  return false;
}

function stripPromoted(v, stat) {
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = [];
    for (const item of v) {
      if (isPromotedItem(item)) { stat.removed++; continue; }
      out.push(stripPromoted(item, stat));
    }
    return out;
  }
  for (const key of Object.keys(v)) {
    v[key] = stripPromoted(v[key], stat);
  }
  return v;
}

if ($response.status !== 200 || !$response.body) {
  $done({});
} else {
  let root;
  try {
    root = JSON.parse($response.body);
  } catch (e) {
    $done({});
  }
  if (root) {
    const stat = { removed: 0 };
    const cleaned = stripPromoted(root, stat);
    if (stat.removed > 0) {
      console.log('X 去广告: 移除 ' + stat.removed + ' 条推广');
      $done({ body: JSON.stringify(cleaned) });
    } else {
      $done({});
    }
  }
}