/**
 * Host half of the cache-alarm bundle. The Client module owns the rendering.
 *
 * 本地新增（2026-12-15）：模型指纹守卫
 *   · POST /verify-guard/api  {action:'run'|'status', sessionId} —— 状态栏「1214 验真」按钮走这里，
 *     纯后台跑（不进输入框、不提交 slash 命令、不打断正在进行的回合）。
 *   · HTTP 路由在 webServer 上注册；探测在子进程里做（ds1214-verify/verify.mjs，1 轮 × 3 样本）。
 *   · /verify1214 命令仍保留（想手动打字也能用），与按钮共用同一套状态。
 *   · llm/stream 钩子 —— 最近一次验真失败时短路模型请求（不调 next，请求发不出去）；
 *     流中途发现结论变坏则在下一个 chunk 边界停掉，实现「立刻停止思考」。
 *   · 结论只对「同一个 provider + model」生效；换模型后需重新按按钮。
 *   · 作用域隔离：主会话（main）与子智能体（sub）各存各的结论与运行状态，
 *     在子智能体验真不影响主智能体；所有子智能体共用一份 sub 结论（开 8 个也只测一次）。
 *   · 任何一次验真结果与判定都追加写到 verify-guard.log，便于事后核对。
 */
import { appendFileSync, mkdirSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 不写死本机用户名：默认 ~/.agents/skills/ds1214-verify/verify.mjs，可用环境变量覆盖。
const VERIFY_SCRIPT = process.env.DS1214_VERIFY_SCRIPT || join(homedir(), '.agents', 'skills', 'ds1214-verify', 'verify.mjs')
const TARGET = 'deepseek-v4.1-flash-1214'
const PROBE_DIR = join(HERE, 'verify-probe')
const LOG_FILE = join(HERE, 'verify-guard.log')
const PROBE_TIMEOUT_MS = 300000
const MIN_USED = 3
const MIN_PROB = 0.75
const ROUTE_PATH = '/verify-guard/api'
// —— 钱包/花费（网关 /v1/usage + 价目表），按当前模型的 provider 选对应 API 地址与 Key ——
const WALLET_DEFAULT_KEY_ENV = process.env.DSH_WALLET_KEY_ENV || 'LINKCODEDS_API_KEY'
const WALLET_DEFAULT_BASE = (process.env.DSH_WALLET_BASE || 'https://api.linkcode.site').replace(/\/+$/, '')
const WALLET_ROUTES_FILE = process.env.DSH_WALLET_ROUTES || join(HERE, '..', 'llm-clean-gateway', 'routes.json')
const WALLET_TTL_MS = 20000
const PRICE_TTL_MS = 10 * 60 * 1000
const walletCaches = new Map() // `${base}|${keyEnv}` -> {at, value|error}
const walletInflight = new Map()
const priceCaches = new Map() // base -> {at, rate, prices}
let routesCache = null

function gatewayRoutes() {
  if (routesCache && Date.now() - routesCache.at < 60000) return routesCache.map
  let map = {}
  try { map = JSON.parse(readFileSync(WALLET_ROUTES_FILE, 'utf8')) || {} } catch {}
  routesCache = { at: Date.now(), map }
  return map
}

// provider -> { base, keyEnv }：按 provider 在网关 routes.json 里查上游地址与 Key 变量名
function walletTarget(provider) {
  const route = provider ? gatewayRoutes()[String(provider)] : null
  const base = String((route && route.base) || WALLET_DEFAULT_BASE).replace(/\/+$/, '')
  const keyEnv = String((route && route.keyEnv) || WALLET_DEFAULT_KEY_ENV)
  return { base, keyEnv }
}

function credentialValue(name) {
  if (process.env[name]) return String(process.env[name]).trim()
  try {
    const raw = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
    const re = new RegExp('(?:^|\\n)\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*(.+?)\\s*(?:\\r?\\n|$)')
    const m = raw.match(re)
    if (m) return m[1].trim().replace(/^["']|["']$/g, '')
  } catch {}
  return ''
}

async function fetchJson(url, headers) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal })
    const text = await r.text()
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 120))
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

async function loadPrices(base, rate) {
  const j = await fetchJson(base + '/api/v1/model-plaza', {})
  const groups = Array.isArray(j?.data?.groups) ? j.data.groups : []
  let g = groups.find((x) => typeof rate === 'number' && Number.isFinite(Number(x.rate_multiplier))
    && Math.abs(Number(x.rate_multiplier) - rate) < 1e-9)
  if (!g) g = groups.find((x) => Array.isArray(x.models) && x.models.length > 0)
  const prices = {}
  for (const m of (g?.models || [])) {
    const p = m.pricing || {}
    prices[m.name] = {
      input: Number(p.input_price) || 0,
      output: Number(p.output_price) || 0,
      cacheRead: Number(p.cache_read_price) || 0,
      cacheWrite: Number(p.cache_write_price) || 0,
      timePricing: m.time_pricing || null,
    }
  }
  priceCaches.set(base, { at: Date.now(), rate: typeof rate === 'number' ? rate : (Number(g?.rate_multiplier) || 1), prices })
}

async function loadWallet(provider) {
  const target = walletTarget(provider)
  const ck = target.base + '|' + target.keyEnv
  const cached = walletCaches.get(ck)
  if (cached && Date.now() - cached.at < WALLET_TTL_MS) return cached
  if (walletInflight.has(ck)) return walletInflight.get(ck)
  const p = (async () => {
    try {
      const key = credentialValue(target.keyEnv)
      if (!key) throw new Error('缺少 ' + target.keyEnv)
      const usage = await fetchJson(target.base + '/v1/usage', { Authorization: 'Bearer ' + key })
      let rate
      try {
        const b = await fetchJson(target.base + '/v1/sub2api/billing', { Authorization: 'Bearer ' + key })
        if (typeof b?.effective_rate_multiplier === 'number') rate = b.effective_rate_multiplier
      } catch {}
      let price = priceCaches.get(target.base)
      const stale = !price || Date.now() - price.at > PRICE_TTL_MS
        || (typeof rate === 'number' && price.rate !== rate)
      if (stale) {
        try { await loadPrices(target.base, rate) } catch (e) { if (!price) throw e }
        price = priceCaches.get(target.base)
      }
      const today = usage?.usage?.today || {}
      const value = {
        balance: typeof usage?.balance === 'number' ? usage.balance : null,
        unit: usage?.unit || 'USD',
        isValid: usage?.isValid !== false,
        planName: usage?.planName || '',
        todayCost: typeof today.actual_cost === 'number' ? today.actual_cost : null,
        todayRequests: typeof today.requests === 'number' ? today.requests : null,
        rate: price ? price.rate : (typeof rate === 'number' ? rate : 1),
        prices: price ? price.prices : {},
        provider: provider ? String(provider) : '',
        base: target.base,
        at: Date.now(),
      }
      const out = { at: Date.now(), value }
      walletCaches.set(ck, out)
      return out
    } catch (e) {
      const msg = String(e?.message || e)
      log('WALLET-ERROR ' + (provider || '-') + ' ' + msg)
      walletCaches.set(ck, { at: Date.now(), value: null, error: msg })
      throw e
    } finally {
      walletInflight.delete(ck)
    }
  })()
  walletInflight.set(ck, p)
  return p
}

/** scope+provider+model -> {provider, model, ok, pred, pTarget, used, at}（按作用域+模型分别记，互不覆盖） */
const verdicts = new Map()
function vkey(scope, provider, model) {
  return String(scope) + '\u0000' + String(provider) + '\u0000' + String(model)
}
/** sessionId -> {provider, model}，取最近一次 llm/stream 请求 */
const lastSeen = new Map()
/** vkey(scope,provider,model) -> {message, at} 最近一次验真没跑成的原因 */
const lastErrors = new Map()
/** vkey(scope,provider,model) 集合：正在跑验真的作用域（互不干扰） */
const runningScopes = new Set()

function log(line) {
  try {
    appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + line + '\n')
  } catch {}
}

function targetOf(model) {
  return /^deepseek-v4\.1-flash/i.test(String(model)) ? TARGET : String(model)
}

function newestReportSince(dir, since) {
  let best = null
  for (const name of readdirSync(dir)) {
    if (!/^fpd-.*\.json$/.test(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.mtimeMs < since - 1000) continue
    if (!best || st.mtimeMs > best.mtimeMs) best = { full, mtimeMs: st.mtimeMs }
  }
  return best ? best.full : null
}

function evaluate(report, target) {
  const rounds = Array.isArray(report?.rounds) ? report.rounds : []
  const a = rounds[0]?.analysis || {}
  const results = Array.isArray(a.results) ? a.results : []
  const top = results[0] || {}
  const pred = String(a.prediction || top.model || '')
  const row = results.find((x) => (x.model || x.display_name) === target) || {}
  const pTarget = typeof row.probability === 'number' ? row.probability : null
  const used = typeof a.used_outputs === 'number' ? a.used_outputs : 0
  const ok = pred === target && pTarget !== null && pTarget >= MIN_PROB && used >= MIN_USED
  return { ok, pred, pTarget, used }
}

function runProbe(provider, model) {
  return new Promise((resolve, reject) => {
    mkdirSync(PROBE_DIR, { recursive: true })
    const started = Date.now()
    const child = spawn(
      process.execPath,
      [VERIFY_SCRIPT, '--provider', provider, '--model', model, '--rounds', '1', '--count', '3', '--outdir', PROBE_DIR],
      { windowsHide: true },
    )
    let err = ''
    child.stdout.on('data', () => {})
    child.stderr.on('data', (d) => { err += String(d) })
    const timer = setTimeout(() => { try { child.kill() } catch {} }, PROBE_TIMEOUT_MS)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error('verify.mjs 退出码 ' + code + ' ' + err.slice(-300)))
      try {
        const file = newestReportSince(PROBE_DIR, started)
        if (!file) return reject(new Error('没有找到新的 fpd 报告'))
        const report = JSON.parse(readFileSync(file, 'utf8'))
        resolve(report)
      } catch (e) {
        reject(e)
      }
    })
  })
}

function blockedStream(message) {
  return (async function* blocked() {
    throw new Error(message)
  })()
}

function guardMessage(v) {
  return (
    '⛔ 模型指纹校验未通过：当前 ' + v.provider + '/' + v.model + ' 不是 ' + TARGET +
    '（第一名 ' + (v.pred || '未知') + '，1214 概率 ' + (v.pTarget === null ? '—' : (v.pTarget * 100).toFixed(1) + '%') + '）。' +
    '已停止生成；请切到 1214 模型后点「1214 验真」重新检测。'
  )
}

export function apply(ctx) {
  log('HOST-APPLIED (cache-alarm guard loaded)')

  /**
   * 会话作用域：子智能体会话（header.origin==='subagent' 或 delegationDepth>0）→ 'sub'，其余 → 'main'。
   * 先查 live 会话（ctx.sessions.get），拿不到再查持久化 header（sessionPersistence.stat），
   * 这样界面上打开一个已结束的子智能体会话时也能认出它是子会话。
   */
  async function scopeOf(sessionId) {
    try {
      const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
      if (!sid) return 'main'
      let header
      const store = ctx.get ? ctx.get('sessions') : undefined
      if (store && typeof store.get === 'function') header = store.get(sid)?.header
      if (!header) {
        const persist = ctx.get ? ctx.get('sessionPersistence') : undefined
        if (persist && typeof persist.stat === 'function') {
          const snap = await persist.stat(sid)
          header = snap?.header
        }
      }
      if (header && (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0)) return 'sub'
    } catch {}
    return 'main'
  }

  /** 当前会话该验的 provider/model：优先最近一次真实请求，其次默认模型。 */
  function sessionSelection(sessionId, explicit) {
    if (explicit && explicit.provider && explicit.model) {
      return { provider: String(explicit.provider), model: String(explicit.model) }
    }
    let sel = sessionId !== undefined && sessionId !== null ? lastSeen.get(String(sessionId)) : undefined
    if (!sel) {
      try {
        const cur = ctx.get('agentDefaultModel')?.currentSelection?.()
        if (cur && cur.provider && cur.model) sel = { provider: cur.provider, model: cur.model }
      } catch {}
    }
    return sel || null
  }

  function snapshot(sessionId, explicit, scope) {
    const sel = sessionSelection(sessionId, explicit)
    const key = sel ? vkey(scope, sel.provider, sel.model) : null
    const verdict = key ? verdicts.get(key) : undefined
    const err = key ? lastErrors.get(key) : undefined
    return {
      scope,
      running: key ? runningScopes.has(key) : false,
      selection: sel ? { provider: sel.provider, model: sel.model } : null,
      verdict: verdict ? { ok: verdict.ok, pred: verdict.pred, pTarget: verdict.pTarget, used: verdict.used, at: verdict.at, provider: verdict.provider, model: verdict.model } : null,
      error: err ? { message: err.message, at: err.at } : null,
    }
  }

  async function runCheck(sel, scope) {
    const key = vkey(scope, sel.provider, sel.model)
    runningScopes.add(key)
    lastErrors.delete(key)
    log('CHECK-START [' + scope + '] ' + sel.provider + '/' + sel.model)
    try {
      const report = await runProbe(sel.provider, sel.model)
      const v = evaluate(report, targetOf(sel.model))
      verdicts.set(key, { provider: sel.provider, model: sel.model, ok: v.ok, pred: v.pred, pTarget: v.pTarget, used: v.used, at: Date.now() })
      const pct = v.pTarget === null ? '—' : (v.pTarget * 100).toFixed(1) + '%'
      log('CHECK-DONE [' + scope + '] ' + sel.provider + '/' + sel.model + ' ok=' + v.ok + ' pred=' + v.pred + ' p=' + pct + ' used=' + v.used)
      if (v.ok) return { kind: 'success', text: '✓ 1214 验真通过：' + v.pred + ' 第一名，概率 ' + pct + '（' + v.used + ' 样本）' }
      return {
        kind: 'error',
        text: '✗ 不是 1214：第一名 ' + (v.pred || '未知') + '，1214 概率 ' + pct + '（' + v.used + ' 样本）。' +
          '后续模型请求已阻断，直到切到正确模型或重新验真通过。',
      }
    } catch (e) {
      lastErrors.set(key, { message: String(e?.message || e), at: Date.now() })
      log('CHECK-ERROR [' + scope + '] ' + sel.provider + '/' + sel.model + ' ' + String(e?.message || e))
      return { kind: 'error', text: '验真没跑成：' + String(e?.message || e) }
    } finally {
      runningScopes.delete(key)
    }
  }

  // ① 每一条流式模型调用都过一遍守卫
  ctx.effect(() =>
    ctx.on('llm/stream', (options, next) => {
      const provider = options?.provider
      const model = options?.model
      if (!provider || !model) return next(options)
      const sid = options?.sessionId
      if (sid !== undefined && sid !== null) {
        const key = String(sid)
        lastSeen.delete(key)
        lastSeen.set(key, { provider, model })
        if (lastSeen.size > 200) lastSeen.delete(lastSeen.keys().next().value)
      }
      return (async function* guard() {
        const scope = await scopeOf(sid)
        const v = verdicts.get(vkey(scope, provider, model))
        if (v && v.ok === false && v.provider === provider && v.model === model) {
          log('BLOCK-A [' + scope + '] ' + provider + '/' + model + ' ' + JSON.stringify({ pred: v.pred, pTarget: v.pTarget }))
          throw new Error(guardMessage(v))
        }
        const stream = next(options)
        for await (const chunk of stream) {
          const cur = verdicts.get(vkey(scope, provider, model))
          if (cur && cur.ok === false && cur.provider === provider && cur.model === model) {
            log('BLOCK-B [' + scope + '] ' + provider + '/' + model + ' mid-stream')
            throw new Error(guardMessage(cur))
          }
          yield chunk
        }
      })()
    }),
  )

  // ② 状态栏按钮 → 纯后台 HTTP 接口（不碰输入框、不提交消息、不打断当前回合）
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      // 页面 fetch 走同源 cookie/凭据不一定带得上，这里用 anonymous + 仅回环地址自检把口子收死。
      auth: 'anonymous',
      handler: async (req, res) => {
        const send = (status, body) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(body))
        }
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST')
          return send(405, { ok: false, error: 'POST only' })
        }
        const addr = String(req.socket?.remoteAddress || '')
        const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
        if (!loopback) return send(403, { ok: false, error: 'loopback only' })
        let body = {}
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const raw = Buffer.concat(chunks).toString('utf8')
          body = raw ? JSON.parse(raw) : {}
        } catch {
          return send(400, { ok: false, error: 'bad json' })
        }
        const sessionId = body.sessionId
        const explicit = body.provider && body.model ? { provider: body.provider, model: body.model } : null
        const scope = await scopeOf(sessionId)
        if (body.action === 'status') return send(200, { ok: true, value: snapshot(sessionId, explicit, scope) })
        if (body.action === 'wallet') {
          try {
            const c = await loadWallet(body.provider)
            return send(200, { ok: true, value: c.value || null, error: c.error || null })
          } catch (e) {
            return send(200, { ok: true, value: null, error: String(e?.message || e) })
          }
        }
        if (body.action === 'run') {
          const sel = sessionSelection(sessionId, explicit)
          if (!sel) return send(200, { ok: false, error: '读不到当前模型' })
          if (!runningScopes.has(vkey(scope, sel.provider, sel.model))) {
            // 后台跑：立刻返回，不等探测结束
            void runCheck(sel, scope)
          }
          return send(200, { ok: true, value: snapshot(sessionId, explicit, scope) })
        }
        if (body.action === 'selftest-fail') {
          const sel = sessionSelection(sessionId, explicit)
          if (!sel) return send(200, { ok: false, error: '读不到当前模型' })
          const key = vkey(scope, sel.provider, sel.model)
          lastErrors.delete(key)
          verdicts.set(key, { provider: sel.provider, model: sel.model, ok: false, pred: 'selftest', pTarget: null, used: 0, at: Date.now() })
          log('SELFTEST-FAIL [' + scope + '] ' + sel.provider + '/' + sel.model)
          return send(200, { ok: true, value: snapshot(sessionId, explicit, scope) })
        }
        return send(400, { ok: false, error: 'unknown action' })
      },
    }), 'cache-alarm: verify-guard route')
  })

  // ③ 手打 /verify1214 仍可用（与按钮共用同一套状态）
  ctx.effect(() => {
    if (!ctx.commands || typeof ctx.commands.register !== 'function') return
    const off = ctx.commands.register({
      name: 'verify1214',
      description: '核验当前模型的数字指纹是否为 DeepSeek V4.1 Flash 1214（不是则停止后续生成）',
      // 宿主规则：composer 带着附图/文件提交斜杠命令时，未声明 input.attachments 的命令一律被拒
      //（toast「/verify1214 不接受附件，请先移除附件」）。本命令不消费附件，只声明接受以放行。
      input: { hint: '[--selftest-fail]', attachments: true },
      handler: async ({ agent, rawInput } = {}) => {
        const sid = agent?.id !== undefined ? String(agent.id) : undefined
        const sel = sessionSelection(sid)
        if (!sel) return { kind: 'error', text: '读不到当前模型：先让本会话发过一次请求，或在设置里选好默认模型再试。' }
        const scope = await scopeOf(sid)
        // 测试通道：/verify1214 --selftest-fail 直接标失败，用来验证「拦截」这一半而不花一次真探测。
        if (String(rawInput || '').trim() === '--selftest-fail') {
          const key = vkey(scope, sel.provider, sel.model)
          lastErrors.delete(key)
          verdicts.set(key, { provider: sel.provider, model: sel.model, ok: false, pred: 'selftest', pTarget: null, used: 0, at: Date.now() })
          log('SELFTEST-FAIL [' + scope + '] ' + sel.provider + '/' + sel.model)
          return { kind: 'error', text: '[自测] 已强制标记失败：' + sel.provider + '/' + sel.model + ' 的后续请求会被拦截。' }
        }
        if (runningScopes.has(vkey(scope, sel.provider, sel.model))) return { kind: 'error', text: '正在检测中，等这次结果出来再按。' }
        return runCheck(sel, scope)
      },
    })
    log('CMD-REG verify1214 input.attachments=true')
    return typeof off === 'function' ? off : undefined
  })
}

export const name = 'cache-alarm'
export const inject = ['commands']
export default { apply, inject, name }
