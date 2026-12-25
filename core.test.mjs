import { test } from 'node:test';
import assert from 'node:assert/strict';
import { core } from './core.mjs';

const {
  hitRate, normalizeUsage, normalizeTurnUsage, throughput, formatTps, subtractUsage,
  classify, wastedUsd, isEvidence, formatRate, formatUsd, isPeakTime, modelNameOf, usageOfTurn,
  isInterrupted, errorForTurn, tailError, errorLabel, errorDetail, formatSeconds,
  formatDuration, turnDurationMs,
  turnFirstTokenMs, averageTtftMs, withTtft, isTokenDelta, runFirstTokenTime, assistantStreamFirstTokenTime,
  priceEntryFor, timeMultiplierOf, costUsd,
} = core;

test('costUsd prices cache reads, uncached input and output with the gateway rate', () => {
  const prices = {
    'deepseek-v4.1-flash-1214': { input: 1e-6, output: 4e-6, cacheRead: 2e-8, cacheWrite: 0, timePricing: null },
    'gpt-6.2-sol': { input: 2e-6, output: 8e-6, cacheRead: 5e-7, cacheWrite: 0, timePricing: null },
  };
  const ctx = { prices, rate: 0.08 };
  const usage = { uncachedInputTokens: 1000, cacheReadTokens: 5000, cacheWriteTokens: 0, outputTokens: 1000 };
  // (1000*1e-6 + 5000*2e-8 + 1000*4e-6) * 0.08 = 0.0051 * 0.08 = 0.000408
  assert.ok(Math.abs(costUsd(usage, 'deepseek-v4.1-flash-1214', ctx, 0) - 0.000408) < 1e-12);
  assert.ok(Math.abs(costUsd(usage, 'deepseek-v4.1-flash-1214-extra', ctx, 0) - 0.000408) < 1e-12);
  assert.equal(costUsd(usage, 'unknown-model', ctx, 0), undefined);
  assert.equal(costUsd(undefined, 'gpt-6.2-sol', ctx, 0), undefined);
});

test('timeMultiplierOf applies the gateway peak windows in Asia/Shanghai', () => {
  const tp = { timezone: 'Asia/Shanghai', weekdays_only: true, periods: [
    { start_time: '09:00', end_time: '12:00', multiplier: 2 },
    { start_time: '14:00', end_time: '18:00', multiplier: 2 },
  ] };
  assert.equal(timeMultiplierOf(tp, Date.parse('2026-12-15T02:00:00Z')), 2); // Tue 10:00 +08
  assert.equal(timeMultiplierOf(tp, Date.parse('2026-12-15T05:00:00Z')), 1); // Tue 13:00 +08
  assert.equal(timeMultiplierOf(tp, Date.parse('2026-12-19T02:00:00Z')), 1); // Sat 10:00 +08
  assert.equal(timeMultiplierOf(null, 0), 1);
});

test('priceEntryFor matches exact names first and falls back to a prefix match', () => {
  const prices = { 'deepseek-v4.1-flash': { input: 1 }, 'deepseek-v4.1-flash-1214': { input: 2 } };
  assert.equal(priceEntryFor('deepseek-v4.1-flash-1214', prices).input, 2);
  assert.equal(priceEntryFor('deepseek-v4.1-flash-xyz', prices).input, 1);
  assert.equal(priceEntryFor('other', prices), undefined);
});

test('hitRate divides cache reads by the whole billed prompt', () => {
  assert.equal(hitRate({ uncachedInputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500 }), 0.75);
  assert.equal(hitRate({ uncachedInputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 100, outputTokens: 0 }), 0.5);
});

test('hitRate ignores output tokens and refuses an empty prompt', () => {
  assert.equal(hitRate({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 900 }), undefined);
  assert.equal(hitRate(undefined), undefined);
});

test('normalizeUsage drops junk and zero buckets', () => {
  assert.equal(normalizeUsage(undefined), undefined);
  assert.equal(normalizeUsage({ outputTokens: 0 }), undefined);
  assert.deepEqual(normalizeUsage({ uncachedInputTokens: 10, cacheReadTokens: 'x' }), {
    uncachedInputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  });
});

test('normalizeTurnUsage reads the provider token vocabulary', () => {
  assert.deepEqual(normalizeTurnUsage({
    inputTokens: 1200, outputTokens: 400, cacheReadTokens: 8800, cacheWriteTokens: 32,
  }), {
    uncachedInputTokens: 1200, outputTokens: 400, cacheReadTokens: 8800, cacheWriteTokens: 32,
  });
  assert.equal(normalizeTurnUsage({ outputTokens: 0 }), undefined);
  assert.equal(normalizeTurnUsage({ outputTokens: 'junk' }), undefined);
});

test('throughput is the real decode speed, not a smoothed display value', () => {
  const usage = normalizeTurnUsage({ inputTokens: 100, outputTokens: 500, cacheReadTokens: 900 });
  const perf = throughput(usage, {
    stepStartTime: 1000, firstTokenTime: 1500, completedTime: 5500,
  });
  assert.equal(perf.tps, 125);
  assert.equal(perf.ttftMs, 500);
  assert.equal(perf.decodeMs, 4000);
  assert.equal(formatTps(perf.tps), '125 tok/s');
  assert.equal(formatTps(12.34), '12.3 tok/s');
  assert.equal(throughput(usage, { firstTokenTime: 100, completedTime: 150 }), undefined);
  assert.equal(throughput(usage, undefined), undefined);
});

test('throughput survives a missing first-token timestamp', () => {
  const usage = normalizeTurnUsage({ inputTokens: 100, outputTokens: 500, cacheReadTokens: 900 });
  // firstTokenTime is null in windows that recorded no token delta: never treat
  // it as 0 (that produced a five-decade decode duration).
  const perf = throughput(usage, { stepStartTime: 1000, firstTokenTime: null, completedTime: 6000 }, undefined);
  assert.equal(perf.exact, false);
  assert.equal(perf.decodeMs, 5000);
  assert.equal(perf.tps, 100);
  const turnOnly = throughput(usage, { stepStartTime: null, firstTokenTime: null, completedTime: 6000 },
    { startTime: 1000, endTime: 6000 });
  assert.equal(turnOnly.tps, 100);
  assert.equal(throughput(usage, { stepStartTime: null, firstTokenTime: null, completedTime: 6000 }, undefined), undefined);
});

test('turnFirstTokenMs recovers a first token when the final step lacks one', () => {
  const nodes = [
    { kind: 'assistant', turn: 2, timing: { stepStartTime: 1000, firstTokenTime: 1600, completedTime: 5000 } },
    { kind: 'assistant', turn: 2, timing: { stepStartTime: 5000, firstTokenTime: null, completedTime: 8000 } },
    { kind: 'assistant', turn: 3, timing: { stepStartTime: 9000, firstTokenTime: 9500, completedTime: 10000 } },
  ];
  assert.equal(turnFirstTokenMs(nodes, 2, { startTime: 900, endTime: 8000 }), 700);
  assert.equal(turnFirstTokenMs(nodes, 2, undefined), 600);
  assert.equal(turnFirstTokenMs(nodes, 4, undefined), undefined);
  assert.equal(turnFirstTokenMs(undefined, 2, undefined), undefined);
});

test('averageTtftMs falls back to the whole-log average only with counted steps', () => {
  assert.equal(averageTtftMs({ ttftMs: 1500, ttftSteps: 3 }), 500);
  assert.equal(averageTtftMs({ value: { ttftMs: 900, ttftSteps: 2 } }), 450);
  assert.equal(averageTtftMs({ ttftMs: 0, ttftSteps: 0 }), undefined);
  assert.equal(averageTtftMs(undefined), undefined);
});

test('withTtft only fills an absent reading and marks how it was recovered', () => {
  const perf = { tps: 100, decodeMs: 1000, exact: true };
  assert.deepEqual(withTtft(perf, 500, 'turn'), { tps: 100, decodeMs: 1000, exact: true, ttftMs: 500, ttftApprox: 'turn' });
  assert.equal(withTtft({ ...perf, ttftMs: 300 }, 500, 'turn').ttftMs, 300);
  assert.equal(withTtft(undefined, 500, 'turn'), undefined);
});

test('subtractUsage measures one turn and rejects a backwards sample', () => {
  assert.deepEqual(
    subtractUsage(
      { uncachedInputTokens: 500, outputTokens: 300, cacheReadTokens: 4000, cacheWriteTokens: 10 },
      { uncachedInputTokens: 200, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 10 },
    ),
    { uncachedInputTokens: 300, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 0 },
  );
  assert.equal(subtractUsage({ uncachedInputTokens: 1 }, { uncachedInputTokens: 5 }), undefined);
});

test('usageOfTurn sums every assistant step of the same turn', () => {
  const nodes = [
    { kind: 'assistant', turn: 7, usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 100, outputTokens: 50 } },
    { kind: 'assistant', turn: 7, usage: { inputTokens: 2000, cacheReadTokens: 18000, cacheWriteTokens: 0, outputTokens: 70 } },
    { kind: 'assistant', turn: 8, usage: { inputTokens: 9999, cacheReadTokens: 0, outputTokens: 1 } },
    { kind: 'user', turn: 7 },
  ];
  assert.deepEqual(usageOfTurn(nodes, 7), {
    uncachedInputTokens: 3000, outputTokens: 120, cacheReadTokens: 27000, cacheWriteTokens: 100,
  });
  assert.equal(usageOfTurn(nodes, 9), undefined);
});

test('classify uses the 85/60 cut points', () => {
  assert.equal(classify(0.99), 'ok');
  assert.equal(classify(0.9), 'ok');
  assert.equal(classify(0.85), 'ok');
  assert.equal(classify(0.84), 'warn');
  assert.equal(classify(0.6), 'warn');
  assert.equal(classify(0.59), 'danger');
  assert.equal(classify(0.1), 'danger');
  assert.equal(classify(undefined), 'unknown');
  assert.equal(classify(0.5, { warn: 0.4, danger: 0.2 }), 'ok');
});

test('wastedUsd prices an uncached prompt at the official peak rate', () => {
  const monday = new Date('2026-11-23T02:00:00Z'); // Monday 02:00 UTC = peak
  const priced = wastedUsd({ uncachedInputTokens: 1_000_000 }, 'deepseek-v4.1-flash-1017', monday);
  assert.equal(priced.peak, true);
  assert.equal(priced.usd, 0.3 - 0.006);
});

test('wastedUsd halves the rate off peak and on weekends', () => {
  const mondayNight = new Date('2026-11-23T22:00:00Z');
  const saturdayPeakHours = new Date('2026-11-28T02:00:00Z');
  assert.equal(isPeakTime(mondayNight), false);
  assert.equal(isPeakTime(saturdayPeakHours), false);
  const offPeak = wastedUsd({ uncachedInputTokens: 1_000_000 }, 'deepseek-v4.1-flash-1017', mondayNight);
  assert.equal(offPeak.peak, false);
  assert.equal(offPeak.usd, 0.15 - 0.003);
});

test('wastedUsd picks the pro price and gives up on an unknown model', () => {
  const peak = new Date('2026-11-23T02:00:00Z');
  assert.equal(wastedUsd({ uncachedInputTokens: 1_000_000 }, 'deepseek-v4-pro-0813', peak).usd, 1.32 - 0.044);
  assert.equal(wastedUsd({ uncachedInputTokens: 1000 }, 'gpt-6.1-sol', peak), undefined);
  assert.equal(wastedUsd({ uncachedInputTokens: 1000 }, '', peak), undefined);
});

test('isEvidence skips the cold first turn and negligible prompts', () => {
  const turn = { uncachedInputTokens: 4000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 };
  assert.equal(isEvidence(turn, []), false);
  assert.equal(isEvidence(turn, [{ uncachedInputTokens: 1 }]), true);
  assert.equal(isEvidence({ uncachedInputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }, [{ x: 1 }]), false);
});

test('formatters stay readable', () => {
  assert.equal(formatRate(0.824), '82%');
  assert.equal(formatRate(undefined), '—');
  assert.equal(formatUsd(0.00042), '$0.0004');
  assert.equal(formatUsd(0), '$0');
  assert.equal(formatUsd(undefined), '');
  assert.equal(formatSeconds(5260), '5.26s');
  assert.equal(formatSeconds(397), '0.40s');
  assert.equal(formatSeconds(undefined), '—');
  assert.equal(formatDuration(13090), '13.09s');
  assert.equal(formatDuration(953000), '15分53秒');
  assert.equal(formatDuration(undefined), '—');
});

test('turnDurationMs measures the whole user turn, not one step', () => {
  assert.equal(turnDurationMs({ startTime: 1000, endTime: 954000 }), 953000);
  assert.equal(turnDurationMs({ startTime: 1000, endTime: 954000 }, 2000000), 953000);
  assert.equal(turnDurationMs({ startTime: 1000 }, 61000), 60000);
  assert.equal(turnDurationMs({ endTime: 954000 }), undefined);
  assert.equal(turnDurationMs({ startTime: 2000, endTime: 1000 }), undefined);
});

test('modelNameOf reads the common selection shapes', () => {
  assert.equal(modelNameOf({ provider: 'foxrouter', model: 'deepseek-v4.1-flash-1017' }), 'deepseek-v4.1-flash-1017');
  assert.equal(modelNameOf({ route: { model: 'deepseek-pro' } }), 'deepseek-pro');
  assert.equal(modelNameOf({ value: { selected: { modelId: 'm2' } } }), 'm2');
  assert.equal(modelNameOf({ model: { id: 'm3' } }), 'm3');
  assert.equal(modelNameOf(undefined), '');
});

test('an unreadable model still yields a Flash-priced waste figure', () => {
  const usage = { uncachedInputTokens: 1e6, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  assert.equal(wastedUsd(usage, '', Date.UTC(2026, 10, 25, 2, 0)), undefined);
  assert.ok(wastedUsd(usage, 'flash', Date.UTC(2026, 10, 25, 2, 0)).usd > 0);
});

test('a turn error or interrupted assistant maps to the red cross', () => {
  const snapshot = {
    legacy: {
      nodes: [
        { kind: 'user', turn: 1 },
        { kind: 'assistant', turn: 1, messageId: 'm1', usage: { inputTokens: 100, outputTokens: 5 } },
        { kind: 'turn-error', turn: 1, message: 'provider disconnected', code: 'ETIMEDOUT' },
      ],
    },
  };
  assert.equal(errorForTurn(snapshot, 1)?.message, 'provider disconnected');
  assert.equal(tailError(snapshot)?.kind, 'turn-error');
  assert.equal(errorLabel(tailError(snapshot)), '请求失败');
  assert.equal(errorDetail(tailError(snapshot)), 'provider disconnected');
  assert.equal(isInterrupted({ kind: 'assistant', interrupted: true }), true);
  assert.equal(isInterrupted({ kind: 'assistant' }), false);
});

test('tailError ignores an old error once the next user turn starts', () => {
  const snapshot = {
    legacy: {
      nodes: [
        { kind: 'turn-error', turn: 1, message: 'old failure' },
        { kind: 'user', turn: 2 },
      ],
    },
  };
  assert.equal(tailError(snapshot), undefined);
});

test('a settled assistant after a retry is not an error', () => {
  const snapshot = {
    legacy: {
      nodes: [
        { kind: 'model-retry', turn: 1, retryState: 'started', failure: { message: 'timeout' } },
        { kind: 'assistant', turn: 1, messageId: 'm1' },
      ],
    },
  };
  assert.equal(tailError(snapshot), undefined);
  assert.equal(errorLabel({ kind: 'model-retry', retryState: 'scheduled', failure: { message: 'x' } }), '模型请求失败，重试中');
  assert.equal(errorDetail({ kind: 'model-retry', retryState: 'scheduled', failure: { message: 'x' } }), 'x');
});

test('assistantStreamFirstTokenTime finds the first real token in chunk records', () => {
  const stream = [
    { type: 'chunk', time: 1000, chunk: { type: 'text-delta', text: '' } },
    { type: 'chunk', time: 1200, chunk: { type: 'reasoning-delta', text: 'think' } },
    { type: 'chunk', time: 1400, chunk: { type: 'text-delta', text: 'hello' } },
  ];
  assert.equal(isTokenDelta({ type: 'text-delta', text: '' }), false);
  assert.equal(isTokenDelta({ type: 'text-delta', text: 'x' }), true);
  assert.equal(isTokenDelta({ type: 'tool-call-delta', argumentsDelta: '', name: undefined }), false);
  assert.equal(assistantStreamFirstTokenTime(stream), 1200);
  assert.equal(assistantStreamFirstTokenTime([]), undefined);
  assert.equal(assistantStreamFirstTokenTime(undefined), undefined);
});

test('assistantStreamFirstTokenTime expands packed text and tool-call runs', () => {
  const textRun = [
    { type: 'text-chunks', time0: 2000, dt: [100, 200], texts: ['', 'hello', ''] },
  ];
  assert.equal(runFirstTokenTime(textRun[0]), 2100);
  assert.equal(assistantStreamFirstTokenTime(textRun), 2100);
  const toolRun = [
    { type: 'tool-call-chunks', time0: 3000, dt: [50], args: ['', '{"q":1}'] },
  ];
  assert.equal(assistantStreamFirstTokenTime(toolRun), 3050);
  const namedToolRun = [
    { type: 'tool-call-chunks', time0: 4000, dt: [50], args: ['', ''], name: 'search' },
  ];
  assert.equal(assistantStreamFirstTokenTime(namedToolRun), 4000);
});

// ---- 2026-12-25 STEP_CACHE_LOW：每步发送规模与红字判定（只用命中率，不看大小） ----
const { stepBreakdown, summarizeSteps, formatRateFine, formatExactCount } = core;

// 实例数据：会话 sb-0e883f0d… 的 turn 11 六步（来自 assistant/message 的 data.usage，
// 字段为 inputTokens / cacheReadTokens / outputTokens，inputTokens 已是未缓存输入）。
const TURN11 = [
  { step: 1, usage: { inputTokens: 4088, cacheReadTokens: 134144, outputTokens: 773 } },
  { step: 2, usage: { inputTokens: 15522, cacheReadTokens: 137984, outputTokens: 471 } },
  { step: 3, usage: { inputTokens: 6814, cacheReadTokens: 153344, outputTokens: 254 } },
  { step: 4, usage: { inputTokens: 6050, cacheReadTokens: 160000, outputTokens: 4252 } },
  { step: 5, usage: { inputTokens: 2647, cacheReadTokens: 165888, outputTokens: 3650 } },
  { step: 6, usage: { inputTokens: 2246, cacheReadTokens: 168448, outputTokens: 778 } },
];

test('step breakdown: send = uncached + cacheRead + cacheWrite, hit rate is read / send', () => {
  const b = stepBreakdown({ inputTokens: 15522, cacheReadTokens: 137984, outputTokens: 471 });
  assert.equal(b.send, 153506);
  assert.equal(b.uncached, 15522);
  assert.equal(b.read, 137984);
  assert.equal(b.write, 0);
  assert.equal(b.output, 471);
  assert.ok(Math.abs(b.rate - 137984 / 153506) < 1e-12);
  assert.equal(stepBreakdown(undefined), undefined);
  assert.equal(stepBreakdown({ outputTokens: 5 }), undefined);
});

test('red is decided by low cache hit, never by prompt size', () => {
  // 很大但缓存几乎全命中：160K 发送、96% 命中 → 不上红。
  assert.equal(stepBreakdown({ inputTokens: 6050, cacheReadTokens: 160000, outputTokens: 4252 }).tone, 'ok');
  // 很大且缓存几乎全失败：190K 发送、全未缓存 → 红。
  assert.equal(stepBreakdown({ inputTokens: 190203, cacheReadTokens: 0, outputTokens: 254 }).tone, 'danger');
  // 很小但同样全未缓存：冷启动/失效的小请求也是红（只看命中率）。
  assert.equal(stepBreakdown({ inputTokens: 500, cacheReadTokens: 0, outputTokens: 10 }).tone, 'danger');
  // 很小且高命中 → 正常。
  assert.equal(stepBreakdown({ inputTokens: 100, cacheReadTokens: 900_000, outputTokens: 10 }).tone, 'ok');
  // 边界沿用 classify：恰好 60% 是偏低（灰），低于 60% 才红；恰好 85% 正常；含缓存写进分母。
  assert.equal(stepBreakdown({ inputTokens: 40, cacheReadTokens: 60 }).tone, 'warn');
  assert.equal(stepBreakdown({ inputTokens: 41, cacheReadTokens: 59 }).tone, 'danger');
  assert.equal(stepBreakdown({ inputTokens: 15, cacheReadTokens: 85 }).tone, 'ok');
  // 缓存写进分母、且按「未命中」计（60/100 = 60% → 偏低灰，不到红）。
  assert.equal(stepBreakdown({ inputTokens: 10, cacheReadTokens: 60, cacheWriteTokens: 30 }).tone, 'warn');
  assert.equal(stepBreakdown({ inputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 40 }).tone, 'danger'); // 50%
  // 只有缓存写、没有读的新前缀：命中 0% → 红。
  assert.equal(stepBreakdown({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 3000 }).tone, 'danger');
});

test('turn 11 real data: per-step numbers, weighted hit, and the red line on step 2', () => {
  const s = summarizeSteps(TURN11);
  assert.equal(s.count, 6);
  assert.deepEqual(s.steps.map(r => r.send), [138232, 153506, 160158, 166050, 168535, 170694]);
  assert.deepEqual(s.steps.map(r => r.uncached), [4088, 15522, 6814, 6050, 2647, 2246]);
  assert.deepEqual(s.steps.map(r => r.read), [134144, 137984, 153344, 160000, 165888, 168448]);
  assert.deepEqual(s.steps.map(r => r.tone), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  // 实测最低命中的是第 2 步：153,506 发了 15,522 未缓存（10.1%），仍 >= 60%，不红。
  const lowest = s.steps.reduce((a, b) => (a.rate <= b.rate ? a : b));
  assert.equal(lowest.step, 2);
  assert.equal(formatRateFine(lowest.rate), '89.9%');
  // 整轮合计 = 各步相加：957,175 发送 = 37,367 未缓存 + 919,808 缓存读。
  assert.equal(s.send, 957175);
  assert.equal(s.uncached, 37367);
  assert.equal(s.read, 919808);
  assert.equal(s.write, 0);
  assert.equal(s.output, 10178);
  assert.equal(s.send, s.uncached + s.read + s.write);
  assert.ok(Math.abs(s.rate - 919808 / 957175) < 1e-12);
  assert.equal(formatRateFine(s.rate), '96.1%');
  assert.deepEqual(s.low, []);
  assert.deepEqual(s.unmeasured, []);
});

test('a low-hit step in the same turn turns red while high-hit large steps stay normal', () => {
  const steps = [
    ...TURN11,
    { step: 7, usage: { inputTokens: 172322, cacheReadTokens: 12800, outputTokens: 1949 } },   // 命中 6.9%
    { step: 8, usage: { inputTokens: 13587, cacheReadTokens: 172672, outputTokens: 843 } },   // 92.7% ok
    { step: 9, usage: { inputTokens: 50000, cacheReadTokens: 150000, outputTokens: 10 } },    // 75% warn（不红）
  ];
  const s = summarizeSteps(steps);
  assert.deepEqual(s.low, [7]);
  assert.equal(s.lowCount, 1);
  assert.equal(s.steps[6].tone, 'danger');
  assert.equal(formatRateFine(s.steps[6].rate), '6.9%');
  assert.equal(s.steps[8].tone, 'warn');
  assert.equal(s.steps[5].tone, 'ok');
  // 合计仍是各步相加，绝不因此变成「占窗口」；发送量可以超过 1M 也不产生百分比。
  assert.equal(s.send, 957175 + 172322 + 12800 + 13587 + 172672 + 50000 + 150000);
  assert.equal(s.count, 9);
  assert.equal('pct' in s, false);
  assert.ok(!JSON.stringify(s).includes('1000000'));
});

test('steps without usage are not counted and never graded as 0% red', () => {
  const s = summarizeSteps([...TURN11, { step: 7, usage: undefined }, { step: 8 }]);
  assert.equal(s.count, 6);
  assert.deepEqual(s.unmeasured, [7, 8]);
  assert.deepEqual(s.low, []);
  assert.equal(summarizeSteps([]), undefined);
  assert.equal(summarizeSteps(undefined), undefined);
  assert.equal(summarizeSteps([{ step: 1, usage: { outputTokens: 3 } }]), undefined);
});

test('summarizeSteps sorts by step and accepts the uncached/cacheRead field names too', () => {
  const s = summarizeSteps([
    { step: 2, usage: { uncachedInputTokens: 1, cacheReadTokens: 9, cacheWriteTokens: 0, outputTokens: 1 } },
    { step: 1, usage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } },
  ]);
  assert.deepEqual(s.steps.map(r => r.step), [1, 2]);
  assert.deepEqual(s.low, [1]);
  assert.equal(s.steps[1].tone, 'ok');
  assert.equal(s.send, 20);
  // 缓存写计入发送量、计入命中率分母（未命中）：
  const w = stepBreakdown({ uncachedInputTokens: 1, cacheReadTokens: 9, cacheWriteTokens: 10, outputTokens: 1 });
  assert.equal(w.send, 20);
  assert.equal(w.write, 10);
  assert.equal(w.rate, 0.45);
  assert.equal(w.tone, 'danger');
});

test('fine-grained rate and exact counts keep low values readable', () => {
  assert.equal(formatRateFine(0.0742795), '7.4%');
  assert.equal(formatRateFine(0.8988834), '89.9%');
  assert.equal(formatRateFine(undefined), '—');
  assert.equal(formatExactCount(957175), '957,175');
  assert.equal(formatExactCount(0), '0');
  assert.equal(formatExactCount(undefined), '0');
});

// ---- 状态栏收敛 + 浮窗有界（2026-12-25 监工审查后；同日长回合再收敛为 popupLayout） ----
const { formatLowSteps, popupLayout, badgeLines, stepRowLine, LOW_TAG_MAX, LOW_LIST_MAX, POPUP_MAX_ROWS } = core;

test('inline red tag lists only step numbers, never per-step amounts', () => {
  assert.equal(formatLowSteps([], 4), '');
  assert.equal(formatLowSteps(undefined, 4), '');
  assert.equal(formatLowSteps([2], 4), '第2步');
  assert.equal(formatLowSteps([1, 3, 13, 24], 4), '第1/3/13/24步');
  assert.equal(formatLowSteps([1, 3, 13, 24, 31], 4), '第1/3/13/24…共5步');
  assert.equal(formatLowSteps([1, 3, 13, 24, 31], 6), '第1/3/13/24/31步');
  assert.ok(!/%/.test(formatLowSteps([1, 3, 13, 24, 31], 6)));
  // 上线上限收到 6：7 个低命中只列 6 个编号 + 总数，长度有界。
  assert.equal(LOW_TAG_MAX, 6);
  assert.equal(formatLowSteps([2, 5, 9, 14, 21, 33, 40]), '第2/5/9/14/21/33…共7步');
  assert.equal(formatLowSteps([2, 5, 9, 14, 21, 33]), '第2/5/9/14/21/33步');
  assert.ok(formatLowSteps(Array.from({ length: 300 }, (_, i) => i + 1)).length <= 40);
});

// 造 n 步（步号 1..n），lowSteps 指定的步号低命中（其余高命中正常）。
function makeSteps(n, lowSteps) {
  const lowSet = new Set(lowSteps);
  const rows = [];
  for (let i = 1; i <= n; i++) {
    rows.push({ step: i, send: 150000, uncached: lowSet.has(i) ? 90000 : 3000, read: lowSet.has(i) ? 60000 : 147000, write: 0, output: 200,
      rate: lowSet.has(i) ? 0.4 : 0.98, tone: lowSet.has(i) ? 'danger' : 'ok' });
  }
  return rows;
}

test('popup layout is bounded, low-hit steps come first, omissions are counted not dropped', () => {
  // 40 步、4 个低命中（第 1/3/13/24 步）：全列，正常步骤补最近的 12 个，凑满 16 行上限。
  const forty = makeSteps(40, [1, 3, 13, 24]);
  const p = popupLayout(forty);
  assert.deepEqual(p.low.map(r => r.step), [1, 3, 13, 24]);
  assert.ok(p.low.every(r => r.tone === 'danger'));
  assert.deepEqual(p.normal.map(r => r.step), [29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
  assert.equal(p.low.length + p.normal.length, POPUP_MAX_ROWS);
  assert.equal(p.lowOmitted, 0);
  assert.equal(p.normalOmitted, 24);
  assert.equal(p.normalTotal, 36);
  assert.equal(p.lowTotal, 4);
  assert.equal(p.truncated, true);
  // 两组不重叠（叠满时最近正常步让位给低命中步）。
  const ids = [...p.low, ...p.normal].map(r => r.step);
  assert.equal(new Set(ids).size, ids.length);
  // 步骤少：全列、不省略。
  const few = popupLayout(forty.slice(0, 6));
  assert.equal(few.truncated, false);
  assert.deepEqual(few.low.map(r => r.step), [1, 3]);
  assert.equal(few.normal.length, 4);
  assert.equal(few.normalOmitted, 0);
  // 空输入。
  assert.deepEqual(popupLayout(undefined), { low: [], normal: [], lowShown: 0, lowTotal: 0, lowOmitted: 0, normalShown: 0, normalTotal: 0, normalOmitted: 0, truncated: false });
});

test('stress: 300 steps with 30 low-hit steps keeps the popup bounded and never loses low-hit counts', () => {
  // 每 10 步一个低命中：第 10, 20, …, 300 步，共 30 个；其余 270 步正常命中。
  const lowSteps = Array.from({ length: 30 }, (_, i) => (i + 1) * 10);
  const steps = makeSteps(300, lowSteps);
  const layout = popupLayout(steps);
  // 行数硬上限 16；低命中最多占 12 行，给正常命中保留最近 4 个名额（2026-12-25 用户反馈）。
  assert.equal(POPUP_MAX_ROWS, 16);
  assert.equal(core.POPUP_NORMAL_RESERVE, 4);
  assert.equal(core.POPUP_MAX_LOW, undefined);
  assert.ok(layout.low.length + layout.normal.length <= POPUP_MAX_ROWS);
  assert.equal(layout.low.length, 12);
  assert.equal(layout.normal.length, 4);
  assert.equal(layout.lowOmitted, 18);
  assert.equal(layout.normalOmitted, 266);
  // 收起态逐行展开的是最前面的 12 个低命中（步号升序、每行红字明细带 ◀ 缓存低），正常只留最近 4 个。
  assert.deepEqual(layout.low.map(r => r.step), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  assert.ok(layout.low.every(r => r.tone === 'danger'));
  assert.ok(layout.low.every(r => stepRowLine(r).includes('◀ 缓存低')));
  assert.deepEqual(layout.normal.map(r => r.step), [296, 297, 298, 299]);
  assert.ok(layout.normal.every(r => r.tone !== 'danger'));
  // 不静默丢弃：总数 30 = 已展开 12 + 未展开 18；正常总数 270 = 已展开 4 + 省略 266。
  assert.equal(layout.lowTotal, 30);
  assert.equal(layout.lowShown + layout.lowOmitted, layout.lowTotal);
  assert.equal(layout.normalTotal, 270);
  assert.equal(layout.normalShown + layout.normalOmitted, layout.normalTotal);
  assert.equal(layout.truncated, true);
  // 独立核对：确实恰好 30 个低命中，状态栏短标只列 6 个编号 + 共30步。
  const summary = summarizeSteps(steps.map(r => ({ step: r.step, usage: { inputTokens: r.uncached, cacheReadTokens: r.read, outputTokens: r.output } })));
  assert.equal(summary.lowCount, 30);
  assert.deepEqual(summary.low, lowSteps);
  assert.equal(summary.count, 300);
  const tag = formatLowSteps(summary.low, LOW_TAG_MAX);
  assert.equal(tag, '第10/20/30/40/50/60…共30步');
  assert.ok(tag.length <= 32);
  // 收起态浮窗文本：12 红行 + 红字遗漏提示 + 4 行正常 + 淡字省略计数。
  const collapsed = badgeLines(summary, undefined, false);
  const colText = collapsed.map(l => l.text).join('\n');
  assert.ok(colText.includes('缓存特别低 30 步'));
  assert.ok(colText.includes('…共30步'));
  assert.ok(colText.includes('缓存低的步骤（逐行展开前 12 个，共 30 个）'));
  assert.ok(colText.includes('还有 18 个低命中步骤未逐行展开（共 30 个低命中）'));
  assert.equal(collapsed.filter(l => l.tone === 'danger' && l.text.includes('◀ 缓存低')).length, 12);
  assert.ok(collapsed.some(l => l.tone === 'head' && l.text === '其余正常步骤（最近 4 个）'));
  assert.equal(collapsed.filter(l => l.tone === 'normal').length, 4);
  assert.ok(collapsed.some(l => l.tone === 'dim' && l.text === '更早的 266 步正常命中只统计不逐行列（已显示最近 4 步）'));
  assert.equal(colText.includes('最近 0 步'), false);
  // 展开态：点开「展开全部 300 步明细」后 300 个步骤行全部列出，30 个低命中逐行红字明细一个不漏。
  const expanded = badgeLines(summary, undefined, true);
  const redRows = expanded.filter(l => l.tone === 'danger' && l.text.includes('◀ 缓存低'));
  assert.equal(redRows.length, 30);
  assert.deepEqual(redRows.map(l => Number(/^第(\d+)步/.exec(l.text)[1])), lowSteps);
  assert.ok(redRows.every(l => { const m = /^第(\d+)步/.exec(l.text); const row = summary.steps.find(r => r.step === Number(m[1])); return l.text === stepRowLine(row) && l.text.includes('命中 40%'); }));
  const stepRows = expanded.filter(l => /^第\d+步 发 /.test(l.text));
  assert.equal(stepRows.length, 300);
  assert.equal(expanded.filter(l => l.text.includes('未逐行展开')).length, 0);
  // 30 个低命中全部逐行明细可达；相比收起态多出的 18 个正是 130..300。
  const shownCollapsed = new Set(collapsed.filter(l => l.text.includes('◀ 缓存低')).map(l => Number(/^第(\d+)步/.exec(l.text)[1])));
  const shownExpanded = new Set(redRows.map(l => Number(/^第(\d+)步/.exec(l.text)[1])));
  assert.equal(shownCollapsed.size, 12);
  assert.equal(shownExpanded.size, 30);
  assert.deepEqual([...shownExpanded].filter(n => !shownCollapsed.has(n)), [130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240, 250, 260, 270, 280, 290, 300]);
  assert.ok(expanded.some(l => l.text.startsWith('发送 45,000,000 = 未缓存')));
  assert.equal(summary.lowCount, 30);
});

test('stress: every step low-hit still yields a bounded popup with an explicit red remainder', () => {
  const steps = makeSteps(300, Array.from({ length: 300 }, (_, i) => i + 1));
  const layout = popupLayout(steps);
  // 正常步骤一个都没有 → 不预留正常名额，低命中占满 16 行。
  assert.equal(layout.low.length, 16);
  assert.equal(layout.normal.length, 0);
  assert.equal(layout.lowTotal, 300);
  assert.equal(layout.lowOmitted, 284);
  assert.equal(layout.normalOmitted, 0);
  assert.equal(layout.truncated, true);
  // 自定义预算也遵守：maxRows=10 且没有正常步 → 低命中最多占 10 行。
  const custom = popupLayout(steps, { maxRows: 10 });
  assert.equal(custom.low.length, 10);
  assert.equal(custom.normal.length, 0);
  assert.equal(custom.lowOmitted, 290);
  // 低命中少于 12 时，正常步骤补最近的剩余名额（maxRows=8：4 低 + 最近 4 正常）。
  const mixed = popupLayout(makeSteps(40, [1, 3, 13, 24]), { maxRows: 8 });
  assert.deepEqual(mixed.low.map(r => r.step), [1, 3, 13, 24]);
  assert.deepEqual(mixed.normal.map(r => r.step), [37, 38, 39, 40]);
  assert.equal(mixed.normalOmitted, 32);
  // 0 步或乱入的噪声不会崩。
  assert.equal(popupLayout([null, undefined, {}]).truncated, false);
});

test('popup layout keeps a normal reserve: no low-hit → latest 16 normal; <=4 normal → all normal shown', () => {
  // 低命中 0 个、300 步全区正常 → 显示最近 16 个正常步骤。
  const clean = popupLayout(makeSteps(300, []));
  assert.equal(clean.low.length, 0);
  assert.deepEqual(clean.normal.map(r => r.step), Array.from({ length: 16 }, (_, i) => 285 + i));
  assert.equal(clean.normalShown, 16);
  assert.equal(clean.normalOmitted, 284);
  // 正常命中总数只有 4 个（≤4）→ 全部列出；低命中 20 个占 12 行，遗漏 8 个。
  const fewNormal = popupLayout(makeSteps(20, Array.from({ length: 16 }, (_, i) => i + 1)));
  assert.equal(fewNormal.low.length, 12);
  assert.deepEqual(fewNormal.normal.map(r => r.step), [17, 18, 19, 20]);
  assert.equal(fewNormal.normalOmitted, 0);
  assert.equal(fewNormal.lowOmitted, 4);
  assert.equal(fewNormal.low.length + fewNormal.normal.length, 16);
  // 正常命中总数只有 2 个 → 全列，低命中可占剩余 14 行。
  const twoNormal = popupLayout(makeSteps(30, Array.from({ length: 28 }, (_, i) => i + 1)));
  assert.equal(twoNormal.low.length, 14);
  assert.deepEqual(twoNormal.normal.map(r => r.step), [29, 30]);
  assert.equal(twoNormal.normalShown, 2);
  // 正常恰好 4 个 → 全列；正常 5 个 → 保留最近 4 个，省略最早的 1 个。
  const fourNormal = popupLayout(makeSteps(24, Array.from({ length: 20 }, (_, i) => i + 1)));
  assert.deepEqual(fourNormal.normal.map(r => r.step), [21, 22, 23, 24]);
  assert.equal(fourNormal.normalOmitted, 0);
  const fiveNormal = popupLayout(makeSteps(25, Array.from({ length: 20 }, (_, i) => i + 1)));
  assert.deepEqual(fiveNormal.normal.map(r => r.step), [22, 23, 24, 25]);
  assert.equal(fiveNormal.normalOmitted, 1);
  // reserve 参数可调：reserveNormal=0 回到旧行为（低命中可占满 16 行）。
  const noReserve = popupLayout(makeSteps(300, Array.from({ length: 30 }, (_, i) => (i + 1) * 10)), { reserveNormal: 0 });
  assert.equal(noReserve.low.length, 16);
  assert.equal(noReserve.normal.length, 0);
});

test('popup height is capped at 60% of the viewport and at 560px, across viewport sizes', () => {
  const { popupMaxHeight, POPUP_MAX_HEIGHT } = core;
  assert.equal(POPUP_MAX_HEIGHT, 560);
  assert.equal(popupMaxHeight(1440), 560);
  assert.equal(popupMaxHeight(1080), 560);
  assert.equal(popupMaxHeight(900), 540);
  assert.equal(popupMaxHeight(768), 460);
  assert.equal(popupMaxHeight(600), 360);
  assert.equal(popupMaxHeight(400), 240);
  assert.equal(popupMaxHeight(300), 180);
  for (const vh of [300, 400, 480, 600, 720, 768, 900, 1080, 1200, 1440, 2160]) {
    const h = popupMaxHeight(vh);
    assert.ok(h <= Math.floor(vh * 0.6), 'never exceeds 60% of viewport at ' + vh);
    assert.ok(h <= 560, 'never exceeds 560px at ' + vh);
    assert.ok(h >= 40, 'always usable at ' + vh);
  }
  assert.equal(popupMaxHeight(), 480);
  assert.equal(popupMaxHeight(undefined), 480);
  assert.equal(popupMaxHeight(NaN), 480);
  const summary = summarizeSteps(makeSteps(300, [10, 20, 30]).map(r => ({ step: r.step, usage: { inputTokens: r.uncached, cacheReadTokens: r.read, outputTokens: r.output } })));
  assert.equal(summary.count, 300);
  assert.equal(summary.lowCount, 3);
  const collapsed = badgeLines(summary, undefined, false);
  const collapsedSteps = collapsed.filter(l => /^第\d+步 发 /.test(l.text)).length;
  assert.ok(collapsedSteps <= POPUP_MAX_ROWS);
  assert.ok(collapsed.length <= POPUP_MAX_ROWS + 16, 'collapsed line count stays bounded: ' + collapsed.length);
  const expanded = badgeLines(summary, undefined, true);
  assert.ok(expanded.filter(l => /^第\d+步 发 /.test(l.text)).length === 300);
  assert.ok(expanded.length * 18 > popupMaxHeight(1440), 'expanded list must rely on internal scrolling');
});

test('badgeLines normal-hit budget: 30 low hits → 12 red rows + latest 4 normal rows, remainder counted', () => {
  // 300 步含 30 个低命中（第 10,20,…,300 步），其余 270 步正常命中。
  const lowSteps = Array.from({ length: 30 }, (_, i) => (i + 1) * 10);
  const rows = makeSteps(300, lowSteps);
  const summary = summarizeSteps(rows.map(r => ({ step: r.step, usage: { inputTokens: r.uncached, cacheReadTokens: r.read, outputTokens: r.output } })));
  const lines = badgeLines(summary, undefined, false);
  const red = lines.filter(l => l.tone === 'danger' && l.text.includes('◀ 缓存低'));
  const normalRows = lines.filter(l => /^第\d+步 发 /.test(l.text) && !l.text.includes('◀ 缓存低'));
  // 12 行红字明细：前 12 个低命中，每个都是红字明细。
  assert.equal(red.length, 12);
  assert.deepEqual(red.map(l => Number(/^第(\d+)步/.exec(l.text)[1])), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  assert.ok(red.every(l => l.text.startsWith('第') && l.text.includes('命中 40%') && l.text.includes('未缓存 90K') && l.text.includes('缓存读 60K')));
  // 正常明细保留最近 4 步（第 296..299 步，都是正常命中），不再一行都不显示。
  assert.equal(normalRows.length, 4);
  assert.deepEqual(normalRows.map(l => Number(/^第(\d+)步/.exec(l.text)[1])), [296, 297, 298, 299]);
  assert.ok(normalRows.every(l => l.tone === 'normal' && l.text.includes('命中 98%') && l.text.includes('未缓存 3.0K') && l.text.includes('缓存读 147K')));
  // 分组标题与省略计数是淡字，不出现「最近 0 步」。
  assert.ok(lines.some(l => l.tone === 'head' && l.text === '缓存低的步骤（逐行展开前 12 个，共 30 个）'));
  assert.ok(lines.some(l => l.tone === 'head' && l.text === '其余正常步骤（最近 4 个）'));
  const omittedLine = lines.filter(l => l.text === '更早的 266 步正常命中只统计不逐行列（已显示最近 4 步）');
  assert.equal(omittedLine.length, 1);
  assert.equal(omittedLine[0].tone, 'dim');
  assert.equal(lines.filter(l => /最近 0 步|最近 0 个/.test(l.text)).length, 0);
  // 红字遗漏写明 18 个未展开、共 30 个；顶部汇总行仍点名编号并以「…共30步」收尾。
  assert.equal(lines.filter(l => l.tone === 'danger' && l.text.includes('…还有 18 个低命中步骤未逐行展开（共 30 个低命中）')).length, 1);
  assert.ok(lines.some(l => l.tone === 'danger' && l.text.startsWith('缓存特别低 30 步') && l.text.endsWith('…共30步')));
  // 总行数有界。
  assert.ok(lines.length <= 40, 'collapsed lines bounded: ' + lines.length);
});

test('badgeLines normal-hit budget: 10 low hits with plenty of normal steps → 10 red rows + latest 6 normal rows', () => {
  const lowSteps = [2, 6, 10, 14, 18, 22, 26, 30, 34, 38];
  const rows = makeSteps(40, lowSteps);
  const summary = summarizeSteps(rows.map(r => ({ step: r.step, usage: { inputTokens: r.uncached, cacheReadTokens: r.read, outputTokens: r.output } })));
  assert.equal(summary.lowCount, 10);
  const lines = badgeLines(summary, undefined, false);
  const red = lines.filter(l => l.tone === 'danger' && l.text.includes('◀ 缓存低'));
  const normalRows = lines.filter(l => /^第\d+步 发 /.test(l.text) && !l.text.includes('◀ 缓存低'));
  // 10 个低命中全列（红字明细，未超过 12 行上限），剩余 6 行预算给最近 6 个正常步骤。
  assert.equal(red.length, 10);
  assert.deepEqual(red.map(l => Number(/^第(\d+)步/.exec(l.text)[1])), lowSteps);
  assert.equal(normalRows.length, 6);
  assert.deepEqual(normalRows.map(l => Number(/^第(\d+)步/.exec(l.text)[1])), [33, 35, 36, 37, 39, 40]);
  assert.ok(normalRows.every(l => l.tone === 'normal' && l.text.includes('命中 98%') && !l.text.includes('◀ 缓存低')));
  assert.equal(lines.filter(l => l.tone === 'danger' && l.text.includes('未逐行展开')).length, 0);
  assert.equal(lines.filter(l => /最近 0 步|正常命中 .* 已省略/.test(l.text)).length, 0);
  assert.ok(lines.some(l => l.text === '其余正常步骤（最近 6 个）' && l.tone === 'head'));
  assert.ok(lines.some(l => l.tone === 'dim' && l.text === '更早的 24 步正常命中只统计不逐行列（已显示最近 6 步）'));
});

// ---- 浮窗定位：跟随鼠标指针（2026-12-25 用户反馈「显示的位置也不是鼠标的位置」） ----
const { popupPlacement } = core;

test('popupPlacement follows the pointer: right-above by default, clamps to the viewport at every edge', () => {
  const W = 1600, H = 1000;
  // 1) 典型状态栏悬停：指针在底部中间 (900, 952) → 浮窗在指针右上方：left = 900+12，bottom = 1000-952+12。
  const p = popupPlacement(900, 952, W, H, { width: 480 });
  assert.equal(p.side, 'above');
  assert.equal(p.left, 912);
  assert.equal(p.bottom, 60);
  assert.ok(p.maxHeight <= 560 && p.maxHeight <= Math.floor(H * 0.6));
  assert.ok(p.maxHeight <= 952 - 12 - 8, 'top edge stays inside viewport');
  // 2) 指针靠右 (1380, 952)：右边放不下 → 翻到指针左侧：left = 1380-12-480 = 888。
  const pr = popupPlacement(1380, 952, W, H, { width: 480 });
  assert.equal(pr.side, 'above');
  assert.equal(pr.left, 888);
  assert.ok(pr.left + 480 <= W - 8);
  // 3) 指针靠左边缘 (60, 400)：浮窗 left = 72（x+12），不越左边界。
  const pl = popupPlacement(60, 400, W, H, { width: 480 });
  assert.equal(pl.left, 72);
  assert.ok(pl.left >= 8);
  // 4) 指针在屏幕最右 (1598, 952)：左侧翻页后仍贴右边界（left <= W - 480 - 8）。
  const pe = popupPlacement(1598, 952, W, H, { width: 480 });
  assert.ok(pe.left >= 8 && pe.left <= W - 488);
  // 5) 指针在屏幕中部偏上 (800, 300)，视口 1000：上方可用 280，下方可用 688 → 放到下方，top = 300+12+2，底边不出屏。
  const pm = popupPlacement(800, 300, W, H, { width: 480 });
  assert.equal(pm.side, 'below');
  assert.equal(pm.top, 314);
  assert.equal(pm.bottom, undefined);
  assert.ok(pm.maxHeight <= 560 && pm.maxHeight <= H - 8 - 314);
  assert.ok(pm.top + pm.maxHeight <= H - 8);
  assert.equal(pm.left, 812);
  // 6) 指针贴近顶部 (800, 30)：下方放置，top = 44，maxHeight 受下方空间约束。
  const pt = popupPlacement(800, 30, W, H, { width: 480 });
  assert.equal(pt.side, 'below');
  assert.equal(pt.top, 44);
  assert.ok(pt.top + pt.maxHeight <= H - 8);
  // 7) 任意指针位置/视口：浮窗不越界（left ∈ [8, vw-w-8]，上方 bottom 使顶边 ≥ 8，下方 top+maxHeight ≤ vh-8）。
  for (const vw of [800, 1280, 1600, 2560]) for (const vh of [600, 800, 1000, 1400]) {
    for (const x of [0, 1, 8, 20, 200, 640, 1200, 1380, 1590, 2560, 3000]) for (const y of [0, 10, 30, 120, 300, 600, 900, 1000, 1390, 2000]) {
      const q = popupPlacement(x, y, vw, vh, { width: 480 });
      assert.ok(q.left >= 8, 'left>=8 at ' + [vw, vh, x, y].join(','));
      assert.ok(q.left <= Math.max(8, vw - 480 - 8), 'left<=vw-w-8 at ' + [vw, vh, x, y].join(','));
      assert.ok(q.maxHeight <= 560 && q.maxHeight <= Math.floor(vh * 0.6));
      assert.ok(q.maxHeight >= 40);
      if (q.side === 'above') {
        assert.ok(q.bottom >= 0);
        const top = vh - q.bottom - q.maxHeight;
        assert.ok(top >= 8, 'top>=8 at ' + [vw, vh, x, y].join(',') + ' top=' + top);
      } else {
        assert.ok(q.top >= 8);
        assert.ok(q.top + q.maxHeight <= vh - 8, 'bottom<=vh-8 at ' + [vw, vh, x, y].join(','));
      }
    }
  }
  // 8) 缺省/非法输入不崩。
  const d = popupPlacement(NaN, undefined, undefined, undefined, {});
  assert.ok(Number.isFinite(d.left) && Number.isFinite(d.maxHeight));
  assert.ok(d.side === 'above' || d.side === 'below');
});

test('popupPlacement: pointer near right moves the popup with it (tracking)', () => {
  const W = 1600, H = 1000;
  // 指针沿状态栏向右移动 100px：浮窗 left 同步右移（仍右上方时），不吸在徽标锚点。
  const a = popupPlacement(700, 952, W, H, { width: 480 });
  const b = popupPlacement(800, 952, W, H, { width: 480 });
  assert.equal(a.left, 712);
  assert.equal(b.left, 812);
  assert.equal(b.left - a.left, 100);
  // 指针越靠右，右下角空间不够时翻到左侧，浮窗不会跑出屏幕。
  const c = popupPlacement(1500, 952, W, H, { width: 480 });
  assert.equal(c.side, 'above');
  assert.equal(c.left, 1500 - 12 - 480);
  // 指针在屏幕最右边 x=1600：left 被夹进视口。
  const d = popupPlacement(1600, 952, W, H, { width: 480 });
  assert.ok(d.left <= W - 480 - 8);
});

test('popupPlacement quantizes fractional pointer/viewport to whole CSS px (real Chromium: 531.5 would paint at 531)', () => {
  // 2026-12-25 真实 Chromium 回放：clientX 为小数（徽标左端 519.5、右端 808.2），left = x+12 得到 531.5/820.2，
  // Chromium 按 1/64px 布局单位取整后画到 531/820，间距变成 11.5/11.8。这里断言输出一律为整数，间距稳定 12。
  for (const x of [519.5, 557.5, 806.2, 808.2, 768.6, 0.4, 1516.5]) {
    const p = popupPlacement(x, 579.4, 1517, 595.2, { width: 480 });
    assert.ok(Number.isInteger(p.left), 'left integer at x=' + x + ' got ' + p.left);
    assert.ok(Number.isInteger(p.bottom), 'bottom integer at x=' + x + ' got ' + p.bottom);
    assert.ok(Number.isInteger(p.maxHeight), 'maxHeight integer at x=' + x + ' got ' + p.maxHeight);
    const px = Math.round(x);
    if (px + 12 + 480 <= 1517 - 8) assert.equal(p.left, px + 12, 'right-above gap stays exactly 12 at x=' + x);
    assert.equal(p.bottom, Math.round(595.2) - Math.round(579.4) + 12);
  }
  const below = popupPlacement(700.4, 30.5, 1517.2, 595.4, { width: 480 });
  assert.equal(below.side, 'below');
  assert.ok(Number.isInteger(below.left) && Number.isInteger(below.top) && Number.isInteger(below.maxHeight));
  assert.equal(below.top, Math.round(30.5) + 14);
});

test('multiple low-hit steps are reported in step order and output never inflates send', () => {
  // 顺序打乱输入，汇总按 step 升序；低命中名单也按步号升序。
  const steps = [
    { step: 6, usage: { inputTokens: 900, cacheReadTokens: 100, outputTokens: 300 } },      // 10% 红
    { step: 2, usage: { inputTokens: 300000, cacheReadTokens: 0, outputTokens: 5 } },      // 0% 红
    { step: 4, usage: { inputTokens: 200, cacheReadTokens: 19800, outputTokens: 99999 } }, // 99% 正常，输出很大也不算发送
    { step: 1, usage: { inputTokens: 40, cacheReadTokens: 60, outputTokens: 0 } },         // 60% 灰
  ];
  const s = summarizeSteps(steps);
  assert.deepEqual(s.steps.map(r => r.step), [1, 2, 4, 6]);
  assert.deepEqual(s.low, [2, 6]);
  assert.equal(s.lowCount, 2);
  assert.deepEqual(s.steps.map(r => r.tone), ['warn', 'danger', 'ok', 'danger']);
  // 第 4 步输出 99,999 不进发送量：发送只有 200 + 19,800 = 20,000。
  assert.equal(s.steps[2].send, 20000);
  assert.equal(s.steps[2].output, 99999);
  // 整轮发送 = 100 + 300000 + 20000 + 1000 = 321,100；输出合计另计 = 0 + 5 + 99999 + 300。
  assert.equal(s.send, 321100);
  assert.equal(s.send, s.uncached + s.read + s.write);
  assert.equal(s.output, 100304);
  assert.ok(Math.abs(s.rate - s.read / s.send) < 1e-12);
  // 状态栏短标只写编号。
  assert.equal(formatLowSteps(s.low, LOW_TAG_MAX), '第2/6步');
});
