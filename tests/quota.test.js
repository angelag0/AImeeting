// ============================================================
// tests/quota.test.js — 額度帳本與模型輪替的純函式測試
// ============================================================
// 涵蓋：模型排序與過濾、每分鐘／每日用量計算、
//       單一模型可用性判斷、輪替挑選、撞牆後的觀測學習。
// 執行：node tests/quota.test.js
// ============================================================

const path = require('path');
const QuotaLib = require(path.join(__dirname, '..', 'lib', 'quota.js'));

let failures = 0;
function assert(cond, msg) {
  if (cond) { console.log('  ✓', msg); }
  else { failures++; console.error('  ✗', msg); }
}

const MIN = 60 * 1000;

// ------------------------------------------------------------
console.log('== 模型排序：新的排前面，同版本 flash 勝過 flash-lite ==');
{
  const sorted = QuotaLib.sortModels([
    'gemini-3.1-flash-lite',
    'gemini-3.7-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash'
  ]);
  assert(sorted[0] === 'gemini-3.7-flash', '3.7 Flash 排第一（最新）');
  assert(sorted[1] === 'gemini-3.6-flash', '3.6 Flash 排第二');
  assert(sorted[2] === 'gemini-3.5-flash', '3.5 Flash 勝過同版本的 lite');
  assert(sorted[3] === 'gemini-3.5-flash-lite', '3.5 Flash Lite 排在 3.5 Flash 後面');
  assert(sorted[4] === 'gemini-3.1-flash-lite', '3.1 Flash Lite 墊底（版本最舊）');
}

// ------------------------------------------------------------
console.log('== 每分鐘上限：Flash 5、Flash Lite 15 ==');
{
  assert(QuotaLib.defaultRpm('gemini-3.7-flash') === 5, 'Flash 系列 5 RPM');
  assert(QuotaLib.defaultRpm('gemini-3.1-flash-lite') === 15, 'Flash Lite 系列 15 RPM');
  assert(QuotaLib.defaultRpm('gemini-9.9-unknown') === 5, '未知模型保守給 5');
}

// ------------------------------------------------------------
console.log('== models.list 過濾：只留能做音訊轉錄的 flash 家族 ==');
{
  const resp = {
    models: [
      { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
      // 以下都該被剔除
      { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/imagen-4', supportedGenerationMethods: ['predict'] },
      { name: 'models/gemini-3.5-flash-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-native-audio', supportedGenerationMethods: ['generateContent'] }
    ]
  };
  const list = QuotaLib.filterUsableModels(resp);
  assert(list.length === 2, `只留下 2 個（實際 ${list.length}：${list.join(', ')}）`);
  assert(list[0] === 'gemini-3.7-flash', '結果已照品質排序');
  assert(!list.includes('gemini-flash-latest'), '-latest 別名被剔除（會被 Google 偷改指向）');
  assert(!list.some(m => /preview|image|native-audio/.test(m)), 'preview／image／native-audio 都被剔除');
  assert(!list.some(m => /pro/.test(m)), 'pro 系列被剔除（免費層不給）');
}

// ------------------------------------------------------------
console.log('== 5.8：Gemini 4 只收 hydrogen、transcribe-1 不進輪替 ==');
{
  const resp = {
    models: [
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-transcribe-1', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-live', supportedGenerationMethods: ['bidiGenerateContent'] }
    ]
  };
  const list = QuotaLib.filterUsableModels(resp);
  assert(list.includes('gemini-4-hydrogen'), '4 Hydrogen 收進清單（免費層能用）');
  assert(!list.includes('gemini-4-carbon') && !list.includes('gemini-4-neon'), 'carbon、neon 不收（免費層不給）');
  assert(!list.includes('gemini-transcribe-1'), 'transcribe-1 不進輪替（送法不同，版本一專用）');
  assert(list[0] === 'gemini-4-hydrogen', '4 Hydrogen 排在 3.8 Flash 前面');
  assert(QuotaLib.FALLBACK_MODELS[0] === 'gemini-4-hydrogen', '後備清單第一順位是 4 Hydrogen');
  assert(!QuotaLib.FALLBACK_MODELS.includes('gemini-3.7-flash'), '後備清單不再有已不能選的 3.7 Flash');
  assert(QuotaLib.defaultRpm('gemini-transcribe-1') === 30, 'transcribe-1 每分鐘 30 次');
  assert(QuotaLib.displayName('gemini-4-hydrogen') === '4 Hydrogen', `顯示名稱 4 Hydrogen（實際 ${QuotaLib.displayName('gemini-4-hydrogen')}）`);
  assert(QuotaLib.displayName('gemini-transcribe-1') === 'Transcribe 1', `顯示名稱 Transcribe 1（實際 ${QuotaLib.displayName('gemini-transcribe-1')}）`);
  assert(QuotaLib.displayName('gemini-3.8-flash') === '3.8 Flash', '舊的顯示名稱不受影響');
}

// ------------------------------------------------------------
console.log('== 顯示名稱與第一順位 ==');
{
  assert(QuotaLib.displayName('gemini-3.7-flash') === '3.7 Flash', 'gemini-3.7-flash → 3.7 Flash');
  assert(QuotaLib.displayName('gemini-3.1-flash-lite') === '3.1 Flash Lite', 'lite 顯示成 Flash Lite');

  const base = ['gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'];
  const ordered = QuotaLib.orderWithPreferred(base, 'gemini-3.1-flash-lite');
  assert(ordered[0] === 'gemini-3.1-flash-lite', '使用者選的模型被排到第一順位');
  assert(ordered.length === 3, '其餘模型都還在（沒有漏掉）');

  const gone = QuotaLib.orderWithPreferred(base, 'gemini-2.5-flash');
  assert(gone[0] === 'gemini-3.7-flash', '選的模型已不存在時忽略，照原順序');
}

// ------------------------------------------------------------
console.log('== 用量計算 ==');
{
  const now = Date.parse('2026-08-22T06:00:00Z');   // 太平洋時間 8/21 23:00
  const calls = [
    { t: now - 10 * 1000, model: 'A' },
    { t: now - 30 * 1000, model: 'A' },
    { t: now - 90 * 1000, model: 'A' },     // 超過 60 秒，不算 RPM
    { t: now - 20 * 1000, model: 'B' }
  ];
  assert(QuotaLib.countLastMinute(calls, 'A', now) === 2, '最近一分鐘 A 用了 2 次（90 秒前那次不算）');
  assert(QuotaLib.countLastMinute(calls, 'B', now) === 1, 'B 用了 1 次');
  assert(QuotaLib.countLastMinute(calls, 'C', now) === 0, '沒用過的模型是 0');

  // 每日額度以太平洋時間為準：台灣下午 3 點前後才重置
  const beforeReset = Date.parse('2026-08-22T06:00:00Z');  // 太平洋 8/21
  const afterReset = Date.parse('2026-08-22T08:00:00Z');   // 太平洋 8/22
  assert(QuotaLib.pacificDayKey(beforeReset) !== QuotaLib.pacificDayKey(afterReset),
    '太平洋午夜（台灣下午 3 點前後）跨日，額度重置');
}

// ------------------------------------------------------------
console.log('== 單一模型可用性 ==');
{
  const now = Date.now();
  const M = 'gemini-3.7-flash';   // 5 RPM

  const idle = QuotaLib.checkModel({ calls: [], limits: {}, cooldowns: {} }, M, now);
  assert(idle.ok === true, '沒用過就是可用');

  const cooling = QuotaLib.checkModel(
    { calls: [], limits: {}, cooldowns: { [M]: now + 5 * MIN } }, M, now);
  assert(cooling.ok === false && cooling.reason === 'cooldown', '冷卻中不可用');

  const busy = QuotaLib.checkModel({
    calls: Array.from({ length: 5 }, (_, i) => ({ t: now - i * 1000, model: M })),
    limits: {}, cooldowns: {}
  }, M, now);
  assert(busy.ok === false && busy.reason === 'rpm', '一分鐘內滿 5 次就撞 RPM');
  assert(busy.waitMs > 0 && busy.waitMs <= 60 * 1000, 'RPM 撞牆會算出「等多久有空位」');

  const rpdFull = QuotaLib.checkModel({
    calls: Array.from({ length: 20 }, (_, i) => ({ t: now - (i + 5) * MIN, model: M })),
    limits: { [M]: { rpdObserved: 20 } }, cooldowns: {}
  }, M, now);
  assert(rpdFull.ok === false && rpdFull.reason === 'rpd', '達到觀測到的每日上限就不可用');
  assert(rpdFull.waitMs === null, '每日額度滿沒有「等一下就好」，要等重置');
}

// ------------------------------------------------------------
console.log('== 模型輪替 ==');
{
  const now = Date.now();
  const list = ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite'];

  const fresh = QuotaLib.pickModel({ calls: [], limits: {}, cooldowns: {} }, list, now);
  assert(fresh.model === 'gemini-3.7-flash', '全新狀態挑第一順位（品質優先）');

  const sticky = QuotaLib.pickModel(
    { calls: [], limits: {}, cooldowns: {}, lastGood: 'gemini-3.6-flash' }, list, now);
  assert(sticky.model === 'gemini-3.6-flash',
    '上一段成功的模型優先沿用（同一場會議風格才一致）');

  const skipCool = QuotaLib.pickModel({
    calls: [], limits: {}, cooldowns: { 'gemini-3.7-flash': now + 5 * MIN }
  }, list, now);
  assert(skipCool.model === 'gemini-3.6-flash', '冷卻中的模型自動跳過，換下一個');

  const allBlocked = QuotaLib.pickModel({
    calls: [], limits: {},
    cooldowns: {
      'gemini-3.7-flash': now + 5 * MIN,
      'gemini-3.6-flash': now + 3 * MIN,
      'gemini-3.1-flash-lite': now + 8 * MIN
    }
  }, list, now);
  assert(allBlocked.model === null, '全部卡住時回傳 null');
  assert(Math.abs(allBlocked.waitMs - 3 * MIN) < 1000, '回報「最快多久有模型可用」（3 分鐘）');
  assert(allBlocked.blocked.length === 3, '附上每個模型被擋的原因');

  assert(QuotaLib.shouldWaitInline(5000) === true, '短等待值得原地等');
  assert(QuotaLib.shouldWaitInline(5 * MIN) === false, '長等待不該空等，該換模型或回報');
  assert(QuotaLib.shouldWaitInline(null) === false, '沒有等待時間（額度滿）不該等');
}

// ------------------------------------------------------------
console.log('== 撞牆後的觀測學習 ==');
{
  const now = Date.now();
  const M = 'gemini-3.7-flash';
  const calls = Array.from({ length: 20 }, (_, i) => ({ t: now - (i + 1) * MIN, model: M }));

  const s1 = QuotaLib.learnFromFailure(
    { calls, limits: {}, cooldowns: {}, lastGood: M }, M, 429, now);
  assert(s1.limits[M].rpdObserved === 20, '429 時把「今天已送幾次」記成推定的每日上限');
  assert(s1.cooldowns[M] > now, '429 後進入冷卻');
  assert(s1.lastGood === null, '撞牆的模型不再是優先沿用對象');

  // 再撞一次但今天只送了 15 次 → 上限應該下修，取最小值才會逼近真值
  const fewer = Array.from({ length: 15 }, (_, i) => ({ t: now - (i + 1) * MIN, model: M }));
  const s2 = QuotaLib.learnFromFailure(
    { calls: fewer, limits: { [M]: { rpdObserved: 20 } }, cooldowns: {} }, M, 429, now);
  assert(s2.limits[M].rpdObserved === 15, '觀測到更小的上限就下修（取最小值）');

  const s3 = QuotaLib.learnFromFailure({ calls: [], limits: {}, cooldowns: {} }, M, 503, now);
  assert(s3.cooldowns[M] > now, '503 也會冷卻');
  assert(!s3.limits[M].rpdObserved, '503 是塞車不是額度滿，不該汙染每日上限的觀測值');

  const s4 = QuotaLib.learnFromFailure(
    { calls: [], limits: {}, cooldowns: {}, models: { list: ['x'], fetchedAt: now } }, M, 404, now);
  assert(s4.cooldowns[M] - now > 12 * 60 * MIN, '404（模型被停用）冷凍很久');
  assert(s4.models === null, '404 時清掉清單快取，下次重新向 Google 問一遍');

  const s5 = QuotaLib.learnFromSuccess({ calls: [], limits: {}, cooldowns: {} }, M);
  assert(s5.lastGood === M, '成功後記為優先沿用的模型');
}

// ------------------------------------------------------------
console.log('== 帳本修剪 ==');
{
  const now = Date.now();
  const kept = QuotaLib.pruneCalls([
    { t: now - 1 * MIN, model: 'A' },
    { t: now - 47 * 60 * MIN, model: 'A' },
    { t: now - 49 * 60 * MIN, model: 'A' }
  ], now);
  assert(kept.length === 2, '超過 48 小時的紀錄會被丟掉（帳本不無限長大）');
}

console.log(failures === 0 ? '\n全部通過 ✅' : `\n${failures} 項失敗 ❌`);
process.exit(failures === 0 ? 0 : 1);
