// Pure helpers for the cache-alarm banner. No React, no DOM, no imports, so the
// same source runs under `node --test` and inside the browser bundle (build.mjs
// inlines it verbatim into client.js).

// DeepSeek official list price, USD per 1M tokens, taken from
// https://api-docs.deepseek.com/quick_start/pricing (fetched 2026-11-25).
// Off-peak is half of peak. A cache write is billed at the miss rate.
const PRICES = {
  flash: { hit: 0.006, miss: 0.3, offHit: 0.003, offMiss: 0.15 },
  pro: { hit: 0.044, miss: 1.32, offHit: 0.022, offMiss: 0.66 },
};

// Peak windows are 01:00-04:00 and 06:00-10:00 UTC, Monday through Friday.
// Chinese public holidays are also off-peak; they are not modelled here, so a
// holiday request is priced as peak, which overstates the waste, never under.
function isPeakTime(when) {
  const at = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(at.getTime())) return true;
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function priceFamily(model) {
  const id = String(model ?? '').toLowerCase();
  if (id.length === 0) return undefined;
  if (id.includes('pro')) return PRICES.pro;
  if (id.includes('flash')) return PRICES.flash;
  return undefined;
}

// The model face is one of several shapes depending on where it is read from;
// accept the common ones and fall back to empty so the price lookup degrades.
function modelNameOf(selection) {
  selection = unwrap(selection);
  if (!selection || typeof selection !== 'object') return '';
  const route = selection.route ?? selection.selected ?? selection.current ?? selection;
  const model = route?.model ?? route?.modelId ?? route?.id ?? '';
  return typeof model === 'object' && model !== null ? String(model.id ?? model.name ?? '') : String(model);
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

// A projection face may hand back the bare value or a `{ value }` wrapper
// depending on how the reader subscribes; accept both.
function unwrap(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if ('uncachedInputTokens' in raw) return raw;
  return 'value' in raw ? raw.value : raw;
}

// tokenUsage projection buckets. Cache write is optional upstream, so a missing
// bucket stays 0 rather than poisoning the rate.
function normalizeUsage(raw) {
  raw = unwrap(raw);
  if (!raw || typeof raw !== 'object') return undefined;
  const usage = {
    uncachedInputTokens: count(raw.uncachedInputTokens),
    outputTokens: count(raw.outputTokens),
    cacheReadTokens: count(raw.cacheReadTokens),
    cacheWriteTokens: count(raw.cacheWriteTokens),
  };
  if (usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === 0) {
    return undefined;
  }
  return usage;
}

// Prompt-side hit rate: cache reads over everything the provider billed as
// prompt. Output tokens never enter it, matching the official meter.
function hitRate(usage) {
  if (!usage) return undefined;
  const prompt = count(usage.uncachedInputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens);
  if (prompt === 0) return undefined;
  return count(usage.cacheReadTokens) / prompt;
}

// Per-message provider usage has a different vocabulary from the session
// projection: inputTokens already excludes cached reads. Both faces map to the
// same four buckets so one renderer serves the composer and every chat row.
function normalizeTurnUsage(raw) {
  raw = unwrap(raw);
  if (!raw || typeof raw !== 'object') return undefined;
  const input = count(raw.uncachedInputTokens ?? raw.inputTokens ?? raw.promptTokens);
  const output = count(raw.outputTokens ?? raw.completionTokens);
  const read = count(raw.cacheReadTokens ?? raw.cachedTokens);
  const write = count(raw.cacheWriteTokens);
  const usage = {
    uncachedInputTokens: input,
    outputTokens: output,
    cacheReadTokens: read,
    cacheWriteTokens: write,
  };
  if (input + output + read + write === 0) return undefined;
  return usage;
}

// Decode speed from the durable timing of one Assistant message. The host's
// performance panel smooths this; here it is the plain this-turn number.
// firstTokenTime -> completedTime, and outputTokens (reasoning included).
function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

// Real speed for one message. Preferred: provider-visible decode window
// (first token -> assembled message). A window that recorded no token delta
// falls back to the step's full elapsed time, then to the turn window, and is
// labelled approximate so the reading never pretends to be decode-only.
function throughput(usage, timing, turnWindow) {
  if (!usage) return undefined;
  const output = count(usage.outputTokens);
  if (output === 0) return undefined;
  const done = positive(timing && timing.completedTime);
  const first = positive(timing && timing.firstTokenTime);
  const stepStart = positive(timing && timing.stepStartTime);
  if (done !== undefined && first !== undefined && done > first) {
    const decodeMs = done - first;
    if (decodeMs >= 100) {
      const ttftMs = stepStart !== undefined && first >= stepStart ? first - stepStart : undefined;
      return { tps: output * 1000 / decodeMs, ttftMs, decodeMs, outputTokens: output, exact: true };
    }
  }
  if (done !== undefined && stepStart !== undefined && done > stepStart) {
    const elapsed = done - stepStart;
    return { tps: output * 1000 / elapsed, ttftMs: undefined, decodeMs: elapsed, outputTokens: output, exact: false };
  }
  const start = positive(turnWindow && turnWindow.startTime);
  const end = positive(turnWindow && turnWindow.endTime);
  if (start !== undefined && end !== undefined && end > start) {
    const elapsed = end - start;
    return { tps: output * 1000 / elapsed, ttftMs: undefined, decodeMs: elapsed, outputTokens: output, exact: false };
  }
  return undefined;
}

function formatTps(value) {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return (value >= 100 ? Math.round(value) : Math.round(value * 10) / 10) + ' tok/s';
}

// The raw Session event stream keeps an attempt's compact stream records, so
// the exact first-token boundary survives even when the rendered assistant
// node dropped its timing. These helpers mirror @deepseek-ai/dsh-llm's
// assistant-stream readers so the client does not depend on that module.
function isTokenDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.text !== '';
  if (chunk.type === 'tool-call-delta') return chunk.argumentsDelta !== '' || chunk.name !== undefined;
  return false;
}

function runFirstTokenTime(run) {
  if (!run || typeof run !== 'object') return undefined;
  if (run.type === 'tool-call-chunks' && run.name !== undefined) return run.time0;
  const fragments = run.type === 'tool-call-chunks' ? run.args : run.texts;
  if (!Array.isArray(fragments) || !Array.isArray(run.dt)) return undefined;
  let time = run.time0;
  if (!Number.isFinite(time)) return undefined;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = run.dt[index - 1];
      if (!Number.isFinite(gap)) return undefined;
      time += gap;
    }
    const fragment = fragments[index];
    if (typeof fragment === 'string' && fragment !== '') return time;
  }
  return undefined;
}

function assistantStreamFirstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue;
    const time = record.type === 'chunk'
      ? (isTokenDelta(record.chunk) ? record.time : undefined)
      : runFirstTokenTime(record);
    if (time !== undefined) return time;
  }
  return undefined;
}
function turnFirstTokenMs(nodes, turn, turnWindow) {
  if (!Array.isArray(nodes) || turn === undefined) return undefined;
  const turnStart = positive(turnWindow && turnWindow.startTime);
  let earliest;
  for (const node of nodes) {
    if (!node || node.kind !== 'assistant' || node.turn !== turn) continue;
    const timing = node.timing;
    const first = positive(timing && timing.firstTokenTime);
    if (first === undefined) continue;
    const base = turnStart ?? positive(timing.stepStartTime);
    if (base === undefined || first < base) continue;
    const value = first - base;
    if (earliest === undefined || value < earliest) earliest = value;
  }
  return earliest;
}

// Whole-log average TTFT from the sessionStats projection: the last fallback
// when no per-turn first-token boundary survives in the loaded window.
function averageTtftMs(raw) {
  const stats = unwrap(raw);
  if (!stats || typeof stats !== 'object') return undefined;
  const steps = count(stats.ttftSteps);
  if (steps <= 0) return undefined;
  return count(stats.ttftMs) / steps;
}

// Keep an existing exact TTFT; otherwise attach the recovered one and record
// how it was obtained so the UI can label it instead of implying exactness.
function withTtft(perf, ttftMs, kind) {
  if (!perf || typeof perf !== 'object') return perf;
  if (typeof perf.ttftMs === 'number') return perf;
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return perf;
  return { ...perf, ttftMs, ttftApprox: kind };
}

function formatSeconds(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  return (ms / 1000).toFixed(2) + 's';
}

// Whole-turn duration (user presses Enter -> turn settles), rendered in a
// human unit. A 15-minute turn must not read as "900.00s".
function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 3600000) {
    const hours = Math.floor(ms / 3600000);
    let minutes = Math.round((ms % 3600000) / 60000);
    if (minutes === 60) return (hours + 1) + '小时';
    return hours + '小时' + minutes + '分';
  }
  if (ms >= 60000) {
    const minutes = Math.floor(ms / 60000);
    let seconds = Math.round((ms % 60000) / 1000);
    if (seconds === 60) return (minutes + 1) + '分';
    return minutes + '分' + seconds + '秒';
  }
  return (ms / 1000).toFixed(2) + 's';
}

function turnDurationMs(turnWindow, now) {
  const start = positive(turnWindow && turnWindow.startTime);
  if (start === undefined) return undefined;
  const end = positive(turnWindow && turnWindow.endTime) ?? positive(now);
  if (end === undefined || end < start) return undefined;
  return end - start;
}

// A failed or stopped turn publishes either a TurnErrorNode or an
// interruption-frozen Assistant prefix. Both get the red cross instead of a
// hit-rate reading, because there is no valid usage to grade.
function isInterrupted(source) {
  if (!source) return false;
  if (source.interrupted === true) return true;
  const finalNode = source.kind === 'turn-tail' ? source.data?.closing?.finalNode : source.finalNode;
  return finalNode?.interrupted === true;
}

function errorForTurn(snapshot, turn) {
  if (turn === undefined) return undefined;
  const nodes = snapshot?.legacy?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  for (const node of nodes) {
    if (node && node.kind === 'turn-error' && node.turn === turn) return node;
  }
  return undefined;
}

// The composer shows the newest turn, so only a terminal error after the
// latest user message counts. A settled assistant row means the turn
// succeeded even if earlier attempts needed a retry.
function tailError(snapshot) {
  const nodes = snapshot?.legacy?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!node) continue;
    if (node.kind === 'user' || node.kind === 'steering') return undefined;
    if (node.kind === 'turn-error') return node;
    if (node.kind === 'turn-max-tokens') return undefined;
    if (node.kind === 'assistant') return node.interrupted ? node : undefined;
    if (node.kind === 'model-retry' && (node.retryState === 'scheduled' || node.retryState === 'cancelled')) {
      return node;
    }
  }
  return undefined;
}

function errorLabel(error) {
  if (!error) return '';
  if (error.kind === 'model-retry') {
    return error.retryState === 'cancelled' ? '重试已取消' : '模型请求失败，重试中';
  }
  if (error.kind === 'assistant') return '已中断';
  if (error.code === 'INTERRUPTED') return '已中断';
  if (error.code === 'ACCOUNT_SIGNED_OUT') return '登录已失效';
  return '请求失败';
}

function errorDetail(error) {
  if (!error) return '';
  if (error.kind === 'model-retry') {
    const failure = error.failure || {};
    return failure.message || failure.code || '模型请求失败';
  }
  return error.message || error.code || '模型未返回结果';
}

function sumUsage(list) {
  const total = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const item of list || []) {
    if (!item) continue;
    total.uncachedInputTokens += count(item.uncachedInputTokens);
    total.outputTokens += count(item.outputTokens);
    total.cacheReadTokens += count(item.cacheReadTokens);
    total.cacheWriteTokens += count(item.cacheWriteTokens);
  }
  return total;
}

// A turn can contain several assistant steps (tool calls, retries, ...).
// "命中" is defined per user turn, so combine every durable step's usage
// instead of grading only the last assistant message.
function usageOfTurn(nodes, turn) {
  if (!Array.isArray(nodes) || turn === undefined) return undefined;
  const list = [];
  for (const node of nodes) {
    if (!node || node.kind !== 'assistant' || node.turn !== turn) continue;
    const usage = normalizeTurnUsage(node.usage);
    if (usage) list.push(usage);
  }
  return list.length > 0 ? sumUsage(list) : undefined;
}

function subtractUsage(after, before) {
  const diff = {
    uncachedInputTokens: count(after?.uncachedInputTokens) - count(before?.uncachedInputTokens),
    outputTokens: count(after?.outputTokens) - count(before?.outputTokens),
    cacheReadTokens: count(after?.cacheReadTokens) - count(before?.cacheReadTokens),
    cacheWriteTokens: count(after?.cacheWriteTokens) - count(before?.cacheWriteTokens),
  };
  const negative = Object.values(diff).some(value => value < 0);
  return negative ? undefined : diff;
}

function classify(rate, thresholds) {
  if (rate === undefined || rate === null) return 'unknown';
  // 只给「真的低」上色：黄线 85%，红线 60%。
  // 原来 95/90 会把正常抖动（88%~94%）全打成黄色，实测最近 60 条里 11 条被上色，
  // 而其中只有 1 条真的低；改成 85/60 后只剩 3 条（1 条红）。
  const warn = thresholds?.warn ?? 0.85;
  const danger = thresholds?.danger ?? 0.6;
  if (rate < danger) return 'danger';
  if (rate < warn) return 'warn';
  return 'ok';
}

// ---- 每步发送规模与缓存命中判定（2026-12-25 恢复原始设计口径） ----
// 用户最初为什么做这个插件：上下文变大以后，一个大回合里模型会被调用很多次（每调用一次工具，下一步就把
// 整段提示词原样再发一遍）。只要某一步的缓存命中特别低，这一大段上下文就是按「未缓存输入」的高价
// 重新计费的，钱就是这样浪费掉的。所以要盯的是「每一步真实发送了多大的提示词、其中缓存命中多少」，
// 把缓存特别低的那一步用红字标出来；不是「提示词一大就变红」。
//   命中率 = cacheRead / (未缓存输入 + 缓存读 + 缓存写)，与官方一致，输出 token 不进分母。
//   红字（danger）< 60%：未缓存占该步发送量 > 40%，即缓存特别低；
//   60%–85% 偏低（warn，保持灰色不打扰）；>= 85% 正常（ok）。
// 判定只看命中率（与提示词绝对大小无关）。整轮合计只是把各步发送量相加，说明这一轮一共发了多少、
// 其中有多少未缓存是按高价计费的；它既不是上下文窗口占用，也不拿它除以任何写死的窗口常量。

// 单步：把该次请求的用量拆成 未缓存输入 / 缓存读 / 缓存写 / 输出 与命中率、颜色档位。
function stepBreakdown(rawUsage) {
  const usage = normalizeTurnUsage(rawUsage);
  if (!usage) return undefined;
  const send = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  // 只有输出、没有任何提示词分桶的样本量不出命中率，也不算「发送」，视为未上报。
  if (send === 0) return undefined;
  const rate = hitRate(usage);
  return {
    send, uncached: usage.uncachedInputTokens, read: usage.cacheReadTokens,
    write: usage.cacheWriteTokens, output: usage.outputTokens,
    rate, tone: classify(rate),
  };
}

// 整轮汇总：steps = [{ step, usage }]，只统计该轮真实上报了用量的步骤。
// 未上报用量的步骤（只见到 step/start、还没见到 assistant/message）单列在 unmeasured，
// 既不计入合计，也不当成 0% 命中判红。
function summarizeSteps(steps) {
  if (!Array.isArray(steps)) return undefined;
  const rows = [];
  const unmeasured = [];
  for (const item of steps) {
    if (!item) continue;
    const b = stepBreakdown(item.usage);
    if (!b) { if (item.step !== undefined) unmeasured.push(item.step); continue; }
    rows.push({ step: item.step, ...b });
  }
  rows.sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  unmeasured.sort((a, b) => (a ?? 0) - (b ?? 0));
  if (rows.length === 0) return undefined;
  const total = { send: 0, uncached: 0, read: 0, write: 0, output: 0 };
  for (const row of rows) {
    total.send += row.send; total.uncached += row.uncached; total.read += row.read;
    total.write += row.write; total.output += row.output;
  }
  // 整轮命中率 = 整轮缓存读 / 整轮发送的提示词总量，仍是命中率，不是占窗口比例。
  const rate = total.send > 0 ? total.read / total.send : undefined;
  const low = rows.filter(row => row.tone === 'danger').map(row => row.step);
  return {
    steps: rows, count: rows.length, unmeasured,
    send: total.send, uncached: total.uncached, read: total.read, write: total.write, output: total.output,
    rate, tone: classify(rate), low, lowCount: low.length,
  };
}

// 命中率显示到一位小数：7.4% 这样的低命中必须能看出「特别低」，不能四舍五入成 7%。
function formatRateFine(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  return Math.round(rate * 1000) / 10 + '%';
}

// 原始 token 数带千分位，悬停里给的是可逐位核对的真实数字。
function formatExactCount(value) {
  return String(Math.round(count(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// 状态栏红字短标最多列出的编号数（2026-12-25 收敛：24 → 6，保证短标很短，不挤掉右侧估费/余额）。
// 超出时只列前 6 个 +「…共N步」，总数不丢；逐行明细在浮窗里。
const LOW_TAG_MAX = 6;
// 浮窗顶部红字汇总行里最多逐个点名的低命中步骤数（再多写「…共N步」；总数始终写明）。
const LOW_LIST_MAX = 24;
// 浮窗在收起状态下最多展示的步骤行数：长回合也不随步数无限增长。
// 16 行预算优先给低命中，但给正常命中保留少量名额（POPUP_NORMAL_RESERVE）：低命中最多占 12 行；
// 低命中不足 12 行时正常命中补满到 16 行；正常命中总数不足 4 时全列。
// （2026-12-25 用户反馈：低命中多时也不能一个正常步骤都不显示——至少保留最近 4 个正常步骤行。）
const POPUP_MAX_ROWS = 16;
const POPUP_NORMAL_RESERVE = 4;

// 状态栏红字的紧凑短标：只列低命中步骤的编号，不把每步明细塞进状态栏。
// 低命中步骤 <= max 时全列（第1/3/13步）；超过时列前 max 个并注明总数（第1/3/13/24…共40步）。
// 明细（未缓存 / 缓存读 / 命中率）一律放悬停浮窗，由逐步行展示。
function formatLowSteps(low, max) {
  const list = Array.isArray(low) ? low.filter(n => typeof n === 'number' && Number.isFinite(n)) : [];
  if (list.length === 0) return '';
  const limit = typeof max === 'number' && max > 0 ? max : 6;
  if (list.length <= limit) return '第' + list.join('/') + '步';
  return '第' + list.slice(0, limit).join('/') + '…共' + list.length + '步';
}

// 悬停浮窗的步骤行挑选（有界，长回合不占满屏幕）：
//   - 正常命中先保留最近 reserve 个名额（默认 4；正常命中总数不足 reserve 时全部保留），
//     所以低命中最多占 maxRows - normalReserve 行（默认 16 - 4 = 12）；按步号升序取前面的低命中，
//     超出部分计入 lowOmitted，绝不静默丢弃（调用方写明「还有 M 个低命中未逐行展开（共 N 个）」）。
//   - 正常步骤在剩余名额内取最近的若干步（升序呈现）；更早的只计数 normalOmitted。
//   - 低命中一个都没有时：正常命中补满到 maxRows 行（最近 16 步）。
//   - 展开全部（调用方传 maxRows = steps.length）时两组都完整返回，不再截断。
// 返回 { low, normal, lowShown, lowTotal, lowOmitted, normalShown, normalTotal, normalOmitted, truncated }。
function popupLayout(steps, opts) {
  const list = (Array.isArray(steps) ? steps : []).filter(row => row && typeof row === 'object');
  const maxRows = opts && typeof opts.maxRows === 'number' && opts.maxRows > 0 ? Math.floor(opts.maxRows) : POPUP_MAX_ROWS;
  const reserve = opts && typeof opts.reserveNormal === 'number' && opts.reserveNormal >= 0 ? Math.floor(opts.reserveNormal) : POPUP_NORMAL_RESERVE;
  const lowAll = list.filter(row => row.tone === 'danger');
  const normalAll = list.filter(row => row.tone !== 'danger');
  // 正常命中的保留名额：不超过 reserve，也不超过实际正常步数；正常步骤一个都没有时不占名额（低命中可占满 16 行）。
  const normalReserve = Math.min(reserve, normalAll.length, maxRows);
  const lowLimit = Math.max(0, maxRows - normalReserve);
  const low = lowAll.slice(0, lowLimit);
  // 正常步骤在剩余行预算内取最近的（升序呈现）。
  const normalBudget = Math.max(0, maxRows - low.length);
  const normal = normalAll.length > normalBudget ? normalAll.slice(normalAll.length - normalBudget) : normalAll;
  return {
    low, normal,
    lowShown: low.length, lowTotal: lowAll.length, lowOmitted: lowAll.length - low.length,
    normalShown: normal.length, normalTotal: normalAll.length, normalOmitted: normalAll.length - normal.length,
    truncated: lowAll.length > low.length || normalAll.length > normal.length,
  };
}

// 悬停浮窗的最大高度（像素）：取视口高度的 60%，且不超过 560px。
// 纯函数便于在 node 里覆盖不同视口高度做断言；调用方在浏览器里传 window.innerHeight。
// 极矮视口（< 67px，现实中不存在）下保底 40px，其余情况都严格不超过 60% 视口。
const POPUP_MAX_HEIGHT = 560;
function popupMaxHeight(viewportHeight) {
  const vh = typeof viewportHeight === 'number' && Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
  return Math.max(40, Math.min(POPUP_MAX_HEIGHT, Math.floor(vh * 0.6)));
}

// 悬停浮窗的位置（纯函数，按鼠标指针坐标算，2026-12-25 用户反馈「显示的位置也不是鼠标的位置」）：
//   优先放在指针右上方：左边 = 指针 x + 12；底边在指针上方 12px（CSS bottom = 视口高 - 指针 y + 12）。
//   右侧放不下时翻到指针左侧（x - 12 - 浮窗宽）；上下哪边空间大放哪边（状态栏贴近底部 → 在上方），
//   上方放不下（远离底部的徽标）就翻到指针下方（top = 指针 y + 14）。
//   left 夹在 [8, 视口宽 - 浮窗宽 - 8]；上方放置时顶边 = 指针 y - 12 - maxHeight 永不低于 8；
//   下方放置时底边 = top + maxHeight 永不超过 视口高 - 8。maxHeight 仍封顶 60% 视口且 <= 560px。
// 返回 { side: 'above'|'below', left, bottom?, top?, maxHeight }（left/top/bottom 为 CSS 像素，可直接用于 fixed 定位）。
const POPUP_GAP = 12;
const POPUP_EDGE = 8;
const POPUP_ASSUMED_WIDTH = 480;
const POPUP_BELOW_SHIFT = 2;
// 尺寸取整（2026-12-25 真实 Chromium 回放发现）：pointer x 是小数（如 519.5、808.2），
// left = x+12 会得到 531.5px；Chromium 对 fixed 定位的小数像素按 1/64px 布局单位取整，
// 实测 531.5 被画到 531、818.2 被画到 818，间距就变成 11.5 而不是 12。这里先把指针坐标和
// 视口取整，保证写进 style 的 left/top/bottom 都是整数 CSS 像素，实测间距稳定 12。
function popupPlacement(pointerX, pointerY, viewportWidth, viewportHeight, opts) {
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const vw = Math.round(Math.max(1, num(viewportWidth, 1280)));
  const vh = Math.round(Math.max(1, num(viewportHeight, 800)));
  const width = Math.round(Math.max(1, num(opts && opts.width, POPUP_ASSUMED_WIDTH)));
  const px = Math.max(0, Math.min(Math.round(num(pointerX, vw / 2)), vw));
  const py = Math.max(0, Math.min(Math.round(num(pointerY, vh - 40)), vh));
  const cap = popupMaxHeight(vh);
  const rightX = px + POPUP_GAP;
  const leftX = px - POPUP_GAP - width;
  let left;
  if (rightX + width <= vw - POPUP_EDGE) left = rightX;
  else if (leftX >= POPUP_EDGE) left = leftX;
  else left = Math.max(POPUP_EDGE, Math.min(rightX, vw - POPUP_EDGE - width));
  const above = py - POPUP_GAP - POPUP_EDGE;          // 指针上方可用高度（扣掉间隙和顶边距）
  const belowTop = py + POPUP_GAP + POPUP_BELOW_SHIFT; // 下方放置时的 CSS top
  const below = vh - POPUP_EDGE - belowTop;            // 指针下方可用高度
  if (above >= below) {
    return { side: 'above', left, bottom: vh - py + POPUP_GAP, maxHeight: Math.max(40, Math.min(cap, above)) };
  }
  return { side: 'below', left, top: belowTop, maxHeight: Math.max(40, Math.min(cap, below)) };
}

// 每步一行文字（悬停明细用）：第N步 发{发送量}＝未缓存{…}＋缓存读{…}（＋缓存写） 命中{一位小数%}
// 红字行的末尾直接写「◀ 缓存低」，编号就是回合里的 step 号（模型第几次被调用）。
function stepRowLine(row) {
  const parts = ['第' + row.step + '步', '发 ' + formatTokens(row.send), '＝未缓存 ' + formatTokens(row.uncached), '+ 缓存读 ' + formatTokens(row.read)];
  if (row.write > 0) parts.push('+ 缓存写 ' + formatTokens(row.write));
  parts.push('命中 ' + formatRateFine(row.rate));
  return parts.join(' ') + (row.tone === 'danger' ? ' ◀ 缓存低' : '');
}

// Money the miss actually spent: had the uncached prompt portion been served
// from cache it would have been billed at the hit rate instead.
function wastedUsd(usage, model, when) {
  const family = priceFamily(model);
  if (!family || !usage) return undefined;
  const peak = isPeakTime(when);
  const hit = peak ? family.hit : family.offHit;
  const miss = peak ? family.miss : family.offMiss;
  const uncached = count(usage.uncachedInputTokens);
  return { usd: uncached * (miss - hit) / 1e6, peak, hit, miss };
}

// The first turn of a session has no prefix to hit, so it is not evidence that
// the route caches badly. Turns that billed almost no prompt are noise too.
function isEvidence(usage, history) {
  if (!usage) return false;
  if ((history?.length ?? 0) === 0) return false;
  return count(usage.uncachedInputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens) >= 1000;
}

function formatTokens(value) {
  const n = count(value);
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function formatRate(rate) {
  if (rate === undefined || rate === null) return '—';
  return `${Math.round(rate * 100)}%`;
}

function formatUsd(usd) {
  if (usd === undefined || usd === null) return '';
  if (usd <= 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

// ---- 真实计费（网关 /v1/usage + model-plaza 价目表） ----
// priceCtx = { prices: { [model]: { input, output, cacheRead, cacheWrite, timePricing } }, rate }
// 价目表是每令牌 USD 的原始价，乘 rate（账户倍率）与 timePricing 当前时段倍率后才是实际扣费。
function priceEntryFor(model, prices) {
  if (!prices || !model) return undefined;
  const key = String(model);
  if (prices[key]) return prices[key];
  const lower = key.toLowerCase();
  const names = Object.keys(prices);
  for (const n of names) if (n.toLowerCase() === lower) return prices[n];
  let best;
  for (const n of names) {
    const nl = n.toLowerCase();
    if (lower.startsWith(nl) || nl.startsWith(lower)) {
      if (!best || n.length > best.length) best = n;
    }
  }
  return best ? prices[best] : undefined;
}

// 网关 time_pricing：{ timezone, weekdays_only, periods:[{start_time,end_time,multiplier}] }
function timeMultiplierOf(tp, when) {
  if (!tp || !Array.isArray(tp.periods) || tp.periods.length === 0) return 1;
  let parts;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tp.timezone || 'Asia/Shanghai',
      hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
    });
    parts = fmt.formatToParts(new Date(when === undefined ? Date.now() : when));
  } catch (e) {
    return 1;
  }
  const get = (type) => {
    const p = parts.find((x) => x.type === type);
    return p ? p.value : '';
  };
  const weekday = get('weekday');
  if (tp.weekdays_only && (weekday === 'Sat' || weekday === 'Sun')) return 1;
  const hh = parseInt(get('hour'), 10) % 24;
  const mm = parseInt(get('minute'), 10) || 0;
  if (Number.isNaN(hh)) return 1;
  const cur = hh * 60 + mm;
  const toMin = (s) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(s || ''));
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : NaN;
  };
  for (const p of tp.periods) {
    const a = toMin(p.start_time);
    const b = toMin(p.end_time);
    if (!Number.isNaN(a) && !Number.isNaN(b) && cur >= a && cur < b) return Number(p.multiplier) || 1;
  }
  return 1;
}

function costUsd(usage, model, ctx, when) {
  if (!usage || !ctx || !ctx.prices) return undefined;
  const e = priceEntryFor(model, ctx.prices);
  if (!e) return undefined;
  const total = count(usage.uncachedInputTokens) * (Number(e.input) || 0)
    + count(usage.cacheReadTokens) * (Number(e.cacheRead) || 0)
    + count(usage.cacheWriteTokens) * (Number(e.cacheWrite) || 0)
    + count(usage.outputTokens) * (Number(e.output) || 0);
  const rate = typeof ctx.rate === 'number' ? ctx.rate : 1;
  return total * rate * timeMultiplierOf(e.timePricing, when);
}

// 浮窗行内容（纯数据，便于单测/回放）：summary 来自 summarizeSteps，whole 是无单步时的整轮兜底。
// expanded=false：收起态，步骤行受 popupLayout 的 POPUP_MAX_ROWS=16 上限约束；低命中优先占满。
// expanded=true：展开态，全部步骤行都列出来，靠浮窗自身 maxHeight + overflowY:auto 内部滚动看全。
function badgeLines(summary, whole, expanded) {
  const lines = [];
  if (summary) {
    lines.push({ text: '本轮发送合计（' + summary.count + ' 步相加，不是窗口占用）', tone: 'head' });
    lines.push({ text: '发送 ' + formatExactCount(summary.send) + ' = 未缓存 ' + formatExactCount(summary.uncached)
      + ' + 缓存读 ' + formatExactCount(summary.read) + (summary.write ? ' + 缓存写 ' + formatExactCount(summary.write) : '') });
    lines.push({ text: '缓存命中 ' + formatRateFine(summary.rate) + '（按发送量加权）；输出另计 ' + formatExactCount(summary.output) });
    if (summary.lowCount > 0) {
      const named = summary.low.length <= LOW_LIST_MAX
        ? '第' + summary.low.join('/') + '步'
        : '第' + summary.low.slice(0, LOW_LIST_MAX).join('/') + '…共' + summary.lowCount + '步';
      lines.push({ text: '缓存特别低 ' + summary.lowCount + ' 步（命中 < 60% ≈ 未缓存占发送量 > 40%）：' + named, tone: 'danger' });
    } else if (summary.rate !== undefined && summary.rate < 0.85) {
      lines.push({ text: '整轮命中偏低（60%–85%），没有低于 60% 的红字步骤', tone: 'dim' });
    }
    const layout = expanded
      ? popupLayout(summary.steps, { maxRows: summary.steps.length })
      : popupLayout(summary.steps);
    if (layout.lowTotal > 0) {
      lines.push({ text: '', tone: 'dim' });
      lines.push({
        text: layout.lowOmitted > 0
          ? '缓存低的步骤（逐行展开前 ' + layout.lowShown + ' 个，共 ' + layout.lowTotal + ' 个）'
          : '缓存低的步骤（' + layout.lowShown + ' 个全列，红字）',
        tone: 'head',
      });
      for (const row of layout.low) lines.push({ text: stepRowLine(row), tone: 'danger' });
      if (layout.lowOmitted > 0) {
        lines.push({
          text: '…还有 ' + layout.lowOmitted + ' 个低命中步骤未逐行展开（共 ' + layout.lowTotal + ' 个低命中）；'
            + '点浮窗底部「展开全部」可在浮窗内滚动看全',
          tone: 'danger',
        });
      }
    }
    if (layout.normalShown > 0) {
      lines.push({ text: '', tone: 'dim' });
      lines.push({
        text: layout.lowTotal > 0
          ? '其余正常步骤（最近 ' + layout.normalShown + ' 个）'
          : '逐步发送明细（最近 ' + layout.normalShown + ' 步，正常命中）',
        tone: 'head',
      });
      for (const row of layout.normal) lines.push({ text: stepRowLine(row), tone: 'normal' });
      if (layout.normalOmitted > 0) {
        lines.push({ text: '更早的 ' + layout.normalOmitted + ' 步正常命中只统计不逐行列（已显示最近 ' + layout.normalShown + ' 步）', tone: 'dim' });
      }
    } else if (layout.normalTotal > 0) {
      // 零展开：低命中已占满 16 行，正常命中的明细一行都不列，只提一嘴有多少步（不出现「最近 0 步」）。
      lines.push({ text: '其余 ' + layout.normalTotal + ' 步正常命中只统计、不逐行列', tone: 'dim' });
    }
    if (summary.unmeasured.length) {
      const named = summary.unmeasured.length <= LOW_LIST_MAX
        ? summary.unmeasured.join('、') : summary.unmeasured.slice(0, LOW_LIST_MAX).join('、') + '…';
      lines.push({ text: '另有 ' + summary.unmeasured.length + ' 步尚未上报用量（第 ' + named + ' 步）：不计入合计，不判红', tone: 'dim' });
    }
    lines.push({ text: '每步：发 = 未缓存 + 缓存读（+ 缓存写）；命中 = 缓存读 ÷ 发送量；红字 = 命中 < 60%', tone: 'dim' });
    lines.push({ text: '窗口占用请看右侧官方圆环（单次请求的投影），这里只算本轮发送量', tone: 'dim' });
  } else {
    lines.push({ text: '本轮发送合计（整轮聚合，没有单步明细）', tone: 'head' });
    lines.push({ text: '发送 ' + formatExactCount(whole.send) + ' = 未缓存 ' + formatExactCount(whole.uncached)
      + ' + 缓存读 ' + formatExactCount(whole.read) + (whole.write ? ' + 缓存写 ' + formatExactCount(whole.write) : '') });
    lines.push({ text: '缓存命中 ' + formatRateFine(whole.rate) + '（按发送量加权）；输出另计 ' + formatExactCount(whole.output) });
    lines.push({ text: '这一步没有单步明细（事件窗口未含各步用量），所以不标红；窗口占用请看右侧官方圆环', tone: 'dim' });
  }
  return lines;
}

export const core = {
  PRICES, isPeakTime, priceFamily, modelNameOf, normalizeUsage, normalizeTurnUsage, hitRate,
  throughput, formatTps, formatSeconds, formatDuration, turnDurationMs,
  turnFirstTokenMs, averageTtftMs, withTtft,
  isTokenDelta, runFirstTokenTime, assistantStreamFirstTokenTime,
  sumUsage, subtractUsage, classify, wastedUsd, isEvidence, usageOfTurn,
  formatTokens, formatRate, formatUsd, unwrap, priceEntryFor, timeMultiplierOf, costUsd,
  stepBreakdown, summarizeSteps, formatRateFine, formatExactCount, formatLowSteps, popupLayout,
  LOW_TAG_MAX, LOW_LIST_MAX, POPUP_MAX_ROWS, POPUP_NORMAL_RESERVE, POPUP_MAX_HEIGHT,
  popupMaxHeight, popupPlacement, stepRowLine, badgeLines,
  isInterrupted, errorForTurn, tailError, errorLabel, errorDetail,
};
