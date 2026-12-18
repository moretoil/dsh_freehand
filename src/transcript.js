import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'

export const TRANSCRIPT_VERSION = 3

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalizeBlock(block) {
  if (block === null || typeof block !== 'object') return cloneJson(block)
  switch (block.type) {
    case 'text':
      return { type: 'text', text: String(block.text ?? '') }
    case 'reasoning':
      return { type: 'reasoning', text: String(block.text ?? '') }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: block.id,
        name: block.name,
        arguments: block.arguments ?? '{}',
      }
    case 'image':
      return {
        type: 'image',
        attachment: cloneJson(block.attachment),
        ...(block.offloaded === true ? { offloaded: true } : {}),
      }
    default:
      return cloneJson(block)
  }
}

/**
 * 将 DSH 会话消息投影为工作副本条目：
 * - 只有 `tool` 结果与 `freehand-summary` 标记为 `editable: true`
 * - 真人消息、项目指令与宿主注入消息标记为 `protected: true`，禁止改写或折叠
 */
function messageToItem(message, ref) {
  const content = Array.isArray(message.content) ? message.content.map(normalizeBlock) : []
  const source = message.source?.kind ?? (message.role === 'tool' ? 'tool' : message.role)
  const editable = message.role === 'tool' || (message.role === 'user' && source === 'freehand-summary')
  const item = {
    ...(ref === undefined ? {} : { ref }),
    role: message.role,
    source,
    editable,
    ...(message.role === 'user' && !editable ? { protected: true } : {}),
    content,
  }
  if (message.role === 'tool') {
    item.tool_call_id = message.toolCallId ?? message.source?.callId ?? ''
    if (message.isError === true) item.is_error = true
  }
  if (source === 'freehand-summary') item.summary = true
  return item
}

/** Legacy message-array projection used by tests and compatibility paths. */
export function buildItems(messages) {
  return messages
    .filter(message => message.role === 'user' || message.role === 'assistant' || message.role === 'tool')
    .map(message => messageToItem(message))
}

/**
 * Build the editable working copy from the live DSH surface. References are
 * surface sequence numbers. Protected instructions stay visible but cannot be
 * rewritten or folded into a summary; only tool output and FreeHand summaries
 * are directly editable as text.
 */
export function buildWorkingItems(session) {
  const items = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (!event) continue
    const message = session.deriveEventMessage(event)
    if (!message || !['user', 'assistant', 'tool'].includes(message.role)) continue
    if (message.source?.kind === 'freehand-harness') continue
    items.push(messageToItem(message, String(seq)))
  }
  return items
}

export function serializeTranscript(items) {
  const payload = { version: TRANSCRIPT_VERSION, items }
  const raw = JSON.stringify(payload, null, 2)
  return { payload, raw }
}

function isTextContent(content) {
  return Array.isArray(content)
    && content.length > 0
    && content.every(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
}

/**
 * 校验模型写回的 `transcript.json` 结构与 tool-call/tool-result 配对。
 * `allowPendingTail` 允许尾部暂存尚未收到结果的进行中工具调用（Shell 编辑自身早期输出时常见）。
 *
 * Parse the envelope; planning requires the refs exported by the live surface.
 */
export function parseTranscript(value, { allowPendingTail = false } = {}) {
  const items = Array.isArray(value) ? value : value?.items
  if (!Array.isArray(items)) throw new Error('expected {"items": [ ... ]}')
  const pending = new Map()
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('each transcript item must be an object')
    }
    if (!['user', 'assistant', 'tool'].includes(item.role)) {
      throw new Error(`unsupported transcript role: ${String(item.role)}`)
    }
    if (!Array.isArray(item.content)) throw new Error('each transcript item needs a content array')
    if (pending.size > 0 && item.role !== 'tool') throw new Error('missing tool result')
    if (item.summary_of !== undefined) {
      if (item.role !== 'user' || item.ref !== undefined) throw new Error('a summary must have role user and no ref')
      if (!Array.isArray(item.summary_of) || item.summary_of.length === 0
        || !item.summary_of.every(ref => typeof ref === 'string' && ref !== '')) {
        throw new Error('summary_of must list the referenced item ids')
      }
      if (!isTextContent(item.content)) throw new Error('a summary item needs non-empty text content')
      continue
    }
    if (item.role === 'assistant') {
      for (const block of item.content) {
        if (block?.type !== 'tool-call') continue
        if (typeof block.id !== 'string' || !block.id) throw new Error('tool calls need a non-empty id')
        if (pending.has(block.id)) throw new Error(`duplicate tool call id: ${block.id}`)
        pending.set(block.id, true)
      }
    }
    if (item.role === 'tool') {
      if (typeof item.tool_call_id !== 'string' || !item.tool_call_id) {
        throw new Error('tool messages need tool_call_id')
      }
      if (!pending.delete(item.tool_call_id)) {
        throw new Error(`tool result has no matching tool call: ${item.tool_call_id}`)
      }
    }
  }
  if (!allowPendingTail && pending.size > 0) throw new Error('missing tool result')
  return cloneJson(items)
}

/** Backwards-compatible name used by earlier versions of the harness. */
export const validateEditedItems = parseTranscript

/** 构造插件内部状态提醒（使用 `freehand-harness` 来源，不冒充真人输入，也不导出进工作副本）。 */
export function harnessMessage(text) {
  const summary = text.length <= 120 ? text : `${text.slice(0, 119)}…`
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'freehand-harness', form: 'notice', summary },
    content: [{ type: 'text', text }],
  }
}

/** Legacy alias: harness notices must never look like genuine user input. */
export const userMessage = harnessMessage

function itemSnapshots(originals) {
  return originals.map(entry => messageToItem(entry.message, entry.ref))
}

/** 检查一段连续条目内的所有 tool-call 是否都与 tool-result 成对闭合。 */
function rangeBalanced(entries) {
  const pending = new Map()
  for (const entry of entries) {
    if (pending.size && entry.message.role !== 'tool') return false
    if (entry.message.role === 'assistant') {
      for (const block of entry.message.content ?? []) {
        if (block?.type === 'tool-call') {
          if (pending.has(block.id)) return false
          pending.set(block.id, true)
        }
      }
    } else if (entry.message.role === 'tool') {
      const id = entry.message.toolCallId ?? entry.message.source?.callId
      if (!pending.delete(id)) return false
    }
  }
  return pending.size === 0
}

/** 原位文本修改只允许改非空 `text` 块，不能增删块或改动图片/tool_call_id 等元数据。 */
function textEditAllowed(before, after) {
  if (before.role !== after.role) return false
  if (before.role === 'assistant') return false
  if (before.protected === true || before.editable !== true) return false
  if (!Array.isArray(after.content) || before.content.length !== after.content.length) return false
  const expected = cloneJson(before)
  for (let index = 0; index < before.content.length; index += 1) {
    const original = before.content[index]
    const edited = after.content[index]
    if (original?.type !== edited?.type) return false
    if (original?.type !== 'text' || equal(original, edited)) continue
    if (typeof edited.text !== 'string' || edited.text.trim() === '') return false
    expected.content[index].text = edited.text
  }
  return equal(expected, after)
}

/** 按 `ref` 逐项比对导出基线与编辑后副本，生成 `text`（原位改字）或 `summary`（范围折叠）操作。 */
function diffItems(originals, items) {
  const ops = []
  let oldIndex = 0
  for (const item of items) {
    if (item.summary_of !== undefined) {
      const refs = item.summary_of
      const slice = originals.slice(oldIndex, oldIndex + refs.length)
      if (slice.length !== refs.length) throw new Error('summary range exceeds the transcript')
      for (let index = 0; index < refs.length; index += 1) {
        if (slice[index].ref !== refs[index]) throw new Error('summary_of must name a contiguous, unchanged range')
      }
      const blocked = slice.find(entry => entry.protected === true)
      if (blocked) throw new Error(`item ${blocked.ref} is protected (${blocked.source}) and cannot be included in a summary`)
      ops.push({ kind: 'summary', originals: slice, item })
      oldIndex += refs.length
      continue
    }
    const original = originals[oldIndex]
    if (!original) throw new Error('the edited transcript is longer than the live history')
    if (item.ref !== original.ref) {
      throw new Error(`item ${String(item.ref)} is out of order; keep refs unchanged`)
    }
    if (equal(original, item)) {
      oldIndex += 1
      continue
    }
    if (original.protected === true) {
      throw new Error(`item ${original.ref} is protected (${original.source}) and cannot be edited`)
    }
    if (!textEditAllowed(original, item)) {
      throw new Error('only non-empty text edits of editable tool results and FreeHand summaries, or summary_of ranges, are supported')
    }
    ops.push({ kind: 'text', originals: [original], item })
    oldIndex += 1
  }
  if (oldIndex !== originals.length) throw new Error('deleting history requires a summary_of item')

  return ops
}

/**
 * 将编辑计划映射到当前真实的 DSH surface 节点，额外校验：
 * - `summary_of` 范围必须 tool-call/result 闭合、不含图片，且不能跨越受保护的宿主节点。
 */
export function planEdits(session, items) {
  const surface = Array.from(session.surface.nodes, (seq, index) => {
    const event = session.eventAt(seq)
    if (!event) throw new Error('incomplete session history')
    return { seq, index, event, message: session.deriveEventMessage(event), ref: String(seq) }
  })
  const editable = surface.filter(({ message }) => message && ['user', 'assistant', 'tool'].includes(message.role)
    && message.source?.kind !== 'freehand-harness')
  const byRef = new Map(editable.map(entry => [entry.ref, entry]))
  return diffItems(itemSnapshots(editable), parseTranscript(items)).map(op => {
    const originals = op.originals.map(item => byRef.get(item.ref))
    const first = originals[0]
    if (op.kind === 'text') return { ...op, ...first, originals, shadowed: originals }
    if (!rangeBalanced(originals)) throw new Error('a summary range must keep every tool call paired with its result')
    if (originals.some(entry => entry.message.content.some(block => block.type === 'image'))) {
      throw new Error('a summary range cannot remove image attachments')
    }
    const shadowed = surface.slice(first.index, originals.at(-1).index + 1)
    if (shadowed.some(entry => !byRef.has(entry.ref) && entry.message?.source?.kind !== 'freehand-harness')) {
      throw new Error('a summary range cannot cross a protected DSH surface node; split the range')
    }
    return { ...op, content: op.item.content, originals, shadowed }
  })
}

/**
 * 以导出时基线 `baseItems` 为锚点，把模型编辑合并到最新的 `currentItems` 上（按 `ref` 对齐而非数组下标）。
 * 这样在模型编辑旧副本期间即使宿主追加了新消息或触发了压缩，只要被改条目本身没变就能无冲突合并。
 */
export function mergePendingEdit(baseItems, editedItems, currentItems) {
  const currentByRef = new Map(currentItems.map(item => [item.ref, item]))
  const covers = new Map()
  for (const op of diffItems(baseItems, editedItems)) {
    for (const original of op.originals) {
      if (!equal(original, currentByRef.get(original.ref))) {
        throw new Error(`edited item ${original.ref} changed on the live surface`)
      }
      covers.set(original.ref, op)
    }
  }
  return currentItems.flatMap(item => {
    const op = covers.get(item.ref)
    return !op ? [item] : op.originals[0].ref === item.ref ? [op.item] : []
  })
}

function replacementFor(op) {
  if (op.kind === 'summary') {
    const message = {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'freehand-summary' },
      content: cloneJson(op.content),
    }
    return { type: 'user/message', message, data: message }
  }
  const content = op.message.content.map((block, index) => (
    block.type === 'text' ? { ...block, text: op.item.content[index].text } : block
  ))
  const message = { ...op.message, content }
  return {
    type: op.event.type,
    message,
    data: op.event.type === 'tool/result' ? { ...op.event.data, message } : message,
  }
}

function appendReplacement(inputs, session, meter, shadowed, type, data) {
  const range = { start: shadowed[0], end: shadowed.at(-1) }
  if (typeof meter?.estimateMessage === 'function') {
    // The bounded token fold prices the raw event, not the image-offload projection.
    const shadowedTokenCount = shadowed.reduce((tokens, seq) => {
      const event = session.eventAt(seq)
      const message = event.type === 'user/message' ? event.data : event.data.message
      return tokens + (message?.content?.length ? meter.estimateMessage(message) : 0)
    }, 0)
    inputs.push(['compaction/prune', { shadowedRange: range, shadowedSeqs: shadowed, shadowedTokenCount }])
  }
  inputs.push([type, data, {
    surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
    sourceEventSeqs: shadowed,
  }])
}

function replacementSignature(type, data, intent) {
  return sha256(JSON.stringify([type, data, intent.surfaceOp, intent.sourceEventSeqs]))
}

export function liveTransactionReplacements(session, transaction) {
  const live = new Set(session.surface.nodes)
  return (transaction.replacements ?? []).filter(replacement => {
    if (!live.has(replacement.seq)) return false
    const event = session.eventAt(replacement.seq)
    if (event?.surfaceOp?.op !== 'replace' || !replacement.originals?.length) return false
    if (replacement.signature) return replacement.signature === replacementSignature(event.type, event.data, event)
    // Older V3 transactions did not carry a signature. Check the original range and event type.
    const originals = replacement.originals
    const refs = originals.map(entry => Number(entry.item?.ref))
    return (replacement.kind === 'summary' ? event.data?.source?.kind === 'freehand-summary' : event.type === originals[0].type)
      && event.surfaceOp.startSeq === refs[0] && event.surfaceOp.endSeq === refs.at(-1)
      && refs.every(ref => event.sourceEventSeqs?.includes(ref))
  })
}

/**
 * 在一次原子 `session.append` 中提交所有替换操作；提交前通过 `beforeAppend` 先落盘事务日志，
 * 并同步写入 `compaction/prune` 以便 DSH Token Meter 准确扣减被遮蔽节点的估算 Token。
 */
export function applyPlan(session, ops, meter, beforeAppend) {
  if (ops.length === 0) return { events: [], replacements: [] }
  const inputs = []
  const replacements = []
  for (const op of ops) {
    const shadowed = op.shadowed.map(entry => entry.seq)
    const replacement = replacementFor(op)
    appendReplacement(inputs, session, meter, shadowed, replacement.type, replacement.data)
    replacements.push({
      seq: session.seq + inputs.length - 1,
      signature: replacementSignature(...inputs.at(-1)),
      kind: op.kind,
      originals: op.originals.map(entry => ({
        type: entry.event.type,
        data: cloneJson(entry.event.type === 'tool/result' ? { ...entry.event.data, message: entry.message }
          : entry.event.type === 'user/message' ? entry.message : entry.event.data),
        item: messageToItem(entry.message, entry.ref),
      })),
    })
  }
  beforeAppend?.(replacements)
  return { events: session.append(inputs), replacements }
}

function restoreCheckpoint(originals) {
  const text = [
    'The framework restored an earlier context segment after the API rejected your edit.',
    'These messages are shown as data because DSH cannot restore their original roles and positions from this summary:',
    '',
    JSON.stringify({ items: originals.map(entry => entry.item) }, null, 2),
  ].join('\n')
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'freehand-restore', form: 'notice', summary: 'restored context segment' },
    content: [{ type: 'text', text }],
  }
}

/**
 * 当上游模型 API 因编辑后的上下文报错时执行一次回滚：
 * - 单条 `user/message` 或原位改字的 `tool/result`：尽量 1:1 还原原文（保留后续已被 offload 的图片状态）
 * - 多条折叠的 `summary` 或含 assistant 的范围：退化为数据 checkpoint 提示恢复，避免破坏角色合法性
 */
export function restoreTransaction(session, transaction, meter) {
  const inputs = []
  const live = liveTransactionReplacements(session, transaction)
  for (const replacement of live) {
    const original = replacement.originals[0]
    if (replacement.originals.length === 1 && (original.type === 'user/message'
      || (replacement.kind === 'text' && original.type === 'tool/result'))) {
      const current = session.eventAt(replacement.seq)
      const projected = session.deriveEventMessage(current)
      const message = original.type === 'tool/result' ? original.data.message : original.data
      // Do not revive a picture which the host offloaded after this edit.
      const content = message.content.map((block, index) => block.type === 'image' && projected?.content[index]?.type === 'image'
        ? projected.content[index] : block)
      const data = original.type === 'tool/result' ? { ...original.data, message: { ...message, content } } : { ...message, content }
      appendReplacement(inputs, session, meter, [replacement.seq], original.type, data)
    } else {
      appendReplacement(inputs, session, meter, [replacement.seq], 'user/message', restoreCheckpoint(replacement.originals))
    }
  }
  if (inputs.length > 0) session.append(inputs)
  return live.length
}

export function itemsSignature(items) {
  return sha256(JSON.stringify(items))
}

export { itemSnapshots }
