#!/usr/bin/env node
/**
 * 豆包对话 · 列表 / 发消息（给 DSH 的 doubao_conversations / doubao_send 工具用）
 *
 * 用法：
 *   node tools/send.mjs --list [--json]
 *   node tools/send.mjs --id <conversationId> --text "..." [--json]
 *   node tools/send.mjs --match "标题关键词" --text "..." [--json]
 *
 * 与 paint.mjs 的区别：这里不生成图片，只是往豆包某个已有对话里发一句消息。
 */
import { DoubaoBridge, DEFAULT_APP_EXE, DEFAULT_CDP_PORT } from '../lib/bridge.mjs'

const argv = process.argv.slice(2)
const opts = { list: false, id: '', match: '', text: '', json: false, cdp: DEFAULT_CDP_PORT, exe: DEFAULT_APP_EXE }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--list': opts.list = true; break
    case '--id': opts.id = argv[++i] || ''; break
    case '--match': opts.match = argv[++i] || ''; break
    case '--text': opts.text = argv[++i] || ''; break
    case '--json': opts.json = true; break
    case '--cdp': opts.cdp = Number(argv[++i]); break
    case '--exe': opts.exe = argv[++i]; break
    case '-h': case '--help':
      console.log('用法: node tools/send.mjs --list [--json]')
      console.log('      node tools/send.mjs --id <id> --text "..." [--json]')
      process.exit(0)
    default:
      if (a.startsWith('--')) throw new Error('未知参数: ' + a)
  }
}

const bridge = new DoubaoBridge({ port: Number(opts.cdp) || DEFAULT_CDP_PORT, appExe: opts.exe || DEFAULT_APP_EXE })

function out(obj) {
  if (opts.json) console.log(JSON.stringify(obj, null, 2))
  else console.log(obj.ok ? (obj.title ? `${obj.title}  (${obj.id})` : 'ok') : ('❌ ' + (obj.error || 'failed')))
}

try {
  await bridge.connect()
  if (opts.list) {
    const conversations = await bridge.listConversations()
    if (opts.json) console.log(JSON.stringify({ ok: true, conversations }, null, 2))
    else {
      for (const c of conversations) console.log(`${c.current ? '*' : ' '} ${c.id}  ${c.title}`)
      console.log(`\n共 ${conversations.length} 个对话（* = 当前打开）`)
    }
  } else if (opts.text && (opts.id || opts.match)) {
    let id = opts.id
    let title = ''
    if (!id && opts.match) {
      const all = await bridge.listConversations()
      const hits = all.filter((c) => c.title.includes(opts.match))
      if (!hits.length) throw new Error('没找到标题包含「' + opts.match + '」的豆包对话')
      if (hits.length > 1) {
        console.log(JSON.stringify({ ok: false, error: 'ambiguous', candidates: hits }, null, 2))
        process.exit(3)
      }
      id = hits[0].id
      title = hits[0].title
    }
    if (!id) throw new Error('需要 --id 或 --match')
    const r = await bridge.sendToConversation(id, opts.text)
    out({ ok: true, id: r.id, title, sent: true })
  } else {
    console.error('用法: node tools/send.mjs --list [--json]  |  --id <id> --text "..."')
    process.exit(2)
  }
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: String(e?.message || e) }))
  process.exitCode = 1
} finally {
  bridge.close()
  process.exit(0)
}
