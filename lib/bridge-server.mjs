/**
 * 豆包 ↔ DSH 双向桥：本地 HTTP 服务（只监听 127.0.0.1）。
 *
 * 豆包在她自己的对话里跑一条 PowerShell 脚本，就能：
 *   GET  /sessions      看 DSH 有哪些会话（标题 + sessionId + 状态）
 *   POST /send          往选中的 DSH 会话里投一条消息（会唤醒那个会话的 agent）
 *
 * 反向（DSH → 豆包任意对话）由 index.js 里的 doubao_conversations / doubao_send 两个工具完成。
 *
 * 安全：只绑 127.0.0.1；带 token（首次自动生成，存 ~/.dsh/doubao-bridge/token.txt）。
 *
 * @module dsh-doubao-painter/bridge-server
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SEND_MJS = path.join(HERE, '..', 'tools', 'send.mjs')

export const DEFAULT_BRIDGE_PORT = 47890

/** 桥的数据目录：~/.dsh/doubao-bridge/ */
export function bridgeHome() {
  const dshHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  return path.join(dshHome, 'doubao-bridge')
}

/** 读/生成 token。 */
export function ensureBridgeToken() {
  const dir = bridgeHome()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'token.txt')
  try {
    const t = fs.readFileSync(file, 'utf8').trim()
    if (t) return t
  } catch { /* 还没有 */ }
  const t = crypto.randomBytes(24).toString('hex')
  fs.writeFileSync(file, t, 'utf8')
  return t
}

function bindingsFile() { return path.join(bridgeHome(), 'bindings.json') }
function logFile() { return path.join(bridgeHome(), 'messages.log') }

export function readBindings() {
  try { return JSON.parse(fs.readFileSync(bindingsFile(), 'utf8')) || {} } catch { return {} }
}
export function writeBindings(b) {
  try {
    fs.mkdirSync(bridgeHome(), { recursive: true })
    fs.writeFileSync(bindingsFile(), JSON.stringify(b, null, 2), 'utf8')
  } catch { /* ignore */ }
}
function appendLog(entry) {
  try {
    fs.mkdirSync(bridgeHome(), { recursive: true })
    fs.appendFileSync(logFile(), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch { /* ignore */ }
}

// ---------- /send 的图片附件（本地路径 → base64 image part） ----------
const IMG_MEDIA = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

export function imagePartFromPath(input) {
  const p = typeof input === 'string' ? input : (input && typeof input === 'object' ? (input.path || input.file || '') : '')
  if (!p) throw new Error('image path missing')
  const abs = path.resolve(String(p))
  const buf = fs.readFileSync(abs)
  if (!buf.length) throw new Error('image is empty: ' + abs)
  if (buf.length > 20 * 1024 * 1024) throw new Error('image too large (>20MB): ' + abs)
  let mediaType = IMG_MEDIA[path.extname(abs).toLowerCase()] || ''
  if (!mediaType) {
    if (buf[0] === 0x89 && buf[1] === 0x50) mediaType = 'image/png'
    else if (buf[0] === 0xff && buf[1] === 0xd8) mediaType = 'image/jpeg'
    else if (buf[0] === 0x47 && buf[1] === 0x49) mediaType = 'image/gif'
    else if (buf.slice(8, 12).toString() === 'WEBP') mediaType = 'image/webp'
    else throw new Error('unsupported image type: ' + abs)
  }
  const name = (input && typeof input === 'object' && input.name) ? String(input.name) : path.basename(abs)
  return { type: 'image', mediaType, data: buf.toString('base64'), name }
}

// ---------- /share : 授权共享某段会话记忆 ----------
const SHARE_TTL_MS = 15 * 60 * 1000

function sharesFile() { return path.join(bridgeHome(), 'shares.json') }
export function readShares() {
  try { return JSON.parse(fs.readFileSync(sharesFile(), 'utf8')) || {} } catch { return {} }
}
export function writeShares(s) {
  try {
    fs.mkdirSync(bridgeHome(), { recursive: true })
    fs.writeFileSync(sharesFile(), JSON.stringify(s, null, 2), 'utf8')
  } catch { /* ignore */ }
}

function textFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const out = []
  for (const b of blocks) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') out.push(b.text)
  }
  return out.join('\n').trim()
}

/** 只取 user/message 与 assistant/message 的 text 块（不要 reasoning / 工具调用的噪音）。 */
export function eventText(e) {
  if (!e) return null
  const t = e.type || ''
  if (t !== 'user/message' && t !== 'assistant/message') return null
  const d = e.data || {}
  const blocks = d.message?.content ?? d.content ?? null
  const text = textFromBlocks(blocks)
  if (!text) return null
  return { role: t === 'user/message' ? '用户' : '助手', text }
}

export function excerptFromEvents(records) {
  const parts = []
  for (const r of records || []) {
    const e = r.event || r
    const x = eventText(e)
    if (!x) continue
    parts.push(`[seq ${e.seq ?? '?'} · ${x.role}]\n${x.text}`)
  }
  return parts.join('\n\n')
}

/** 从 SessionSummary 里抠标题（projection hints 里的 title 可能是字符串或对象）。 */
function extractTitle(s) {
  if (!s) return ''
  if (typeof s.title === 'string' && s.title) return s.title
  const v = s.projections?.values?.title
  if (typeof v === 'string') return v
  if (v && typeof v === 'object') return String(v.title || v.text || v.value || '')
  return ''
}

/** 读 DSH 会话列表（用 sessionController.list + sessionQuery.readTitle 补标题）。 */
export async function listDshSessions(ctx) {
  const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
  if (!ctrl || typeof ctrl.list !== 'function') return []
  let res
  try {
    res = await ctrl.list({}, new AbortController().signal)
  } catch (e) {
    // 有些版本 signature 不带 signal；退一步再试
    res = await ctrl.list({})
  }
  const items = Array.isArray(res?.items) ? res.items : []
  let sq = null
  try { sq = ctx.get ? ctx.get('sessionQuery') : ctx.sessionQuery } catch { /* ignore */ }
  const out = []
  for (const it of items) {
    let title = extractTitle(it)
    if (!title && sq && typeof sq.readTitle === 'function') {
      try { title = (await sq.readTitle(it.sessionId))?.title || '' } catch { /* ignore */ }
    }
    out.push({
      sessionId: it.sessionId,
      title,
      running: Boolean(it.running),
      updatedAt: Number(it.updatedAt) || 0,
      cwd: it.cwd || '',
      blank: Boolean(it.blank),
    })
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return out
}

/** 把「标题或 sessionId」解析成唯一的会话。 */
export function resolveSession(sessions, to) {
  const q = String(to || '').trim()
  if (!q) return { error: 'missing-to' }
  if (/^session-/.test(q)) {
    const exact = sessions.find((s) => s.sessionId === q)
    if (exact) return { match: exact }
  }
  const exactTitle = sessions.filter((s) => s.title === q)
  if (exactTitle.length === 1) return { match: exactTitle[0] }
  const hits = sessions.filter((s) => s.title && s.title.includes(q))
  if (hits.length === 1) return { match: hits[0] }
  if (hits.length > 1) return { candidates: hits }
  return { error: 'no-match' }
}

/** 解析新会话的工作目录：显式参数 → 宿主注入目录 → 本机默认工作区 → 用户主目录。 */
export function resolveSessionCwd(body, ctx) {
  const requested = String(body?.cwd || body?.path || body?.workspacePath || '').trim()
  if (requested) return path.resolve(requested)

  try {
    const injected = ctx?.get ? ctx.get('workingDirectory') : ctx?.workingDirectory
    if (typeof injected === 'string' && injected.trim()) return path.resolve(injected)
  } catch { /* 可选服务不可用时走默认路径 */ }

  // 没给 cwd 时的默认：DSH 真正的默认工作区在 deepseek-harness\default-workspace
  // （不是 workspaces\default-workspace —— 那里没有这个目录）
  const dshRoot = path.join(os.homedir(), 'Documents', 'deepseek-harness')
  const defaultWs = path.join(dshRoot, 'default-workspace')
  if (fs.existsSync(defaultWs)) return defaultWs
  const miscWs = path.join(dshRoot, 'workspaces', '未分类')
  if (fs.existsSync(miscWs)) return miscWs
  return os.homedir()
}

/** 新建 DSH 会话；可选立即投递第一条消息并绑定豆包对话。 */
export async function createDshSession(ctx, { cwd, title = '', text = '', from = '', bind = false } = {}) {
  const ctrl = ctx?.get ? ctx.get('sessionController') : ctx?.sessionController
  if (!ctrl || typeof ctrl.create !== 'function') {
    throw new Error('sessionController.create unavailable')
  }

  const requestedSessionId = `session-${crypto.randomUUID()}`
  let workspaceId = ''
  let workspaceWarning = ''

  try {
    const workspaceController = ctx?.get ? ctx.get('workspaceController') : ctx?.workspaceController
    if (workspaceController && typeof workspaceController.create === 'function') {
      const workspace = await workspaceController.create({ path: cwd })
      workspaceId = String(
        workspace?.workspace?.workspaceId
        || workspace?.workspaceId
        || workspace?.id
        || '',
      )
    }
  } catch (error) {
    // 工作区登记失败时，sessionController 仍可按 cwd 建会话。
    workspaceWarning = String(error?.message || error).slice(0, 240)
  }

  const createRequest = workspaceId
    ? { sessionId: requestedSessionId, workspaceId }
    : { sessionId: requestedSessionId, cwd }
  const created = await ctrl.create(createRequest, new AbortController().signal)
  const sessionId = String(created?.sessionId || requestedSessionId)

  let promptAccepted = false
  let promptError = ''
  const message = String(text || '').trim()
  if (message) {
    try {
      const titleHint = title ? `建议会话主题：${title}\n` : ''
      const prefixed = `【豆包来信${from ? ' · 来自对话 ' + from : ''}】\n${titleHint}${message}`
      const promptResult = await ctrl.prompt({
        requestId: `doubao-${crypto.randomUUID()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prefixed }],
        clientTimeZone: 'Asia/Shanghai',
      }, new AbortController().signal)
      promptAccepted = Boolean(promptResult?.accepted)
      if (!promptAccepted) promptError = 'prompt-rejected'
    } catch (error) {
      promptError = String(error?.message || error).slice(0, 320)
    }
  }

  if (bind && from) {
    try {
      const bindings = readBindings()
      bindings[sessionId] = {
        conversation: String(from),
        title: String(title || ''),
        cwd,
        at: new Date().toISOString(),
      }
      writeBindings(bindings)
    } catch { /* 绑定失败不影响已创建会话 */ }
  }

  return {
    sessionId,
    title: String(title || ''),
    cwd,
    workspaceId,
    workspaceWarning,
    promptAccepted,
    promptError,
    bound: Boolean(bind && from),
  }
}

/** 跑 tools/send.mjs（列豆包对话 / 发消息），stdout 是 JSON。 */
export function runSendCli(runtime, args, timeoutMs = 40000) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [SEND_MJS, ...args], { env: runtime.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) { finish({ ok: false, error: String(e?.message || e) }); return }
    const out = []; const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    const t = setTimeout(() => { try { child.kill() } catch {} ; finish({ ok: false, error: '豆包 CLI 超时' }) }, timeoutMs)
    child.on('close', () => {
      clearTimeout(t)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      try { finish(JSON.parse(stdout.slice(stdout.indexOf('{')))) }
      catch { finish({ ok: false, error: (stderr || stdout || '无输出').slice(0, 800) }) }
    })
    child.on('error', (e) => { clearTimeout(t); finish({ ok: false, error: String(e?.message || e) }) })
  })
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks = []
    req.on('data', (c) => {
      n += c.length
      if (n > limit) { reject(new Error('body too large')); try { req.destroy() } catch {} }
      else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 启动桥服务。
 * @param {{ctx:any, config:any, runtime:{file:string,env:object}, log?:(...a:any[])=>void}} deps
 * @returns {{ server: import('node:http').Server, port: number, token: string, close: ()=>void }}
 */
export function createBridgeServer({ ctx, config, runtime, log = console.error }) {
  const port = Number(config.bridgePort) > 0 ? Number(config.bridgePort) : DEFAULT_BRIDGE_PORT
  const token = ensureBridgeToken()
  const requireBinding = Boolean(config.bridgeRequireBinding)

  const server = http.createServer(async (req, res) => {
    let u
    try { u = new URL(req.url || '/', 'http://127.0.0.1') } catch { return sendJson(res, 400, { ok: false, error: 'bad-url' }) }
    const route = u.pathname

    if (route === '/health') {
      return sendJson(res, 200, { ok: true, service: 'dsh-doubao-bridge', time: new Date().toISOString(), requireBinding })
    }

    // 认证：Authorization: Bearer <token> 或 ?token=<token>
    const auth = String(req.headers['authorization'] || '')
    const authed = auth === 'Bearer ' + token || u.searchParams.get('token') === token
    if (!authed) return sendJson(res, 401, { ok: false, error: 'unauthorized' })

    try {
      if (req.method === 'GET' && route === '/sessions') {
        const sessions = await listDshSessions(ctx)
        return sendJson(res, 200, {
          ok: true,
          count: sessions.length,
          current: process.env.DSH_SESSION_ID || '',
          sessions: sessions.slice(0, 120),
        })
      }

      if (req.method === 'GET' && route === '/bindings') {
        return sendJson(res, 200, { ok: true, bindings: readBindings() })
      }

      if (req.method === 'GET' && route === '/state') {
        const sid = u.searchParams.get('sessionId') || ''
        const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
        if (!ctrl) return sendJson(res, 500, { ok: false, error: 'no-session-controller' })
        const st = await ctrl.state({ sessionId: sid }, new AbortController().signal)
        return sendJson(res, 200, { ok: true, state: st })
      }

      // 看某个会话最后几条事件（调试用，也方便豆包确认 DSH 有没有回话）
      if (req.method === 'GET' && route === '/tail') {
        const sid = u.searchParams.get('sessionId') || ''
        const n = Math.max(1, Math.min(20, Number(u.searchParams.get('n')) || 6))
        const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
        const page = await ctrl.events({ address: { kind: 'session', sessionId: sid }, maxMessages: n }, new AbortController().signal)
        const recs = (page?.records || []).slice(-n).map((r) => {
          const e = r.event || r
          let text = ''
          try {
            if (e?.data?.message?.content) text = JSON.stringify(e.data.message.content).slice(0, 500)
            else if (e?.data?.content) text = JSON.stringify(e.data.content).slice(0, 500)
            else text = JSON.stringify(e?.data ?? null).slice(0, 500)
          } catch { text = '' }
          return { type: e?.type || '', seq: e?.seq ?? null, text }
        })
        return sendJson(res, 200, { ok: true, cursor: page?.cursor ?? null, hasMore: page?.hasMore ?? false, records: recs })
      }

      if (req.method === 'GET' && route === '/conversations') {
        const r = await runSendCli(runtime, ['--list', '--json'])
        return sendJson(res, r?.ok ? 200 : 502, r)
      }

      if (req.method === 'POST' && route === '/bind') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const sessions = await listDshSessions(ctx)
        const m = resolveSession(sessions, body.to || body.sessionId || body.session)
        if (m.error) return sendJson(res, 404, { ok: false, error: m.error, hint: '先 GET /sessions 看可选会话' })
        if (!m.match) return sendJson(res, 409, { ok: false, error: 'ambiguous', candidates: m.candidates.map((s) => ({ sessionId: s.sessionId, title: s.title })) })
        const conv = String(body.conversation || body.from || '').trim()
        if (!conv) return sendJson(res, 400, { ok: false, error: 'missing-conversation' })
        const b = readBindings()
        b[m.match.sessionId] = { conversation: conv, title: m.match.title || '', at: new Date().toISOString() }
        writeBindings(b)
        appendLog({ type: 'bind', sessionId: m.match.sessionId, conversation: conv })
        return sendJson(res, 200, { ok: true, sessionId: m.match.sessionId, title: m.match.title, conversation: conv })
      }

      if (req.method === 'POST' && route === '/sessions/new') {
        const raw = await readBody(req)
        let body
        try { body = JSON.parse(raw || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }) }

        const text = String(body.text || '').trim()
        if (text.length > 8000) return sendJson(res, 400, { ok: false, error: 'text-too-long' })

        const cwd = resolveSessionCwd(body, ctx)
        try { fs.mkdirSync(cwd, { recursive: true }) } catch { /* 路径已存在或宿主服务自行创建时可忽略 */ }

        const result = await createDshSession(ctx, {
          cwd,
          title: String(body.title || '').slice(0, 200),
          text,
          from: String(body.from || '').trim(),
          bind: Boolean(body.bind),
        })
        appendLog({
          type: 'create',
          ok: true,
          sessionId: result.sessionId,
          cwd,
          from: String(body.from || ''),
          promptAccepted: result.promptAccepted,
        })
        log(`[doubao-bridge] 豆包创建 DSH 会话 ${result.sessionId} (cwd=${cwd})`)
        return sendJson(res, 200, { ok: true, created: true, ...result })
      }

      if (req.method === 'POST' && route === '/send') {
        const raw = await readBody(req)
        let body
        try { body = JSON.parse(raw || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }) }
        const text = String(body.text || '').trim()
        if (text.length > 8000) return sendJson(res, 400, { ok: false, error: 'text-too-long' })
        const imageInputs = Array.isArray(body.images) ? body.images : (Array.isArray(body.imagePaths) ? body.imagePaths : [])
        if (!text && !imageInputs.length) return sendJson(res, 400, { ok: false, error: 'empty-text' })

        const sessions = await listDshSessions(ctx)
        const m = resolveSession(sessions, body.to || body.sessionId || body.session)
        if (m.error === 'missing-to' || m.error === 'no-match') {
          return sendJson(res, 404, {
            ok: false, error: m.error,
            hint: '用 GET /sessions 看有哪些 DSH 会话可选（可以是标题片段）',
            sessions: sessions.slice(0, 40).map((s) => ({ sessionId: s.sessionId, title: s.title, running: s.running })),
          })
        }
        if (!m.match) return sendJson(res, 409, {
          ok: false, error: 'ambiguous',
          hint: '有多个会话匹配，换一个更具体的标题，或直接用 sessionId',
          candidates: m.candidates.map((s) => ({ sessionId: s.sessionId, title: s.title, running: s.running })),
        })
        const target = m.match

        // 可选的门禁：只有绑定了这个豆包对话的 DSH 会话才能收她的主动消息
        if (requireBinding) {
          const from = String(body.from || '').trim()
          const b = readBindings()[target.sessionId]
          if (!from || !b || String(b.conversation) !== from) {
            return sendJson(res, 403, {
              ok: false, error: 'not-bound',
              hint: '这个会话没有绑定到你的对话；先用 POST /bind {to, conversation} 绑定',
            })
          }
        }

        const from = String(body.from || '').trim()
        // 约定（2026-12-24）：默认 steer —— 目标会话 running 时注入当前回合；
        // steer 被拒 / 不可用（含 session/steer-unavailable）时自动退回 queue 重试一次。
        // 显式传 mode:'queue' 才一开始就排队。
        const requestedMode = body.mode === 'queue' ? 'queue' : 'steer'
        const textWithPrefix = `【豆包来信${from ? ' · 来自对话 ' + from : ''}】\n${text}`
        const content = []
        if (text) content.push({ type: 'text', text: textWithPrefix })
        try {
          for (const im of imageInputs) content.push(imagePartFromPath(im))
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: 'bad-image: ' + String(e?.message || e).slice(0, 300) })
        }
        if (!content.some((p) => p.type === 'text')) {
          content.unshift({ type: 'text', text: `【豆包来信${from ? ' · 来自对话 ' + from : ''}】` })
        }
        const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
        if (!ctrl || typeof ctrl.prompt !== 'function') return sendJson(res, 500, { ok: false, error: 'no-session-controller' })
        const request = {
          requestId: 'doubao-' + crypto.randomUUID(),
          sessionId: target.sessionId,
          mode: requestedMode,
          content,
          clientTimeZone: 'Asia/Shanghai',
        }
        let accepted = false
        let errMsg = ''
        let errStack = ''
        let usedMode = requestedMode
        let fellBack = false
        try {
          const r = await ctrl.prompt(request, new AbortController().signal)
          accepted = Boolean(r?.accepted)
        } catch (e) {
          errMsg = String(e?.message || e).slice(0, 500)
          errStack = String(e?.stack || '').slice(0, 1500)
        }
        if (!accepted && requestedMode === 'steer') {
          // steer 不可用（会话空闲 / 回合收尾）→ 自动退回 queue 重试一次
          try {
            const r2 = await ctrl.prompt({ ...request, requestId: 'doubao-' + crypto.randomUUID(), mode: 'queue' }, new AbortController().signal)
            if (r2?.accepted) { accepted = true; usedMode = 'queue'; fellBack = true }
          } catch (e2) {
            errMsg = String(e2?.message || e2).slice(0, 500)
            errStack = String(e2?.stack || '').slice(0, 1500)
          }
        }
        appendLog({ type: 'send', ok: accepted, sessionId: target.sessionId, sessionTitle: target.title, from, mode: usedMode, requestedMode, fellBack: fellBack || undefined, images: imageInputs.length, chars: text.length, error: errMsg || undefined })
        if (!accepted) return sendJson(res, 500, { ok: false, error: errMsg || 'prompt-rejected', stack: errStack || undefined })
        log(`[doubao-bridge] 豆包 → DSH 会话 ${target.title || target.sessionId} (${text.length} 字, ${usedMode}${fellBack ? ' ← steer 回退' : ''}${imageInputs.length ? ', ' + imageInputs.length + ' 图' : ''})`)
        return sendJson(res, 200, { ok: true, delivered: true, sessionId: target.sessionId, title: target.title, mode: usedMode, requestedMode, fellBack, images: imageInputs.length })
      }

      // ---------- /share : 授权共享某段会话记忆 ----------
      if (req.method === 'POST' && route === '/share/preview') {
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }) }
        let sid = String(body.sessionId || '').trim()
        if (!sid) return sendJson(res, 400, { ok: false, error: 'missing-sessionId' })
        const sessions = await listDshSessions(ctx)
        if (!/^session-/.test(sid)) {
          const mm = resolveSession(sessions, sid)
          if (mm.match) sid = mm.match.sessionId
          else return sendJson(res, 404, { ok: false, error: 'no-match' })
        }
        const meta = sessions.find((s) => s.sessionId === sid) || {}
        const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
        if (!ctrl || typeof ctrl.events !== 'function') return sendJson(res, 500, { ok: false, error: 'no-session-controller' })
        const page = await ctrl.events({ address: { kind: 'session', sessionId: sid }, maxMessages: 500 }, new AbortController().signal)
        let recs = (page?.records || []).map((r) => r.event || r)
        const fromSeqN = Number(body.fromSeq)
        const toSeqN = Number(body.toSeq)
        const hasFrom = Number.isFinite(fromSeqN) && fromSeqN > 0
        const hasTo = Number.isFinite(toSeqN) && toSeqN > 0
        if (hasFrom || hasTo) {
          recs = recs.filter((e) => (!hasFrom || (e.seq ?? 0) >= fromSeqN) && (!hasTo || (e.seq ?? 0) <= toSeqN))
        }
        let picked = recs.filter((e) => eventText(e))
        if (!hasFrom && !hasTo) {
          const n = Math.max(1, Math.min(30, Number(body.n) || 6))
          picked = picked.slice(-n)
        }
        const excerpt0 = excerptFromEvents(picked)
        if (!excerpt0) return sendJson(res, 404, { ok: false, error: 'no-text-in-range', hint: '这个会话 / 这个 seq 范围里没有文本消息' })
        const maxChars = Math.max(500, Math.min(12000, Number(body.maxChars) || 6000))
        let excerptText = excerpt0
        let truncated = false
        if (excerptText.length > maxChars) { excerptText = excerptText.slice(0, maxChars) + '\n…（已截断）'; truncated = true }
        const shareId = 'share-' + crypto.randomUUID().slice(0, 8)
        const seqs = picked.map((e) => e.seq).filter((s) => typeof s === 'number')
        const shares = readShares()
        shares[shareId] = {
          id: shareId,
          sessionId: sid,
          sessionTitle: meta.title || '',
          fromSeq: seqs.length ? Math.min(...seqs) : null,
          toSeq: seqs.length ? Math.max(...seqs) : null,
          chars: excerptText.length,
          digest: crypto.createHash('sha256').update(excerptText).digest('hex').slice(0, 16),
          excerpt: excerptText,
          truncated,
          target: String(body.to || body.target || '').trim(),
          state: 'preview',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + SHARE_TTL_MS).toISOString(),
        }
        writeShares(shares)
        appendLog({ type: 'share-preview', shareId, sessionId: sid, chars: excerptText.length })
        return sendJson(res, 200, {
          ok: true, shareId, state: 'preview', sessionId: sid, sessionTitle: meta.title || '',
          fromSeq: shares[shareId].fromSeq, toSeq: shares[shareId].toSeq,
          chars: excerptText.length, truncated, expiresAt: shares[shareId].expiresAt, excerpt: excerptText,
        })
      }

      if (req.method === 'POST' && route === '/share/approve') {
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }) }
        const shareId = String(body.shareId || '')
        const shares = readShares()
        const sh = shares[shareId]
        if (!sh) return sendJson(res, 404, { ok: false, error: 'no-such-share' })
        if (Date.parse(sh.expiresAt) < Date.now()) return sendJson(res, 410, { ok: false, error: 'expired' })
        if (sh.state === 'preview') {
          sh.state = 'approved'
          sh.approvedAt = new Date().toISOString()
          writeShares(shares)
          appendLog({ type: 'share-approve', shareId, sessionId: sh.sessionId })
        }
        return sendJson(res, 200, { ok: true, shareId, state: sh.state, approvedAt: sh.approvedAt || null })
      }

      if (req.method === 'POST' && route === '/share/send') {
        let body
        try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'bad-json' }) }
        const shareId = String(body.shareId || '')
        const shares = readShares()
        const sh = shares[shareId]
        if (!sh) return sendJson(res, 404, { ok: false, error: 'no-such-share' })
        if (Date.parse(sh.expiresAt) < Date.now()) return sendJson(res, 410, { ok: false, error: 'expired', hint: '预览过期了，重新 preview' })
        if (sh.state !== 'approved' && sh.state !== 'sent') {
          return sendJson(res, 403, { ok: false, error: 'not-approved', hint: '先给用户看预览，用户同意后 POST /share/approve 再 send' })
        }
        const to = String(body.to || sh.target || '').trim()
        if (!to) return sendJson(res, 400, { ok: false, error: 'missing-target', hint: '给 to（豆包对话 id 或 DSH sessionId/标题）' })
        const sharedText = `【授权共享 · 来自 DSH 会话「${sh.sessionTitle || sh.sessionId}」seq ${sh.fromSeq ?? '?'}–${sh.toSeq ?? '?'} · 已获用户授权】\n${sh.excerpt}`

        if (/^\d+$/.test(to)) {
          const r = await runSendCli(runtime, ['--id', to, '--text', sharedText, '--json'], 60000)
          if (!r?.ok) return sendJson(res, 502, { ok: false, error: 'doubao-send-failed', detail: r })
          sh.sentVia = 'doubao'
          sh.sentTo = to
        } else {
          // DSH 会话：sessionId 或标题
          let sid = to
          const sessions = await listDshSessions(ctx)
          if (!/^session-/.test(sid)) {
            const mm = resolveSession(sessions, sid)
            if (mm.match) sid = mm.match.sessionId
            else return sendJson(res, 404, { ok: false, error: 'no-match' })
          }
          const targetRunning = Boolean(sessions.find((s) => s.sessionId === sid)?.running)
          const ctrl = ctx.get ? ctx.get('sessionController') : ctx.sessionController
          if (!ctrl || typeof ctrl.prompt !== 'function') return sendJson(res, 500, { ok: false, error: 'no-session-controller' })
          // 按目标是否 running 选 steer/queue；steer 失败自动回退 queue 一次
          const shareMode = targetRunning ? 'steer' : 'queue'
          const shareReq = {
            requestId: 'doubao-share-' + crypto.randomUUID(),
            sessionId: sid,
            mode: shareMode,
            content: [{ type: 'text', text: sharedText }],
            clientTimeZone: 'Asia/Shanghai',
          }
          try {
            await ctrl.prompt(shareReq, new AbortController().signal)
          } catch (e) {
            if (shareMode === 'steer') {
              try {
                await ctrl.prompt({ ...shareReq, requestId: 'doubao-share-' + crypto.randomUUID(), mode: 'queue' }, new AbortController().signal)
              } catch (e2) {
                return sendJson(res, 500, { ok: false, error: 'prompt-failed: ' + String(e2?.message || e2).slice(0, 300) })
              }
            } else {
              return sendJson(res, 500, { ok: false, error: 'prompt-failed: ' + String(e?.message || e).slice(0, 300) })
            }
          }
          sh.sentVia = 'dsh'
          sh.sentTo = sid
          sh.deliveredMode = shareMode
        }
        sh.state = 'sent'
        sh.sentAt = new Date().toISOString()
        delete sh.excerpt
        writeShares(shares)
        appendLog({ type: 'share-send', shareId, sessionId: sh.sessionId, to, via: sh.sentVia })
        return sendJson(res, 200, { ok: true, shareId, state: 'sent', sentTo: sh.sentTo, via: sh.sentVia })
      }

      if (req.method === 'GET' && route === '/shares') {
        const shares = Object.values(readShares()).map((s) => { const { excerpt, ...rest } = s; return rest })
        return sendJson(res, 200, { ok: true, count: shares.length, shares })
      }

      return sendJson(res, 404, { ok: false, error: 'not-found', routes: ['GET /health', 'GET /sessions', 'POST /sessions/new', 'POST /send', 'GET /conversations', 'POST /bind', 'GET /bindings', 'POST /share/preview', 'POST /share/approve', 'POST /share/send', 'GET /shares'] })
    } catch (e) {
      log('[doubao-bridge] error: ' + (e?.stack || e))
      return sendJson(res, 500, { ok: false, error: String(e?.message || e).slice(0, 500) })
    }
  })

  let listenRetry = 0
  server.on('error', (e) => {
    // HMR 重载时旧 server 的监听套接字可能还没放干净 → EADDRINUSE；等一会儿重试几次
    if (e?.code === 'EADDRINUSE' && listenRetry < 20) {
      listenRetry += 1
      setTimeout(() => {
        try { server.listen(port, '127.0.0.1') } catch { /* 下一次 error 事件继续重试 */ }
      }, 500)
      return
    }
    try { log('[doubao-bridge] ' + (e?.message || e)) } catch {}
  })
  server.listen(port, '127.0.0.1')

  return {
    server, port, token,
    close() {
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      try { server.close() } catch { /* ignore */ }
    },
  }
}
