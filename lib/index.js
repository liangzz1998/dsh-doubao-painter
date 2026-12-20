/**
 * dsh-doubao-painter —— 让 DSH 里的 agent 把生图任务交给本机「豆包」客户端。
 *
 * 做法：不碰豆包的私有接口，也不装一堆逆向依赖；用 Electron 自带的
 * Chrome DevTools Protocol（--remote-debugging-port）驱动豆包聊天界面，
 * 把提示词打进去、等图出来、把 CDN 上的「原图版本」下载下来。
 *
 * 水印：豆包同一张图在 CDN 有多个变体，`cgen` 版本实测无水印且是 2848×1600
 * 的高清原图（缩略图 `cthumb` 才烧了水印）。所以这里天然不产生去水印成本。
 *
 * 架构：插件只是薄壳。真正干活的是 tools/paint.mjs（独立 node 子进程）——
 * 这样不会被 Electron 主进程的 Node 能力限制，也不会卡住主进程。
 *
 * @module dsh-doubao-painter
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'
import { createBridgeServer, runSendCli, bridgeHome, readBindings, writeBindings, DEFAULT_BRIDGE_PORT } from './bridge-server.mjs'

export const name = 'dsh-doubao-painter'

/** 需要 DSH 的工具注册表与会话工作目录。 */
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAINT_MJS = path.join(HERE, '..', 'tools', 'paint.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9225,
  appExe: 'D:\\Doubao\\app\\Doubao.exe',
  timeoutMs: 180000,
  /** 每个任务开一个新对话，避免污染用户正在聊的会话 */
  newChatPerTask: true,
  /** 输出子目录名（相对会话工作区） */
  outSubdir: 'doubao-images',
  /** 豆包侧边栏里的项目（分类文件夹）：DSH 的对话都塞这里，不和用户的混在一起 */
  projectName: '',   // 默认空 = 不归档（单会话出图，不会乱）
  /** 复用同一个固定会话（默认 true）：所有出图都在一个对话里，不会把列表堆满 */
  reuseSession: true,
  /** 双向桥：本地 HTTP 服务（只绑 127.0.0.1），让豆包能看/发 DSH 会话 */
  bridgeEnabled: true,
  bridgePort: DEFAULT_BRIDGE_PORT,
  /** 门禁：true = 只有绑定了豆包对话的 DSH 会话才能收她的主动消息（默认关） */
  bridgeRequireBinding: false,
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    appExe: typeof c.appExe === 'string' && c.appExe.trim() ? c.appExe.trim() : DEFAULTS.appExe,
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    newChatPerTask: c.newChatPerTask === undefined ? DEFAULTS.newChatPerTask : Boolean(c.newChatPerTask),
    outSubdir: typeof c.outSubdir === 'string' && c.outSubdir.trim() ? c.outSubdir.trim() : DEFAULTS.outSubdir,
    projectName: typeof c.projectName === 'string' ? c.projectName.trim() : DEFAULTS.projectName,
    reuseSession: c.reuseSession === undefined ? DEFAULTS.reuseSession : Boolean(c.reuseSession),
    bridgeEnabled: c.bridgeEnabled === undefined ? DEFAULTS.bridgeEnabled : Boolean(c.bridgeEnabled),
    bridgePort: num(c.bridgePort, DEFAULTS.bridgePort),
    bridgeRequireBinding: c.bridgeRequireBinding === undefined ? DEFAULTS.bridgeRequireBinding : Boolean(c.bridgeRequireBinding),
  }
}

/**
 * 跑一次 tools/paint.mjs 子进程，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload
 * @param {{signal?: AbortSignal, timeoutMs: number}} opts
 */
function runPaint(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [PAINT_MJS, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: `豆包生成超时（>${Math.round(opts.timeoutMs / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      // 脚本约定：stdout 最后一个 JSON 对象就是结果
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        const j = JSON.parse(jsonText)
        finish(j)
      } catch {
        finish({ ok: false, error: (stderr || stdout || '生成失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

const PAINT_DESCRIPTION = [
  '把生图/P图任务交给本机的「豆包」桌面客户端执行，返回无水印高清原图的本地路径。',
  '适用：用户要画图、生成插画/海报/头像/壁纸、按描述改图、换风格、换背景、加元素等。',
  '豆包（Seedream 底座）中文文字与画面质感强，这类活优先用它，不要自己用代码画图。',
  '文生图：只给 prompt。图生图/P图：再给 ref_images（本地图片的绝对路径数组）。',
  '返回后可用 read_image 工具把图展示给用户；需要交付到工作区时把文件复制过去。',
].join('\n')

const PAINT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '生图描述。写清主体、风格、构图、光线、比例、图上要出现的文字（中文文字要逐字写准）。',
    },
    prompts: {
      type: 'array',
      items: { type: 'string' },
      description: '批量模式：一次给多个描述（2~6 个），在同一个对话里排队跑完、最后归档一次。给了它就不用给 prompt。同批主题越接近越好（同一角色系列反而更稳）。',
    },
    ref_images: {
      type: 'array',
      items: { type: 'string' },
      description: '参考图的本地绝对路径（可选，图生图/P图时用；可以多张）',
    },
    out_dir: {
      type: 'string',
      description: '输出目录（绝对路径，可选）。默认是当前会话工作区下的 doubao-images/',
    },
    timeout_ms: {
      type: 'number',
      description: '单张等待超时毫秒数（可选，默认 180000）',
    },
  },
  additionalProperties: false,
}

const PAINT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      files: { type: 'array', items: { type: 'string' }, description: '生成图片的本地绝对路径' },
      urls: { type: 'array', items: { type: 'string' }, description: '豆包 CDN 上的原图地址（有时效）' },
      seconds: { type: 'number', description: '耗时（秒）' },
      batch: {
        type: 'array',
        description: '批量模式的分条结果',
        items: {
          type: 'object',
          properties: {
            index: { type: 'number' },
            prompt: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            error: { type: 'string' },
          },
        },
      },
    },
    required: ['files'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const lines = []
    if (Array.isArray(value.batch) && value.batch.length) {
      lines.push(`豆包批量出图完成（${value.seconds.toFixed(1)}s，${value.batch.length} 条）：`)
      for (const b of value.batch) {
        if (b.error) lines.push(`  #${b.index + 1} ❌ ${b.error}`)
        else lines.push(`  #${b.index + 1} ${b.files.join(', ')}`)
      }
      if (!value.files.length) lines.push('（没有任何一张成功）')
    } else if (value.files.length) {
      lines.push(`豆包出图完成（${value.seconds.toFixed(1)}s）：`)
      for (const f of value.files) lines.push('  ' + f)
    } else {
      lines.push('豆包没有返回图片')
    }
    return [{ type: 'text', text: lines.join('\n') }]
  },
}

const STATUS_DESCRIPTION = [
  '检查本机豆包客户端是否处于「可被驱动」状态：CDP 调试端口是否在跑、是否已登录聊天页。',
  '生图报错时先用它排障。',
].join('\n')

/**
 * 插件入口。
 * @param {object} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtime
  try {
    runtime = resolveRuntime(process.env.DSH_HOME)
  } catch (e) {
    console.error('[dsh-doubao-painter] ' + (e?.message || e))
    return
  }

  ctx.tools.register({
    name: 'doubao_paint',
    description: PAINT_DESCRIPTION,
    parameters: PAINT_PARAMETERS,
    output: PAINT_OUTPUT,
    async execute(args, exec) {
      const batchPrompts = Array.isArray(args.prompts)
        ? args.prompts.map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      const prompt = String(args.prompt ?? '').trim()
      if (!batchPrompts.length && !prompt) throw new Error('prompt / prompts 至少要给一个')

      const refImages = Array.isArray(args.ref_images) ? args.ref_images.filter((p) => typeof p === 'string' && p.trim()) : []
      for (const p of refImages) {
        if (!path.isAbsolute(p)) throw new Error(`ref_images 必须是绝对路径：${p}`)
        if (!fs.existsSync(p)) throw new Error(`参考图不存在：${p}`)
      }

      let outDir = args.out_dir
      if (!outDir) {
        const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        outDir = path.join(cwd, config.outSubdir)
      }
      if (!path.isAbsolute(outDir)) throw new Error(`out_dir 必须是绝对路径：${outDir}`)

      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const isBatch = batchPrompts.length > 1
      const result = await runPaint(runtime, {
        // 批量模式：一个对话连投多张，最后归档一次
        ...(isBatch ? { prompts: batchPrompts } : { prompt }),
        refImages,
        outDir,
        newChat: config.newChatPerTask,
        timeoutMs,
        cdpPort: config.cdpPort,
        appExe: config.appExe,
        projectName: config.projectName,
        reuseSession: config.reuseSession,
        // 批量时总超时按张数放宽
        batchTimeoutMs: isBatch ? timeoutMs * batchPrompts.length + 60000 : undefined,
      }, { signal: exec.signal, timeoutMs: isBatch ? timeoutMs * batchPrompts.length + 120000 : timeoutMs })

      if (!result?.ok) throw new Error(result?.error || '豆包生成失败（无返回）')
      if (isBatch) {
        const items = Array.isArray(result.items) ? result.items : []
        const files = items.flatMap((it) => Array.isArray(it.files) ? it.files : [])
        return {
          files,
          urls: [],
          seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
          batch: items.map((it) => ({
            index: Number(it.index) || 0,
            prompt: String(it.prompt || ''),
            files: Array.isArray(it.files) ? it.files : [],
            error: it.error ? String(it.error) : '',
          })),
        }
      }
      return {
        files: Array.isArray(result.files) ? result.files : [],
        urls: Array.isArray(result.urls) ? result.urls : [],
        seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_status',
    description: STATUS_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          cdpAlive: { type: 'boolean' },
          port: { type: 'number' },
          appExe: { type: 'string' },
          appExeExists: { type: 'boolean' },
          chatPageFound: { type: 'boolean' },
          loggedIn: { type: 'boolean' },
          hint: { type: 'string' },
        },
        required: ['cdpAlive'],
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: 'text', text: v.hint || (v.cdpAlive ? '豆包在线' : '豆包离线') }],
    },
    async execute() {
      const alive = await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`).then((r) => r.ok).catch(() => false)
      const appExeExists = fs.existsSync(config.appExe)
      const result = { cdpAlive: alive, port: config.cdpPort, appExe: config.appExe, appExeExists, chatPageFound: false, loggedIn: false, hint: '' }
      if (!alive) {
        result.hint = appExeExists
          ? `豆包没有带调试端口运行。第一次调用 doubao_paint 会自动用 --remote-debugging-port=${config.cdpPort} 拉起它（如果豆包已经在运行但没有该端口，需要先完全退出豆包）。`
          : `找不到豆包主程序：${config.appExe}（请在插件配置 appExe 里改成实际路径）`
        return result
      }
      try {
        const list = await fetch(`http://127.0.0.1:${config.cdpPort}/json/list`).then((r) => r.json())
        const chat = list.find((t) => (t.url || '').includes('doubao-chat/chat'))
        result.chatPageFound = Boolean(chat)
        result.hint = chat ? '豆包在线，可以生图' : 'CDP 在线但没找到聊天页，请确认豆包停在上次的主界面'
      } catch (e) {
        result.hint = 'CDP 在跑但读取页面列表失败：' + (e?.message || e)
      }
      return result
    },
  })

  // ---------- 双向：DSH → 豆包（自由选对话 / 发消息） ----------

  ctx.tools.register({
    name: 'doubao_conversations',
    description: '列出豆包客户端里全部对话（id + 标题 + 是否当前）。配合 doubao_send 可自由选择给豆包的哪个对话发消息。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          conversations: {
            type: 'array',
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, title: { type: 'string' }, current: { type: 'boolean' } },
              required: ['id', 'title'],
            },
          },
        },
        required: ['conversations'],
        additionalProperties: false,
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.conversations.length
          ? v.conversations.map((c) => `${c.current ? '*' : ' '} ${c.id}  ${c.title}`).join('\n')
          : '豆包里没有对话',
      }],
    },
    async execute() {
      const r = await runSendCli(runtime, ['--list', '--json'])
      if (!r?.ok) throw new Error(r?.error || '列豆包对话失败')
      return { conversations: (r.conversations || []).map((c) => ({ id: String(c.id), title: String(c.title || ''), current: Boolean(c.current) })) }
    },
  })

  ctx.tools.register({
    name: 'doubao_send',
    description: '给豆包客户端里的某个对话发一条消息（自由选择：conversation 给对话 id 或标题片段）。会在那个豆包对话里出现一条用户消息，她就看到了。',
    parameters: {
      type: 'object',
      properties: {
        conversation: { type: 'string', description: '豆包对话的 id（纯数字）或标题片段（如「shopee」）' },
        text: { type: 'string', description: '要发给豆包的话' },
      },
      required: ['conversation', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          conversationId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['ok', 'conversationId'],
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `已发送给豆包对话 ${v.title || v.conversationId}` : '发送失败' }],
    },
    async execute(args, exec) {
      const conversation = String(args.conversation ?? '').trim()
      const text = String(args.text ?? '').trim()
      if (!conversation || !text) throw new Error('conversation 和 text 都要给')
      const isId = /^\d+$/.test(conversation)
      const r = await runSendCli(runtime, isId
        ? ['--id', conversation, '--text', text, '--json']
        : ['--match', conversation, '--text', text, '--json'])
      if (!r?.ok) {
        if (r?.error === 'ambiguous' && Array.isArray(r.candidates)) {
          throw new Error('有多个豆包对话匹配「' + conversation + '」：' + r.candidates.map((c) => c.title + ' (' + c.id + ')').join('、') + '。请给 id 或更完整的标题')
        }
        throw new Error(r?.error || '发送到豆包失败')
      }
      // 顺手记一条绑定：这个 DSH 会话 ↔ 那个豆包对话
      try {
        const sid = exec?.agent?.id
        if (sid) {
          const b = readBindings()
          b[sid] = { conversation: String(r.id || conversation), title: String(r.title || ''), at: new Date().toISOString() }
          writeBindings(b)
        }
      } catch { /* 绑定失败不影响发送 */ }
      return { ok: true, conversationId: String(r.id || conversation), title: String(r.title || '') }
    },
  })

  // ---------- 双向桥：本地 HTTP 服务（豆包 → DSH） ----------

  if (config.bridgeEnabled) {
    try {
      const bridge = createBridgeServer({ ctx, config, runtime })
      if (typeof ctx.effect === 'function') ctx.effect(() => () => bridge.close())
      console.error(`[doubao-bridge] HTTP 桥已启动：http://127.0.0.1:${bridge.port}（token 在 ~/.dsh/doubao-bridge/token.txt）`)
    } catch (e) {
      console.error('[doubao-bridge] 启动失败：' + (e?.message || e))
    }
  }
}

export default { name, inject, apply }
