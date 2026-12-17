# 缓存命中与速度

**只看本轮，不算累计、不算金额。**

- 每条助手回复的动作栏里只有一行四个值：`命中 · 首字 · 整轮 · tok/s`；命中率为整轮合计（该轮所有 assistant step 的计费桶求和），未命中、缓存读、缓存写、总计、输出等明细鼠标悬停查看。整轮耗时从本轮 `turnTimings.startTime` 到 `endTime`，不是单个 step 的解码时长。
- 输入框上方的「本轮」也只显示同样的四个值，流式输出中用 `tokenUsage` 投影差值实时预览，回复落定后立刻换成该条消息的真实用量；完整明细在悬停提示里。

命中率口径与官方一致：`cacheRead / (uncachedInput + cacheRead + cacheWrite)`，输出 token 不进分母。真实 TPS = `outputTokens / ((completedTime - firstTokenTime) / 1000)`，直接取这一条回复的 durable timing，不是官方那个平滑显示值。

## 颜色

默认只在「真的低」时上色，正常抖动一律灰着走，不打扰。

| 颜色 | 含义 |
|---|---|
| 灰 | 命中率 ≥ 85%（正常），或这一轮还没有可用的 token 统计 |
| 深红加粗 | 命中率 < 60%，输入框横幅会提示缓存过低 |
| 红叉 ✕ | 请求失败 / 已中断 / 正在重试，显示原因而不是命中率 |

阈值可用 `classify(rate, { warn, danger })` 覆盖：默认 `warn = 0.85`、`danger = 0.6`。
2026-12-07 之前是 0.95 / 0.90——实测最近 60 条请求里会把 11 条打成黄色，而其中真正低的只有 1 条；
改成 0.85 / 0.60 后只剩 3 条（其中 1 条红）。

## 边界

- 没有缓存读字段的轮次显示 0% 而不是隐藏，方便看出冷启动/失效。
- 上一轮没有统计时，会回退到 turn-tail 的精确聚合；两者都没有才显示占位符。
- 首字延迟按 step 计算真实值：从 Session 原始事件流读取 `step/start` 到首个 text/reasoning/tool-call delta 的间隔，不再使用会话平均值；只有原始事件流与节点计时都没有首 token 时才显示 `—`。
- 插件不额外发请求、不注册工具、不改提示词，因此不会影响前缀缓存本身。
- 「极端低时发送前确认一次」尚未实现：当前只在横幅上给文字提示，不拦截发送。

## 模型指纹守卫（1214 验真）

- 状态行上的「1214 验真」按钮：`POST /verify-guard/api {action:'run'|'status', sessionId, provider?, model?}`（仅回环地址，`auth: anonymous`），后台起 `ds1214-verify/verify.mjs --rounds 1 --count 3`，不碰输入框、不提交消息、不打断当前回合。
- 结论按 `provider + model` 分别记（`verdicts` Map）：结论为「不是 1214」时，`llm/stream` 钩子对该 provider+model 直接短路（请求前 + 流中下一个 chunk 边界）；换模型后需重新点验真。
- `/verify1214` 斜杠命令与按钮共用同一套状态；命令必须声明 `input: { attachments: true }`，否则 composer 带附件提交会被宿主直接拒（`/verify1214 不接受附件，请先移除附件`），本命令不消费附件、只声明接受以放行。`--selftest-fail` 是测试通道（强制标失败，验证拦截）。
- 验真没跑成（子进程失败/超时/没有新报告）时状态行显示「✗ 验真失败」并在悬停里给原因与重试提示；日志 `verify-guard.log` 记 `CHECK-START / CHECK-DONE / CHECK-ERROR / BLOCK-A / BLOCK-B / CMD-REG / HOST-APPLIED`。
