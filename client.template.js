window.__ModuleLoader__.load({
  id: 'dsh-cache-alarm',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    // 2026-12-25 回滚：不再从这里 require('react-dom')。加了这行之后，真实宿主重启后本插件的
    // 客户端整体没有挂上（徽标/本轮估费/余额/1214 验真全部消失）。自绘浮窗改为纯 DOM 节点直接
    // 挂到 document.body（见下方 SendPopup），不依赖宿主是否提供 ReactDOM。

/*__CORE__*/

    // 跟随宿主主题变量（字号/颜色不写死），回退值保持原配色。
    const TONES = {
      ok: 'var(--dsw-alias-state-success-primary, #29ad73)',
      warn: 'var(--dsw-alias-label-secondary, #9299a5)',
      danger: 'var(--dsw-alias-state-error-primary, #e44f59)',
      unknown: 'var(--dsw-alias-label-secondary, #9299a5)',
    };
    const CHIP_STYLE = {
      display: 'inline-flex', alignItems: 'center', flex: '0 0 auto',
      height: 20, padding: '0 8px', borderRadius: 999, border: 0,
      boxShadow: 'inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(128,128,128,0.35))',
      background: 'var(--dsw-alias-bg-layer-2, transparent)',
      fontSize: 12, lineHeight: '20px', fontFamily: 'inherit',
      whiteSpace: 'nowrap', userSelect: 'none',
    };

    // 2026-12-25 恢复原始设计口径（STEP_CACHE_LOW）：
    // 用户当初做这个插件的原因——上下文一大块一大块地发出去很费钱。一个大回合里模型会被调用很多次
    // （每调一次工具，下一步就把整段提示词再发一遍），要看的不是「窗口占了多少」，而是「每一步实际发了
    // 多少（未缓存输入 / 缓存读 / 缓存写），哪一步缓存命中特别低」——低命中那一步等于把大段上下文按
    // 未缓存输入的高价重发，所以要按红字标出来。判定只看命中率（见 core.mjs stepBreakdown/classify：
    // 红 < 60%，灰 60%–85% 偏低，正常 >= 85%），与提示词的绝对大小无关。
    // 已删除旧的 CTX_SOFT / CTX_HARD / CTX_LIMIT 与「上下文 X（占窗口 pct%）」写法：那个徽标拿整轮
    // 累计的提示词总量冒充窗口占用，还除以写死的 1,000,000，既误导又把红字变成了「量大便红」。
    let sessionContext = null;
    const ttftStores = new Map();
    const stepStores = new Map();

    // ---- 每步用量：来自 Session 事件流里每条 assistant/message 的 data.usage ----
    // 一次请求（一个 step）只产生一条 durable assistant/message，它的 usage 就是这一步真实发送的
    // 提示词分桶（inputTokens 已是未缓存的输入，cacheReadTokens 是命中的缓存读）。turn-tail 上的
    // tokenUsage 是整轮相加，只能当汇总，不能分出是哪一步低的；单步用量只能从这里按步取。
    function foldStepEntry(store, entry) {
      if (!entry || !entry.event) return false;
      const event = entry.event;
      if (event.type !== 'assistant/message') return false;
      const data = event.data || {};
      if (data.turn === undefined || data.step === undefined) return false;
      const usage = normalizeTurnUsage(data.usage);
      if (!usage) return false;
      const key = String(data.turn) + ':' + String(data.step);
      const prev = store.steps.get(key);
      if (prev && prev.seq !== undefined && event.seq !== undefined && event.seq === prev.seq) return false;
      store.steps.set(key, { turn: data.turn, step: data.step, usage, seq: event.seq });
      return true;
    }

    function refreshStepStore(store) {
      if (!store || !store.source) return false;
      const win = store.source.getSnapshot();
      if (!win || !Array.isArray(win.entries) || win.revision === store.revision) return false;
      let changed = false;
      const apply = entry => { if (foldStepEntry(store, entry)) changed = true; };
      const rebuild = store.revision < 0 || win.revision !== store.revision + 1
        || win.change?.kind === 'replace' || win.change?.kind === 'prepend';
      if (rebuild) {
        store.steps.clear();
        for (const entry of win.entries) apply(entry);
      } else if (win.change?.kind === 'append') {
        for (const entry of win.change.entries) apply(entry);
      } else if (win.change?.kind === 'settle-assistant' && win.change.entry) {
        apply(win.change.entry);
      } else {
        // 未知的增量形状：宁可整窗重扫，也不能让某一步的用量缺掉或停在上一个值。
        store.steps.clear();
        for (const entry of win.entries) apply(entry);
      }
      store.revision = win.revision;
      return changed;
    }

    function getStepStore(sessionId) {
      if (!sessionContext || !sessionContext.sessions || typeof sessionContext.sessions.binding !== 'function'
        || sessionId === undefined || sessionId === null) return undefined;
      const binding = sessionContext.sessions.binding(sessionId);
      if (!binding || !binding.eventSource) return undefined;
      let store = stepStores.get(sessionId);
      if (!store || store.source !== binding.eventSource) {
        store = { source: binding.eventSource, revision: -1, steps: new Map() };
        stepStores.set(sessionId, store);
      }
      return store;
    }

    function stepsOfTurn(store, turn) {
      if (!store || turn === undefined) return [];
      const rows = [];
      for (const record of store.steps.values()) {
        if (record.turn === turn) rows.push({ step: record.step, usage: record.usage });
      }
      rows.sort((a, b) => a.step - b.step);
      return rows;
    }

    // 事件窗口没覆盖到这一轮（或被滚出窗口）时的兜底：从聊天节点里同轮 assistant 节点的 usage 取。
    function stepsFromNodes(nodes, turn) {
      if (!Array.isArray(nodes) || turn === undefined) return [];
      const rows = [];
      for (const node of nodes) {
        if (!node || node.kind !== 'assistant' || node.turn !== turn) continue;
        const usage = normalizeTurnUsage(node.usage);
        if (usage) rows.push({ step: node.step, usage });
      }
      rows.sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
      return rows;
    }

    // 同步读一次 + 订阅事件源：和 useTtftMs 同一套路，界面第一次渲染就是真实已上报的每步用量，
    // 回合进行中每落定一步就推一次，不设占位、不等定时器。
    function useTurnSteps(sessionId, turn) {
      const store = getStepStore(sessionId);
      const [, setTick] = React.useState(0);
      if (store) refreshStepStore(store);
      const rows = store ? stepsOfTurn(store, turn) : undefined;
      React.useEffect(() => {
        const current = getStepStore(sessionId);
        if (!current) return undefined;
        refreshStepStore(current);
        let alive = true;
        const unsubscribe = current.source.subscribe(() => {
          if (!alive) return;
          if (refreshStepStore(current)) setTick(tick => tick + 1);
        });
        return () => { alive = false; unsubscribe(); };
      }, [sessionId, store ? store.source : undefined]);
      return rows;
    }

    // The rendered assistant node may have lost its first-token boundary, but
    // the Session's durable event window still carries each attempt's compact
    // stream. Fold those events into exact per-step first-token timings so the
    // number shown is always that step's own latency, not a session average.
    function foldTtftEntry(store, entry) {
      if (!entry || !entry.event) return false;
      const event = entry.event;
      if (entry.type === 'transient') {
        if (event.type !== 'assistant/live-chunk') return false;
        const live = event.data || {};
        const liveKey = String(live.turn) + ':' + String(live.step);
        let liveRecord = store.steps.get(liveKey);
        if (!liveRecord) {
          liveRecord = { turn: live.turn, step: live.step, startTime: null, firstTokenTime: null };
          store.steps.set(liveKey, liveRecord);
        }
        if (liveRecord.firstTokenTime === null && isTokenDelta(live.chunk)) {
          liveRecord.firstTokenTime = event.time;
          return true;
        }
        return false;
      }
      if (entry.type !== 'event') return false;
      const data = event.data || {};
      if (event.type === 'step/start') {
        const key = String(data.turn) + ':' + String(data.step);
        const existing = store.steps.get(key);
        const hadFirstToken = existing ? existing.firstTokenTime !== null : false;
        store.steps.set(key, {
          turn: data.turn, step: data.step, startTime: event.time,
          firstTokenTime: existing ? existing.firstTokenTime : null,
        });
        return hadFirstToken;
      }
      if (event.type !== 'assistant/attempt' && event.type !== 'assistant/message') return false;
      const key = String(data.turn) + ':' + String(data.step);
      let record = store.steps.get(key);
      if (!record) {
        record = { turn: data.turn, step: data.step, startTime: null, firstTokenTime: null };
        store.steps.set(key, record);
      }
      if (record.firstTokenTime === null) {
        const first = assistantStreamFirstTokenTime(data.stream);
        if (first !== undefined) {
          record.firstTokenTime = first;
          return true;
        }
      }
      return false;
    }

    function refreshTtftStore(store) {
      if (!store || !store.source) return false;
      const window = store.source.getSnapshot();
      if (!window || window.revision === store.revision) return false;
      let changed = false;
      const apply = entry => { if (foldTtftEntry(store, entry)) changed = true; };
      const rebuild = store.revision < 0 || window.revision !== store.revision + 1
        || window.change?.kind === 'replace' || window.change?.kind === 'prepend';
      if (rebuild) {
        store.steps.clear();
        for (const entry of window.entries) apply(entry);
      } else if (window.change?.kind === 'append') {
        for (const entry of window.change.entries) apply(entry);
      } else if (window.change?.kind === 'settle-assistant' && window.change.entry) {
        apply(window.change.entry);
      }
      store.revision = window.revision;
      return changed;
    }

    function getTtftStore(sessionId) {
      if (!sessionContext || !sessionContext.sessions || typeof sessionContext.sessions.binding !== 'function'
        || sessionId === undefined || sessionId === null) return undefined;
      const binding = sessionContext.sessions.binding(sessionId);
      if (!binding || !binding.eventSource) return undefined;
      let store = ttftStores.get(sessionId);
      if (!store || store.source !== binding.eventSource) {
        store = { source: binding.eventSource, revision: -1, steps: new Map() };
        ttftStores.set(sessionId, store);
      }
      return store;
    }

    function ttftFromStore(store, turn, step) {
      if (!store || turn === undefined || step === undefined) return undefined;
      const record = store.steps.get(String(turn) + ':' + String(step));
      if (!record || record.startTime === null || record.firstTokenTime === null) return undefined;
      if (record.firstTokenTime < record.startTime) return undefined;
      return record.firstTokenTime - record.startTime;
    }

    function useTtftMs(sessionId, turn, step) {
      const store = getTtftStore(sessionId);
      const [, setTick] = React.useState(0);
      if (store) refreshTtftStore(store);
      const value = store ? ttftFromStore(store, turn, step) : undefined;
      React.useEffect(() => {
        if (value !== undefined) return undefined;
        const current = getTtftStore(sessionId);
        if (!current) return undefined;
        refreshTtftStore(current);
        let alive = true;
        const unsubscribe = current.source.subscribe(() => {
          if (!alive) return;
          if (refreshTtftStore(current)) setTick(tick => tick + 1);
        });
        return () => { alive = false; unsubscribe(); };
      }, [sessionId, store ? store.source : undefined, turn, step, value]);
      return value;
    }

    // The Chat snapshot owns the durable Assistant messages, including the
    // per-message provider usage and the real timing of each decode. The session
    // tokenUsage projection is only a live fallback while a turn is streaming.
    // The selector must return a stable node object (never a fresh wrapper) or
    // React's snapshot subscription would re-render forever.
    function findSource(snapshot, messageId) {
      if (!snapshot) return undefined;
      const nodes = snapshot.legacy?.nodes;
      if (Array.isArray(nodes)) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          const node = nodes[i];
          if (node && node.kind === 'assistant' && node.messageId === messageId) return node;
        }
      }
      const values = snapshot.nodes?.values?.();
      if (values) {
        let tail;
        for (const node of values) {
          if (node?.data?.finalNode?.messageId === messageId) return node.data.finalNode;
          if (node?.kind === 'turn-tail' && node.data?.closing?.finalNode?.messageId === messageId) tail = node;
        }
        if (tail) return tail;
      }
      return undefined;
    }

    function latestSource(snapshot) {
      if (!snapshot) return undefined;
      const nodes = snapshot.legacy?.nodes;
      if (Array.isArray(nodes)) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          const node = nodes[i];
          if (node && node.kind === 'assistant' && node.messageId !== undefined) return node;
        }
      }
      const values = snapshot.nodes?.values?.();
      if (values) {
        let last;
        for (const node of values) {
          if (node?.kind === 'turn-tail' && node.data?.tokenUsage) last = node;
        }
        return last;
      }
      return undefined;
    }

    function turnOf(source) {
      if (!source) return undefined;
      if (source.kind === 'turn-tail') return source.data?.turn ?? source.data?.closing?.finalNode?.turn;
      return source.turn;
    }

    function stepOf(source) {
      if (!source) return undefined;
      if (source.kind === 'turn-tail') return source.data?.closing?.finalNode?.step;
      return source.step;
    }

    // 0.4 独有：本轮费用归因。只有 turn-tail.tokenUsage.routes 恰好 1 个（整轮所有计费尝试同一 provider+model）
    // 才返回该 route；无 routes、多 route、非 turn-tail 一律返回 undefined（不猜、不跨模型套价）。
    function turnTailRoute(source) {
      if (!source || source.kind !== 'turn-tail') return undefined;
      const routes = source.data?.tokenUsage?.routes;
      if (!Array.isArray(routes) || routes.length !== 1) return undefined;
      const r = routes[0];
      if (!r || typeof r.provider !== 'string' || typeof r.model !== 'string' || !r.provider || !r.model) return undefined;
      return r;
    }
    function turnTailModel(source) { const r = turnTailRoute(source); return r ? r.model : undefined; }
    function turnTailProvider(source) { const r = turnTailRoute(source); return r ? r.provider : undefined; }

    // A durable assistant message carries provider usage; a turn-tail carries
    // the exact aggregate and is the fallback when the message sample is absent.
    function readSource(source) {
      if (!source) return {};
      if (source.kind === 'turn-tail') {
        return {
          usage: source.data?.tokenUsage,
          timing: source.data?.closing?.finalNode?.timing,
          model: String(source.data?.tokenUsage?.routes?.[0]?.model ?? ''),
        };
      }
      return {
        usage: source.usage,
        timing: source.timing,
        model: String(source.usage?.routes?.[0]?.model ?? ''),
      };
    }

    function detailTitle(usage, perf, rate, model, turnMs, cost, sessionCost) {
      if (!usage) return '本轮尚无 token 统计';
      const rows = [
        '本轮消耗（整轮合计，含所有 step）',
        model ? '模型 ' + model : null,
        '提示词命中 ' + formatRate(rate),
        '未命中输入 ' + formatTokens(usage.uncachedInputTokens),
        '缓存读 ' + formatTokens(usage.cacheReadTokens),
        '缓存写 ' + formatTokens(usage.cacheWriteTokens),
        '输出 ' + formatTokens(usage.outputTokens),
        '总计 ' + formatTokens(usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens),
        cost !== undefined ? '本轮花费 ' + formatUsd(cost) : null,
        sessionCost !== undefined ? '会话累计花费 ' + formatUsd(sessionCost) : null,
        turnMs !== undefined ? '整轮耗时 ' + formatDuration(turnMs) : null,
        perf ? (perf.exact ? '解码 ' : '整步耗时 ') + (perf.exact ? Math.round(perf.decodeMs) + ' ms' : (perf.decodeMs / 1000).toFixed(2) + ' s') : null,
        perf && perf.ttftMs !== undefined
          ? (perf.ttftApprox === 'session' ? '首字（会话平均）'
            : perf.ttftApprox === 'turn' ? '首字（本轮最早）' : '首字')
            + ' ' + Math.round(perf.ttftMs) + ' ms'
          : null,
        perf ? (perf.exact ? '真实速度 ' : '整步均速 ') + formatTps(perf.tps) : null,
      ];
      return rows.filter(Boolean).join('\n');
    }

    // The second line is always rendered: the user asked not to have to hover
    // for the detail numbers.
    function detailParts(usage, perf, turnMs) {
      if (!usage) return '';
      const parts = [
        '未命中 ' + formatTokens(usage.uncachedInputTokens),
        '缓存读 ' + formatTokens(usage.cacheReadTokens),
        '缓存写 ' + formatTokens(usage.cacheWriteTokens),
      ];
      if (turnMs !== undefined) parts.push('整轮 ' + formatDuration(turnMs));
      if (perf) {
        parts.push((perf.exact ? '解码 ' : '整步 ') + (perf.exact
          ? Math.round(perf.decodeMs) + 'ms'
          : (perf.decodeMs / 1000).toFixed(2) + 's'));
      }
      const ttft = perf && typeof perf.ttftMs === 'number'
        ? (perf.ttftApprox === 'session' ? '均' : perf.ttftApprox === 'turn' ? '约' : '')
          + Math.round(perf.ttftMs) + 'ms'
        : '—';
      parts.push('首字 ' + ttft);
      return parts.join(' · ');
    }

    // One compact block, reused by the composer (latest turn) and by the chat
    // action slot (the turn owning that assistant message). The summary stays
    // on the first line; the per-bucket detail is always on the second.
    // The detail popup is drawn locally instead of using the native `title`
    // attribute: Chromium dismisses a native tooltip the moment its text
    // changes, and this line ticks every 250 ms while a turn streams — with
    // `title` the popup could never update in place, it only flickered. A
    // fixed-position div with pointerEvents:none re-renders on every tick
    // without flicker and without stealing the hover from the anchor.
    // 自绘浮窗：text 仍是纯字符串（其余徽标照旧用）；lines 是 [{ text, tone }] 行数组，
    // 每行可按 tone 上色（红 = TONES.danger），用于把缓存特别低的步骤整行标红。
    // 有界显示（2026-12-25）：lines 由 popupLayout 生成（收起时最多 POPUP_MAX_ROWS=16 个步骤行），
    // maxHeight 由 core.popupMaxHeight 按视口高度算出（60vh 且 <= 560px），overflowY:'auto' 兜底。
    // 可交互（2026-12-25 终验返工）：步骤明细浮窗 pointerEvents:'auto'，鼠标可从徽标移进浮窗，
    // 在浮窗内滚动查看、点击「展开全部」按钮看剩余步骤；maxHeight 受 rect.maxHeight 预算再夹一次，
    // 保证浮窗顶边/底边永远不跑出视口。
    // 定位（2026-12-25 用户反馈）：rect 现在是 core.popupPlacement 按鼠标指针算出的坐标
    // { side:'above'|'below', left, top?, bottom?, maxHeight }，浮窗出现在指针右上方（右侧/上方不够时翻转）。
    function HoverDetail({ text, lines, rect, action, popupRef, onPopEnter, onPopLeave }) {
      const body = lines && lines.length ? lines : null;
      if ((!text && !body) || !rect) return null;
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
      const cap = body ? Math.min(popupMaxHeight(vh), rect.maxHeight || Infinity) : undefined;
      const boxStyle = {
        position: 'fixed',
        left: rect.left + 'px',
        ...(rect.side === 'below' ? { top: rect.top + 'px' } : { bottom: rect.bottom + 'px' }),
        zIndex: 10000,
        pointerEvents: body ? 'auto' : 'none',
        maxWidth: body ? 480 : 360,
        maxHeight: cap,
        overflowY: body ? 'auto' : undefined,
        overscrollBehavior: body ? 'contain' : undefined,
        boxSizing: body ? 'border-box' : undefined,
        padding: '8px 10px',
        borderRadius: 8,
        background: 'rgba(24, 24, 27, 0.97)',
        color: '#f2f2f4',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
        fontSize: 12,
        lineHeight: '18px',
        whiteSpace: body ? 'normal' : 'pre',
        textAlign: 'left',
        fontVariantNumeric: 'tabular-nums',
      };
      if (!body) return h('div', { style: boxStyle }, text);
      const node = h('div', {
        ref: popupRef,
        'data-cache-popup': '1',
        onMouseEnter: onPopEnter,
        onMouseLeave: onPopLeave,
        style: { ...boxStyle, whiteSpace: 'normal' },
      },
        body.map((line, i) => h('div', {
          key: i,
          'data-tone': line.tone || 'normal',
          style: {
            ...(line.tone === 'danger'
              ? { color: '#ff6b6b', fontWeight: 700 }
              : line.tone === 'dim' ? { color: '#a1a1aa' }
                : line.tone === 'head' ? { color: '#ffffff', fontWeight: 700 }
                  : {}),
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            minHeight: line.text === '' ? 8 : undefined,
          },
        }, line.text)),
        action || null);
      return node;
    }

    // ---- 自绘发送明细浮窗（2026-12-25：不依赖 ReactDOM）----
    // 为什么不能用插槽内原位渲染：宿主输入区座位（composerSeat）带 will-change:transform，它是
    // position:fixed 后代的包含块，浮窗留在原地会被整体平移（实测 x 偏 381px）。
    // 为什么不用 require('react-dom').createPortal：真实宿主里加了这行后客户端整体没挂上。
    // 现在的做法：浮窗只是一组文本行 + 一个按钮，直接用原生 DOM 建一个自己的节点挂到 document.body；
    // React 只负责在每次渲染后把最新的行/位置/回调同步进去，不经过任何 ReactDOM API。
    function paintSendPopup(el, lines, rect, action, onPopEnter, onPopLeave) {
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
      const cap = Math.min(popupMaxHeight(vh), rect.maxHeight || Infinity);
      const s = el.style;
      s.position = 'fixed';
      s.left = rect.left + 'px';
      if (rect.side === 'below') { s.top = rect.top + 'px'; s.bottom = ''; }
      else { s.bottom = rect.bottom + 'px'; s.top = ''; }
      s.zIndex = '10000';
      s.pointerEvents = 'auto';
      s.maxWidth = '480px';
      s.maxHeight = cap + 'px';
      s.overflowY = 'auto';
      s.overscrollBehavior = 'contain';
      s.boxSizing = 'border-box';
      s.padding = '8px 10px';
      s.borderRadius = '8px';
      s.background = 'rgba(24, 24, 27, 0.97)';
      s.color = '#f2f2f4';
      s.border = '1px solid rgba(255, 255, 255, 0.14)';
      s.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.45)';
      s.fontSize = '12px';
      s.lineHeight = '18px';
      s.whiteSpace = 'normal';
      s.textAlign = 'left';
      s.fontVariantNumeric = 'tabular-nums';
      el.onmouseenter = onPopEnter;
      el.onmouseleave = onPopLeave;
      // 行集合/展开态没变时保留滚动位置；展开或收起后回到顶部。
      const sig = lines.length + '|' + (action ? action.key : '');
      const keepScroll = el.getAttribute('data-sig') === sig ? el.scrollTop : 0;
      el.setAttribute('data-sig', sig);
      while (el.firstChild) el.removeChild(el.firstChild);
      for (const line of lines) {
        const row = document.createElement('div');
        row.setAttribute('data-tone', line.tone || 'normal');
        if (line.tone === 'danger') { row.style.color = '#ff6b6b'; row.style.fontWeight = '700'; }
        else if (line.tone === 'dim') { row.style.color = '#a1a1aa'; }
        else if (line.tone === 'head') { row.style.color = '#ffffff'; row.style.fontWeight = '700'; }
        row.style.whiteSpace = 'pre-wrap';
        row.style.overflowWrap = 'anywhere';
        if (line.text === '') row.style.minHeight = '8px';
        row.textContent = line.text;
        el.appendChild(row);
      }
      if (action) {
        const bar = document.createElement('div');
        bar.style.cssText = 'position:sticky;bottom:-8px;z-index:1;display:flex;justify-content:flex-end;'
          + 'margin:6px -10px -8px;padding:4px 10px 8px;background:rgb(24, 24, 27);';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-cache-expand', action.key);
        btn.textContent = action.label;
        btn.style.cssText = 'font-size:12px;line-height:20px;padding:2px 10px;border-radius:6px;'
          + 'border:1px solid rgba(255,255,255,0.22);background:rgba(255,255,255,0.08);'
          + 'color:#ffffff;cursor:pointer;font-weight:600;';
        btn.onclick = action.onToggle;
        bar.appendChild(btn);
        el.appendChild(bar);
      }
      el.scrollTop = keepScroll;
    }

    // React 侧只管生命周期：show 为真时建一个自己的节点挂到 document.body（单独节点，不碰宿主空位），
    // 每次渲染后把最新内容同步进去；收起时把节点摘掉。浮窗本身不参与 React 渲染树，
    // 所以 anchored/computed 的视口坐标不再受宿主包含块影响。
    function SendPopup({ lines, rect, action, onPopEnter, onPopLeave }) {
      const elRef = React.useRef(null);
      const show = !!(lines && lines.length && rect && typeof document !== 'undefined' && document.body);
      React.useEffect(() => {
        if (!show) return undefined;
        const el = document.createElement('div');
        el.setAttribute('data-cache-popup', '1');
        elRef.current = el;
        document.body.appendChild(el);
        return () => {
          elRef.current = null;
          if (el.parentNode) el.parentNode.removeChild(el);
        };
      }, [show]);
      React.useEffect(() => {
        const el = elRef.current;
        if (el && show) paintSendPopup(el, lines, rect, action, onPopEnter, onPopLeave);
      });
      return null;
    }

    function TurnLine({ usage, perf, model, compact, error, size, turnMs, cost, sessionCost }) {
      const [spot, setSpot] = React.useState(null);
      const anchor = React.useRef(null);
      const onEnter = () => {
        const el = anchor.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const width = typeof window === 'undefined' ? 1280 : window.innerWidth;
        const height = typeof window === 'undefined' ? 800 : window.innerHeight;
        setSpot({
          left: Math.max(8, Math.min(r.left, width - 372)),
          bottom: Math.max(8, height - r.top + 6),
        });
      };
      const hoverProps = {
        ref: anchor,
        onMouseEnter: onEnter,
        onMouseLeave: () => setSpot(null),
      };
      const titleText = error
        ? errorDetail(error)
        : detailTitle(usage, perf, hitRate(usage), model, turnMs, cost, sessionCost);
      const withTip = node => h(React.Fragment, null, node,
        h(HoverDetail, { text: spot ? titleText : null, rect: spot }));
      if (error) {
        const detail = errorDetail(error);
        return withTip(h('span', {
          ...hoverProps,
          style: {
            display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1,
            maxWidth: '100%', padding: compact ? '0' : '2px 4px',
            fontSize: compact ? 11 : 12, lineHeight: '16px', color: 'inherit', opacity: 0.9,
            whiteSpace: 'normal',
          },
        },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' } },
            h('span', {
              'aria-hidden': true,
              style: {
                color: TONES.danger, fontWeight: 700, flex: '0 0 auto',
                fontSize: compact ? 12 : 13, lineHeight: '16px',
              },
            }, '✕'),
            h('span', {
              style: { color: TONES.danger, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, errorLabel(error))),
          detail && !compact
            ? h('span', {
              style: {
                fontSize: compact ? 10 : 11, lineHeight: '14px', opacity: 0.68,
                paddingLeft: 13, whiteSpace: 'normal',
              },
            }, detail)
            : null));
      }
      const rate = hitRate(usage);
      const tone = classify(rate);
      if (compact) {
        const items = [
          ['命中', formatRate(rate)],
          ['首字', perf && typeof perf.ttftMs === 'number'
            ? (perf.ttftApprox === 'session' ? '均' : perf.ttftApprox === 'turn' ? '约' : '') + formatSeconds(perf.ttftMs)
            : '—'],
          ['耗时', turnMs === undefined ? '—' : turnMs >= 60000 ? formatDuration(turnMs) : (turnMs / 1000).toFixed(1) + 's'],
          ['速度', perf ? formatTps(perf.tps).replace(' tok/s', 't/s') : '—'],
        ];
        if (cost !== undefined) items.push(['花费', formatUsd(cost)]);
        if (sessionCost !== undefined) items.push(['会话', formatUsd(sessionCost)]);
        const summary = items.reduce((acc, item, i) => {
          if (i > 0) acc.push(h('span', { key: 's' + i, 'aria-hidden': true, style: { width: 4, height: 4, borderRadius: 2, flex: '0 0 auto', margin: '0 4px', opacity: 0.6, background: 'currentColor' } }));
          acc.push(h('span', { key: 'p' + i, style: { whiteSpace: 'nowrap' } },
            h('span', { style: { opacity: 0.6, marginRight: 3 } }, item[0]),
            item[1]));
          return acc;
        }, []);
        return withTip(h('span', {
          ...hoverProps,
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, maxWidth: '100%', minWidth: 0,
            fontSize: size ?? 12, lineHeight: '20px',
            color: 'inherit', opacity: 0.9, whiteSpace: 'nowrap',
          },
        },
          h('span', {
            'aria-hidden': true,
            style: { width: 8, height: 8, borderRadius: 4, flex: '0 0 auto', background: TONES[tone] },
          }),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 } }, summary)));
      }
      const parts = [];
      if (usage) parts.push('命中 ' + formatRate(rate));
      const total = usage
        ? usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens : 0;
      parts.push('共 ' + formatTokens(total));
      parts.push('出 ' + formatTokens(usage?.outputTokens));
      if (perf) parts.push((perf.exact ? '' : '约 ') + formatTps(perf.tps));
      const label = parts.join(' · ');
      return withTip(h('span', {
        ...hoverProps,
        style: {
          display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1,
          maxWidth: '100%', padding: compact ? '0' : '2px 4px',
          fontSize: compact ? 11 : 12, lineHeight: '16px', color: 'inherit', opacity: 0.9,
          whiteSpace: 'normal',
        },
      },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' } },
          h('span', {
            'aria-hidden': true,
            style: { width: 8, height: 8, borderRadius: 4, flex: '0 0 auto', background: TONES[tone] },
          }),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
          tone === 'danger' && !compact
            ? h('span', { style: { color: TONES.danger } }, '命中过低，建议换模型') : null),
        usage
          ? h('span', {
            style: {
              fontSize: compact ? 10 : 11, lineHeight: '14px', opacity: 0.68,
              paddingLeft: 13, whiteSpace: 'normal',
            },
          }, detailParts(usage, perf, turnMs))
          : null));
    }

    // Session-cumulative projection: used only while the current turn streams,
    // because the Assistant message usage is not published until it settles.
    const liveSessions = new Map();
    function liveOf(sessionId) {
      const key = String(sessionId);
      let store = liveSessions.get(key);
      if (!store) { store = { turns: [], base: undefined }; liveSessions.set(key, store); }
      return store;
    }

    // 状态栏徽标（用户原设计理念：盯「每步发送规模 + 哪一步缓存特别低」，红字只给低命中）。
    // 数据：steps = 本轮已上报用量的每一步（来自事件流 assistant/message）；没有单步数据时退回
    // 整轮 usage（只当整轮一行合计，不拆步、不判红）。
    // 状态栏一行（紧凑，不挤掉右侧的估费/余额）：
    //   淡灰「本轮发送 11M（99步）· 命中97.1%」——本轮把所有请求的提示词加起来发了多少，不叫上下文，
    //   不算窗口百分比（窗口占用只看官方右侧圆环的单次投影），只是发送合计 + 按发送量加权的命中率。
    //   本轮任一步命中 < 60% → 紧跟一段红字短标「缓存低 第2/13步」。短标长度有界：最多列 LOW_TAG_MAX=6
    //   个编号，超出写「…共N步」（总数在）；每步的未缓存、缓存读、命中率明细只在浮窗里，不内联。
    // 悬停浮窗（长回合有界且可达全部明细，2026-12-25 终验返工）：
    //   收起态：顶部固定的整轮合计与红字点名（低命中编号最多列 LOW_LIST_MAX=24 个，再多写「…共N步」）→
    //   步骤行由 popupLayout 生成：最多 POPUP_MAX_ROWS=16 行；低命中最多占 12 行（给正常命中保留
    //   POPUP_NORMAL_RESERVE=4 个最近名额），低命中 <=12 时正常补满到 16，低命中为 0 时显示最近 16 个正常步；
    //   正常命中总数 <=4 时全列。超出写明数量。浮窗 maxHeight 取 60% 视口且 <= 560px，overflowY:auto。
    //   展开态：点徽标固定后，在浮窗底部点「展开全部 N 步明细」→ 列出本轮全部步骤行（含全部低命中红行、
    //   全部正常行），仍受 maxHeight 约束，在浮窗内部滚动（pointerEvents:auto）即可看全；再点「收起明细」返回。
    //   定位（2026-12-25 用户反馈「显示的位置也不是鼠标的位置」）：改按鼠标指针坐标由 core.popupPlacement
    //   算出——优先指针右上方（left = x+12，底边在指针上方 12px），右侧不够翻左侧，上方不够翻下方，夹在视口内。
    //   鼠标进入徽标时记录指针位置，onMouseMove 用 rAF 节流更新（浮窗跟手但不逐毫秒抖动）；鼠标移进浮窗后
    //   冻结跟随（指针停在原地不动，浮窗不会再跑，能稳定点「展开全部」按钮）；移出 220ms 宽限后收起。
    function CtxBadge({ steps, usage }) {
      const [spot, setSpot] = React.useState(null);
      const [pinned, setPinned] = React.useState(false);
      const [expanded, setExpanded] = React.useState(false);
      const anchor = React.useRef(null);
      const leaveTimer = React.useRef(null);
      const pointer = React.useRef({ x: 0, y: 0 });
      const frame = React.useRef(null);
      const frozen = React.useRef(false);
      const inPopup = React.useRef(false);
      const spotRef = React.useRef(null);
      // 2026-12-25 真机根因：下面原来把 useEffect 写在 `if (!summary && !whole) return null;` 之后，
      // 首帧本轮还没有任何用量时提前返回、少跑了这个 effect，下一帧有数据后钩子数量变多 → React #310
      // （Rendered more hooks than during the previous render），整个 conversation.composer.dock 插槽崩溃，
      // 徽标/估费/余额/验真全部消失。钩子必须在任何条件返回之前无条件执行。
      React.useEffect(() => () => {
        if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null; }
        if (frame.current && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame.current);
        frame.current = null;
      }, []);
      const summary = summarizeSteps(steps);
      // 兜底：单步存储不可用（例如事件窗口被滚出）但手上有整轮聚合 → 只展示合计，不编造分步。
      const whole = !summary && usage ? stepBreakdown(usage) : undefined;
      if (!summary && !whole) return null;
      const lines = badgeLines(summary, whole, expanded);
      const banner = spot ? spot : null;
      const place = (px, py) => {
        const width = typeof window === 'undefined' ? 1280 : window.innerWidth;
        const height = typeof window === 'undefined' ? 800 : window.innerHeight;
        // maxHeight 由 popupPlacement 按视口与指针上下空间算好（60% 视口封顶、<=560、上方放置时顶边不越 8px），
        // CSS 的 maxHeight 只是上限：内容短时浮窗自然收缩，内容长时内部滚动；不再用估算行数去夹高度（会误裁展开态）。
        const at = popupPlacement(px, py, width, height, { width: POPUP_ASSUMED_WIDTH });
        spotRef.current = at;
        setSpot(at);
      };
      const cancelLeave = () => { if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null; } };
      const cancelFrame = () => { if (frame.current && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(frame.current); } frame.current = null; };
      const scheduleLeave = () => {
        cancelLeave();
        leaveTimer.current = setTimeout(() => { leaveTimer.current = null; if (!pinned) { inPopup.current = false; frozen.current = false; setSpot(null); } }, 220);
      };
      const remember = (event) => {
        if (!event || typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return false;
        if (event.clientX === 0 && event.clientY === 0) return false; // 键盘/合成事件无真实指针位置时保留上一次
        pointer.current = { x: event.clientX, y: event.clientY };
        return true;
      };
      // 鼠标进入徽标：记录指针位置并立即按指针定位展开（首帧就在指针旁，不等移动）。
      const onEnter = (event) => {
        cancelLeave();
        if (pinned) return; // 固定态停在点击时的位置，指针再扫回徽标也不搬动浮窗
        if (!inPopup.current) frozen.current = false;
        if (remember(event)) place(pointer.current.x, pointer.current.y);
        else if (!spotRef.current) { const p = pointer.current; if (p.x || p.y) place(p.x, p.y); }
      };
      // 鼠标在徽标上移动：rAF 节流重定位，让浮窗跟着指针走（移进浮窗后冻结，见 onPopEnter）。
      const onMouseMove = (event) => {
        if (pinned || frozen.current || inPopup.current) return;
        if (!remember(event)) return;
        if (frame.current) return;
        const run = () => {
          frame.current = null;
          if (frozen.current || inPopup.current) return;
          place(pointer.current.x, pointer.current.y);
        };
        if (typeof requestAnimationFrame === 'function') frame.current = requestAnimationFrame(run);
        else run();
      };
      const onLeave = () => { if (pinned) return; scheduleLeave(); };
      // 鼠标移进浮窗：冻结跟随（浮窗停在原地，指针在浮窗内移动不再重定位），取消收起倒计时。
      const onPopEnter = () => { cancelLeave(); inPopup.current = true; frozen.current = true; };
      const onPopLeave = () => { inPopup.current = false; frozen.current = false; if (!pinned) scheduleLeave(); };
      // 点徽标：固定/取消固定。固定后不再跟随指针移动；取消固定即收起。点浮窗底部按钮：展开全部 / 收起回 16 行。
      const onClick = (event) => {
        if (pinned) { setPinned(false); setExpanded(false); frozen.current = false; inPopup.current = false; spotRef.current = null; setSpot(null); return; }
        setPinned(true);
        inPopup.current = false; frozen.current = true; // 固定后停在当前位置，不再跟随
        if (remember(event)) place(pointer.current.x, pointer.current.y);
      };
      // 展开/收起只换行内容：位置与 maxHeight 不变（已按指针与视口算好），长内容在浮窗内滚动。
      const toggleExpand = () => { setExpanded(!expanded); };
      const gray = 'var(--dsw-alias-label-secondary, inherit)';
      const head = summary
        ? '本轮发送 ' + formatTokens(summary.send) + '（' + summary.count + '步）'
        : '本轮发送 ' + formatTokens(whole.send);
      const lowTag = summary && summary.lowCount > 0
        ? '缓存低 ' + formatLowSteps(summary.low, LOW_TAG_MAX) : '';
      const canExpand = summary && (summary.count > POPUP_MAX_ROWS || expanded);
      // 底部按钮条（2026-12-25 真实 Chromium 回放发现）：浮窗内容超过上限后是内部滚动区，按钮原来排在整个
      // 滚动内容的最末尾，被滚出可视区（实测 button y=709 在 595 高的视口之外），点不到。改成 sticky 贴在
      // 浮窗底部：任何滚动位置都看得见、点得到；背景与浮窗同色，滚过的行不会透出来。
      const action = canExpand && pinned
        ? {
          key: expanded ? 'collapse' : 'all',
          label: expanded ? '收起明细（回到最近 ' + POPUP_MAX_ROWS + ' 步）' : '展开全部 ' + summary.count + ' 步明细（浮窗内滚动）',
          onToggle: toggleExpand,
        }
        : null;
      return h(React.Fragment, null,
        h('span', {
          ref: anchor,
          onMouseEnter: onEnter,
          onMouseMove: onMouseMove,
          onMouseLeave: onLeave,
          onClick,
          role: 'button',
          tabIndex: 0,
          'aria-expanded': spot ? 'true' : 'false',
          'data-cache-alarm': 'send',
          'data-pinned': pinned ? '1' : '0',
          'data-expanded': expanded ? '1' : '0',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 6, flex: '0 1 auto', minWidth: 0,
            fontSize: 12, lineHeight: '20px',
            whiteSpace: 'nowrap',
            color: gray, fontWeight: 400,
            overflow: 'hidden', cursor: 'pointer',
          },
        },
          h('span', { style: { flex: '0 0 auto' } }, head),
          h('span', { style: { flex: '0 0 auto', opacity: 0.75 } }, '· 命中' + formatRateFine(summary ? summary.rate : whole.rate)),
          lowTag
            ? h('span', {
              'data-cache-low': '1',
              style: { flex: '0 1 auto', minWidth: 0, color: TONES.danger, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' },
            }, '· ' + lowTag)
            : null),
        h(SendPopup, { lines: banner ? lines : null, rect: banner, action, onPopEnter, onPopLeave }));
    }

    // 本地补丁 VERIFY_BTN_20261215：状态行上的「1214 验真」小按钮。
    // 点击 = 后台 HTTP 调宿主 /verify-guard/api，不动输入框、不提交消息、不打断当前回合。
    function verifyApiUrl() {
      let base = 'http://dsh.internal/';
      try { if (typeof document !== 'undefined' && document.baseURI) base = document.baseURI; } catch (e) {}
      try {
        const u = new URL(base);
        const i = u.pathname.lastIndexOf('/');
        u.pathname = i < 0 ? '/' : u.pathname.slice(0, i + 1);
        u.search = ''; u.hash = '';
        return u.href + 'verify-guard/api';
      } catch (e) { return '/verify-guard/api'; }
    }

    function VerifyButton({ sessionId, selection }) {
      const [snap, setSnap] = React.useState(null);
      const alive = React.useRef(true);
      const prov = selection && selection.provider ? String(selection.provider) : '';
      const mod = selection && selection.model ? String(selection.model) : '';
      const post = React.useCallback((action) => fetch(verifyApiUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, sessionId, provider: prov || undefined, model: mod || undefined }),
      }).then((r) => r.json()).then((p) => {
        if (alive.current && p && p.ok && p.value) setSnap(p.value);
        return p;
      }).catch(() => null), [sessionId, prov, mod]);
      React.useEffect(() => {
        alive.current = true;
        post('status');
        const id = setInterval(() => post('status'), 4000);
        return () => { alive.current = false; clearInterval(id); };
      }, [post]);
      const isFlash = /^deepseek-v4\.1-flash/i.test(mod);
      const shortModel = mod ? mod.replace(/^deepseek-v4\.1-flash/i, 'v4.1-flash') : '1214';
      let label = isFlash ? '1214 验真' : (mod ? '验真 ' + shortModel : '1214 验真');
      let title = '后台用数字指纹核验当前会话正在用的模型（' + (prov ? prov + '/' : '') + (mod || '未知') + '）；对不上就停止后续生成';
      let tone = 'var(--dsw-alias-label-secondary, inherit)';
      if (snap && snap.running) { label = '验真中…'; title = '正在后台核验模型指纹…'; }
      else if (snap && snap.error && (!snap.verdict || snap.error.at > snap.verdict.at)) {
        label = '✗ 验真失败';
        title = '本次验真没跑成：' + snap.error.message + '（点一下重试）';
        tone = TONES.danger;
      } else if (snap && snap.verdict) {
        const v = snap.verdict;
        const pct = v.pTarget === null ? '—' : (v.pTarget * 100).toFixed(1) + '%';
        label = v.ok ? '✓ 指纹一致' : '✗ 指纹不符';
        title = (v.ok ? '本次验真通过：' : '本次验真失败（后续请求会被拦截）：') + (v.pred || '未知') + '，目标概率 ' + pct;
        tone = v.ok ? TONES.ok : TONES.danger;
      }
      return h('button', {
        type: 'button',
        title,
        onClick: () => { post('run'); },
        style: { ...CHIP_STYLE, color: tone, cursor: 'pointer' },
      }, label);
    }

    // 钱包：走宿主 /verify-guard/api action=wallet（内部用网关 API Key 查 /v1/usage），
    // 顺带拿 model-plaza 价目表，用来把每轮 token 用量折成实际扣费。60s 刷新一次。
    // 钱包是模块级共享状态：同一个 provider 只拉一次，底部行和每条消息共用。
    const walletStore = { value: null, provider: '', timer: null, subs: new Set() };
    function walletNotify() {
      walletStore.subs.forEach((fn) => { try { fn(); } catch (e) {} });
    }
    function walletFetchOnce() {
      fetch(verifyApiUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'wallet', provider: walletStore.provider || undefined }),
      }).then((r) => r.json()).then((p) => {
        if (p && p.ok) { walletStore.value = p.value || null; walletNotify(); }
      }).catch(() => {});
    }
    function useWallet(provider) {
      const [, force] = React.useState(0);
      React.useEffect(() => {
        const fn = () => force((v) => v + 1);
        walletStore.subs.add(fn);
        return () => { walletStore.subs.delete(fn); };
      }, []);
      const key = provider ? String(provider) : '';
      React.useEffect(() => {
        if (!walletStore.timer) walletStore.timer = setInterval(walletFetchOnce, 60000);
        if (walletStore.provider !== key) {
          walletStore.provider = key;
          walletStore.value = null;
          walletNotify();
        }
        walletFetchOnce();
      }, [key]);
      return walletStore.value;
    }

    function WalletBadge({ wallet }) {
      const [spot, setSpot] = React.useState(null);
      const anchor = React.useRef(null);
      if (!wallet || typeof wallet.balance !== 'number') return null;
      const unit = !wallet.unit || wallet.unit === 'USD' ? '$' : '';
      const onEnter = () => {
        const el = anchor.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const width = typeof window === 'undefined' ? 1280 : window.innerWidth;
        const height = typeof window === 'undefined' ? 800 : window.innerHeight;
        setSpot({ left: Math.max(8, Math.min(r.left, width - 372)), bottom: Math.max(8, height - r.top + 6) });
      };
      const lines = [
        '账户余额 ' + unit + wallet.balance.toFixed(2) + (unit ? '' : ' ' + (wallet.unit || '')),
        typeof wallet.todayCost === 'number'
          ? '今日已花 ' + formatUsd(wallet.todayCost) + (typeof wallet.todayRequests === 'number' ? '（' + wallet.todayRequests + ' 次请求）' : '')
          : null,
        typeof wallet.rate === 'number' ? '计费倍率 ×' + wallet.rate : null,
        wallet.planName ? '计费方式 ' + wallet.planName : null,
        '更新于 ' + new Date(wallet.at).toLocaleTimeString('zh-CN', { hour12: false }),
      ].filter(Boolean);
      return h(React.Fragment, null,
        h('span', {
          ref: anchor, onMouseEnter: onEnter, onMouseLeave: () => setSpot(null),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, flex: '0 0 auto',
            fontSize: 12, lineHeight: '20px', whiteSpace: 'nowrap', userSelect: 'none',
            color: 'var(--dsw-alias-label-secondary, inherit)',
          },
        },
          h('span', {
            'aria-hidden': true,
            style: {
              width: 8, height: 8, borderRadius: 4, flex: '0 0 auto',
              background: wallet.isValid === false ? TONES.danger : TONES.ok,
            },
          }),
          h('span', null, '余额 ' + unit + wallet.balance.toFixed(2))),
        h(HoverDetail, { text: spot ? lines.join('\n') : null, rect: spot }));
    }

    // 0.4 独有：本轮估费。只在「本轮确切用量 + 本轮单一路由归属 + 同一 provider 价目表」都可靠时
    // 由调用方传入 cost；不拿全会话用量当本轮，不跨模型/跨 provider 套价，无可靠值时不渲染（不显示 —）。
    function CostBadge({ cost, model, provider, rate, usage }) {
      const [spot, setSpot] = React.useState(null);
      const anchor = React.useRef(null);
      if (typeof cost !== 'number' || !Number.isFinite(cost)) return null;
      const onEnter = () => {
        const el = anchor.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const width = typeof window === 'undefined' ? 1280 : window.innerWidth;
        const height = typeof window === 'undefined' ? 800 : window.innerHeight;
        setSpot({ left: Math.max(8, Math.min(r.left, width - 372)), bottom: Math.max(8, height - r.top + 6) });
      };
      const lines = [
        '本轮估算花费 ≈ ' + formatUsd(cost),
        model ? '模型 ' + model + (provider ? '（' + provider + '）' : '') : null,
        usage
          ? '本轮用量 未命中' + formatTokens(usage.uncachedInputTokens)
            + ' · 缓存读' + formatTokens(usage.cacheReadTokens)
            + ' · 缓存写' + formatTokens(usage.cacheWriteTokens)
            + ' · 输出' + formatTokens(usage.outputTokens)
          : null,
        typeof rate === 'number' && Number.isFinite(rate) ? '计费倍率 ×' + rate : null,
        '估算口径：本轮 token × 网关价目表 × 账户倍率 × 时段倍率，非账单实扣',
      ].filter(Boolean);
      return h(React.Fragment, null,
        h('span', {
          ref: anchor, onMouseEnter: onEnter, onMouseLeave: () => setSpot(null),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, flex: '0 0 auto',
            fontSize: 12, lineHeight: '20px', whiteSpace: 'nowrap', userSelect: 'none',
            color: 'var(--dsw-alias-label-secondary, inherit)',
          },
        },
          h('span', {
            'aria-hidden': true,
            style: { width: 8, height: 8, borderRadius: 4, flex: '0 0 auto', background: TONES.warn },
          }),
          h('span', null, '本轮估费 ≈ $' + cost.toFixed(cost < 0.01 ? 4 : 2))),
        h(HoverDetail, { text: spot ? lines.join('\n') : null, rect: spot }));
    }

    // React #311 fix: hooks must run in the same order on every render of one
    // component instance. The host kit can hand a slot component useChat /
    // useSession / useProjection on one render and omit them on the next; the
    // old guards (`typeof useChat === 'function' ? useChat(...) : ...`) then
    // changed the hook count, shifting useWallet's useState onto the wrong
    // slot ("Should have a queue" in updateReducerImpl). The shells below own
    // no hooks: they key the body by the set of available hook props, so any
    // change of that set remounts a fresh body and the new props take effect.
    function hookKitKey(props) {
      return (typeof props.useChat === 'function' ? 'c' : '-')
        + (typeof props.useSession === 'function' ? 's' : '-')
        + (typeof props.useProjection === 'function' ? 'p' : '-');
    }

    function ComposerLine(props) {
      return h(ComposerLineBody, { ...props, key: hookKitKey(props) });
    }

    function ComposerLineBody(props) {
      const sessionId = props.sessionId;
      const useProjection = props.useProjection;
      const useSession = props.useSession;
      const useChat = props.useChat;
      const readProjection = typeof useProjection === 'function' ? useProjection : () => undefined;
      const running = typeof useSession === 'function' ? useSession(state => state.running) : false;
      const latest = typeof useChat === 'function' ? useChat(s => latestSource(s)) : undefined;
      const tail = typeof useChat === 'function' ? useChat(s => tailError(s)) : undefined;
      const nodes = typeof useChat === 'function' ? useChat(s => s.legacy?.nodes) : undefined;
      const turnTimings = typeof useChat === 'function' ? useChat(s => s.legacy?.turnTimings) : undefined;
      const usageProjection = normalizeUsage(readProjection('tokenUsage'));
      const durable = readSource(latest);
      // 当前会话在模型选择器里选定的 provider/model（modelSelection 投影的 view: {lastUsed, next}）
      // React #311: this projection MUST be read unconditionally and only once per
      // render. It used to sit on the right of `durable.model || ...` below, so a
      // settled turn (durable.model non-empty) short-circuited the hook call and
      // shifted useWallet's useState onto a queue-less hook slot.
      const msView = unwrap(readProjection('modelSelection'));
      const model = durable.model || modelNameOf(msView);
      const msNext = msView && msView.next ? msView.next : null;
      const selection = msNext && msNext.provider && msNext.model
        ? { provider: String(msNext.provider), model: String(msNext.model) } : null;
      const wallet = useWallet(selection && selection.provider);
      const permanent = normalizeTurnUsage(durable.usage);
      const turn = turnOf(latest);
      const step = stepOf(latest);
      const turnUsage = usageOfTurn(nodes, turn);
      // 本轮每一步的发送用量（事件流优先，节点兜底；两者都同步可读，首帧即真实值）。
      const streamSteps = useTurnSteps(sessionId, turn);
      const nodeSteps = stepsFromNodes(nodes, turn);
      const turnSteps = streamSteps && streamSteps.length ? streamSteps : nodeSteps;
      // 兜底的整轮聚合：事件流/节点都没取到分步时，才退回旧读法只显示整轮合计。
      // 不再用 0.4 版 live 差值 / permanent 当「本轮」：那会在大回合进行中把整轮累计翻倍或显示上一轮。
      const fallbackWhole = turnUsage;
      const window = turnTimings?.get?.(turn);
      const turnMs = turnDurationMs(window, running ? Date.now() : undefined);
      const streamTtft = useTtftMs(sessionId, turn, step);
      const turnTtft = turnFirstTokenMs(nodes, turn, window);
      const fallbackTtft = streamTtft !== undefined ? streamTtft : turnTtft;
      const fallbackKind = streamTtft !== undefined ? 'stream' : turnTtft !== undefined ? 'turn' : undefined;
      const error = tail;
      const basePerf = !error && permanent ? throughput(permanent, durable.timing, window) : undefined;
      const perf = !error ? withTtft(basePerf, fallbackTtft, fallbackKind) : undefined;

      // Delta bookkeeping for streaming turns only. It never feeds the settled
      // row: that one always comes from the durable message usage.
      const store = liveOf(sessionId);
      const [, force] = React.useState(0);
      const previousRunning = React.useRef(running);
      React.useEffect(() => {
        const wasRunning = previousRunning.current;
        previousRunning.current = running;
        if (running && !wasRunning) { store.base = usageProjection ?? store.base; return; }
        if (!running && wasRunning && store.base) {
          const delta = subtractUsage(usageProjection, store.base);
          if (delta) {
            store.turns.push(delta);
            if (store.turns.length > 100) store.turns.shift();
            force(value => value + 1);
          }
        }
        if (!running) store.base = usageProjection ?? store.base;
      }, [running, usageProjection]);

      // While a turn streams, tokenUsage only republishes at step boundaries —
      // the line would sit frozen for minutes. Tick locally so 整轮耗时 counts up
      // and the rate re-evaluates, without hammering the projection.
      React.useEffect(() => {
        if (!running) return undefined;
        const id = setInterval(() => force(value => value + 1), 250);
        return () => clearInterval(id);
      }, [running]);

      const live = running ? (usageProjection && store.base
        ? subtractUsage(usageProjection, store.base) : undefined) : undefined;
      const usage = error ? undefined : (running && live
        && (live.uncachedInputTokens || live.cacheReadTokens || live.cacheWriteTokens || live.outputTokens)
        ? live : (turnUsage ?? permanent));
      const walletCtx = wallet && wallet.prices && Object.keys(wallet.prices).length
        ? { prices: wallet.prices, rate: wallet.rate } : undefined;
      // 0.4 独有：本轮估费只认「本轮权威用量 + 本轮单一模型归属 + 该模型所属 provider 的价目表」。
      // - 本轮用量：已完成取 turn-tail.tokenUsage（官方整轮精确聚合，缺则不显示）；
      // - 路由：turn-tail.tokenUsage.routes 是遍历该轮所有计费尝试的并集，只有恰好一个 route 时才可归因到单一价目；
      //   多模型轮次不按最后一个模型套价；无 routes 不猜；
      // - provider：价目表必须属于本轮模型所在 provider（wallet 是按 modelSelection 的 provider 拉的）；
      //   轮内模型/provider 与当前选择不一致时不套用当前 provider 的价目表；
      // - 流式进行中尚无整轮聚合，不拿全会话 projection 当本轮（tokenUsage 是全会话累计）。
      const costModel = turnTailModel(latest);
      const costProvider = turnTailProvider(latest);
      const costRate = wallet && typeof wallet.rate === 'number' ? wallet.rate : undefined;
      const costCtx = walletCtx && selection && costModel && costProvider
        && selection.provider === costProvider && selection.model === costModel
        && (wallet.provider === undefined || wallet.provider === '' || wallet.provider === costProvider)
        ? walletCtx : undefined;
      const cost = !error && costCtx && permanent ? costUsd(permanent, costModel, costCtx, latest.data.time) : undefined;
      // 会话累计用量（tokenUsage）是全会话所有模型/轮次之和：只要会话曾跨模型/provider，整表估算就会错配价目，
      // 故不显示会话累计估费（不拿它当本轮，也不跨模型套价）；账户级真实今日已花见钱包悬停。
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, padding: 0,
          fontSize: 12, lineHeight: '20px', fontVariantNumeric: 'tabular-nums',
          color: 'var(--dsw-alias-label-primary, inherit)', userSelect: 'none',
          minWidth: 0, maxWidth: '100%', overflow: 'hidden',
        },
      },
        h(CtxBadge, { steps: turnSteps, usage: fallbackWhole }),
        h(CostBadge, { cost, model: costModel, provider: costProvider, rate: costRate, usage: permanent }),
        h(WalletBadge, { wallet }),
        h(VerifyButton, { sessionId, selection }));
    }

    function MessageLine(props) {
      if (typeof props.useChat !== 'function') return null;
      return h(MessageLineBody, { ...props, key: hookKitKey(props) });
    }

    function MessageLineBody(props) {
      const useChat = props.useChat;
      const useProjection = props.useProjection;
      const readProjection = typeof useProjection === 'function' ? useProjection : () => undefined;
      const source = useChat(s => findSource(s, props.messageId));
      const nodes = useChat(s => s.legacy?.nodes);
      const turnTimings = useChat(s => s.legacy?.turnTimings);
      const turn = turnOf(source);
      const step = stepOf(source);
      const streamTtft = useTtftMs(props.sessionId, turn, step);
      const errorNode = useChat(s => errorForTurn(s, turn));
      const msView = unwrap(readProjection('modelSelection'));
      const msNext = msView && msView.next ? msView.next : null;
      const wallet = useWallet(msNext && msNext.provider ? String(msNext.provider) : '');
      const sessionUsage = normalizeUsage(readProjection('tokenUsage'));
      if (!source) return null;
      const error = errorNode || (isInterrupted(source) ? { kind: 'assistant', interrupted: true } : undefined);
      const durable = readSource(source);
      const ownUsage = normalizeTurnUsage(durable.usage);
      const window = turnTimings?.get?.(turn);
      const usage = usageOfTurn(nodes, turn) ?? ownUsage;
      if (!usage && !error) return null;
      const turnMs = turnDurationMs(window);
      const turnTtft = turnFirstTokenMs(nodes, turn, window);
      const fallbackTtft = streamTtft !== undefined ? streamTtft : turnTtft;
      const fallbackKind = streamTtft !== undefined ? 'stream' : turnTtft !== undefined ? 'turn' : undefined;
      const basePerf = error ? undefined : throughput(ownUsage, durable.timing, window);
      const perf = error ? undefined : withTtft(basePerf, fallbackTtft, fallbackKind);
      const walletCtx = wallet && wallet.prices && Object.keys(wallet.prices).length
        ? { prices: wallet.prices, rate: wallet.rate } : undefined;
      const sessionCost = sessionUsage && walletCtx
        ? costUsd(sessionUsage, (msNext && msNext.model) || durable.model, walletCtx, Date.now())
        : undefined;
      return h(TurnLine, { usage: error ? undefined : usage, perf, model: durable.model, compact: true, error, turnMs, sessionCost });
    }

    // Occupant for a shipped dock cell this plugin retires: renders nothing.
    function RETIRED_PILL() { return null; }

    // Retire a shipped list-slot occupant (`activity` / `usage` on the composer dock).
    // SlotCore.register rejects an (id, priority) duplicate, and entriesOfSlot sorts
    // ascending by (priority, order) then keeps the FIRST entry of each id — so the
    // LOWEST priority claims the cell. The shipped UI registers these ids at priority 0.
    // IMPORTANT: this plugin loads as an `immediately: true` static client half, which
    // does NOT pass through the client runner's guardedSurface — only dynamically loaded
    // plugins get their priority rewritten to a negative allocatePriority(). A static
    // register therefore keeps whatever priority we pass (default 0), which collides with
    // the shipped 0 and crashes boot with "already has an entry with id ... at priority 0".
    // So we must pass an explicit, strictly negative priority to shadow the shipped cell.
    let retirePriority = -1000;
    function retireOccupant(ctx, id, order) {
      const priority = retirePriority--;
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id, order, priority,
      }, RETIRED_PILL));
    }

    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        sessionContext = ctx;
        // 0.4 兜底（2026-12-24）：不再用旧哈希 .A6Bq1a_root 隐藏官方 ContextMeter（0.4 哈希已变，旧规则无效且属重复）。官方计量全部恢复显示。
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'cache-alarm', order: 2,
        }, ComposerLine));
        // 0.4 兜底（2026-12-24）：恢复官方 activity（速度）/ usage（缓存命中）两枚 pill。
        // 官方 churn/usage 自带统计，本插件的「本轮」行在 0.4 取不到 timing 会显示 —，已停用，
        // 此处不再用 retireOccupant 遮蔽官方两枚；本插件状态行保留：本轮每步发送明细徽标（发送合计 +
        // 低命中步骤红字，2026-12-25 STEP_CACHE_LOW 恢复原始设计口径）、本轮估费、钱包余额、验真。
        // 助手消息动作栏的 cache-alarm-turn（本轮 命中/首字/耗时/速度）同样与官方本轮用量重复且会空值，不再注册。
      },
    };
  },
});
