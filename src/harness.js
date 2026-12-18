import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkLocation, locationFor, readCopy, recordedLocation, sessionRoot, writeAtomic } from './storage.js'
import {
  applyPlan,
  buildWorkingItems,
  harnessMessage,
  itemsSignature,
  liveTransactionReplacements,
  mergePendingEdit,
  parseTranscript,
  planEdits,
  restoreTransaction,
  serializeTranscript,
  sha256,
} from './transcript.js'

const PRESET_ID = 'freehand'
export const SHELL = process.platform === 'win32' ? 'pwsh' : 'bash'

function formatCount(value) {
  const number = Number(value) || 0
  return String(Math.trunc(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function sumUsage(usage, field) {
  const value = usage?.[field]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

const agentToolRoots = new WeakMap()

/**
 * Per-agent root tool registry that admits only explicitly allowed tool names
 * while enabled. `tools.restrict()` only filters inherited tools and exempts
 * registrations added directly on the agent's own scope (such as `cua_run_code`
 * via `dsh-cua`). Kept installed for the agent's lifetime and toggled via
 * `enabled` because `dsh-tools` leaves a tombstone when a scoped root is
 * disposed instead of falling back to the unscoped root.
 */
class AllowOnlyToolRegistry {
  constructor(allow) {
    this.allow = new Set(allow)
    this.sources = new Set()
    this.enabled = true
  }

  register() {
    throw new Error('AllowOnlyToolRegistry does not accept direct registrations')
  }

  include(source) {
    this.sources.add(source)
    return () => this.sources.delete(source)
  }

  get(name, scope) {
    if (this.enabled && !this.allow.has(name)) return undefined
    for (const source of this.sources) {
      const found = source.get(name, scope)
      if (found !== undefined) return found
    }
    return undefined
  }

  getAll(scope) {
    const out = []
    for (const source of this.sources) {
      for (const tool of source.getAll(scope)) {
        if (!this.enabled || this.allow.has(tool.name)) out.push(tool)
      }
    }
    return out
  }
}

function writeJsonAtomic(file, value) {
  writeAtomic(file, JSON.stringify(value, null, 2))
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function formatEditImpact(beforeCount, afterCount, beforeContext, afterContext) {
  const items = `${beforeCount} -> ${afterCount} items`
  if (beforeContext.tokens === undefined || afterContext.tokens === undefined) {
    return `transcript edit accepted: ${items}; context change unavailable.`
  }
  const delta = beforeContext.tokens - afterContext.tokens
  const magnitude = formatCount(Math.abs(delta))
  const percent = beforeContext.tokens > 0 ? `, ${(Math.abs(delta) / beforeContext.tokens * 100).toFixed(1)}%` : ''
  const direction = delta >= 0 ? `${magnitude} fewer${percent}` : `${magnitude} more${percent}`
  return `transcript edit accepted: ${items}; context ~${formatCount(beforeContext.tokens)} -> ~${formatCount(afterContext.tokens)} tokens (${direction}).`
}

/**
 * 宿主侧调度器：按 Agent 实例维护各自的 FreeHand 状态，并串行化预设切换（attach/detach）。
 */
export class FreeHandHarness {
  constructor(ctx) {
    this.ctx = ctx
    this.states = new Map()
    this.pending = new Map()
    this.retired = new WeakSet()
    this.disposed = false
  }

  transcriptPathFor(session) {
    for (const state of this.states.values()) {
      if (state.session === session && state.ready && !state.disposed && state.copyActive) {
        return state.transcriptPath
      }
    }
    return undefined
  }

  memoryInstruction(session) {
    const file = this.transcriptPathFor(session)
    if (!file) return 'Transcript editing is unavailable for this step. Continue without editing it.'
    return `Working context: ${JSON.stringify(file)}. Parse the latest JSON and locate items by ref or tool_call_id. Change only text in editable items. To summarize contiguous complete exchanges, replace them with {"role":"user","content":[{"type":"text","text":"summary"}],"summary_of":["ref1","ref2"]} in file order. Preserve protected items, attachments and tool pairs. Save UTF-8 JSON for the next step.`
  }

  presetFor(agent, hint) {
    if (hint !== undefined) return hint
    const presets = this.ctx.get('agentPresets')
    let preset
    try {
      preset = presets?.presetForSession?.(agent.session)
    } catch {
      preset = undefined
    }
    return preset ?? agent.session.header?.agentPreset
  }

  /** Attach or detach according to the preset currently selected for the agent. */
  async sync(agent, presetHint) {
    if (this.disposed || this.retired.has(agent)) return
    const previous = this.pending.get(agent)
    const task = previous ? previous.catch(() => undefined).then(() => this.syncNow(agent, presetHint))
      : this.syncNow(agent, presetHint)
    this.pending.set(agent, task)
    try {
      await task
    } finally {
      if (this.pending.get(agent) === task) this.pending.delete(agent)
    }
  }

  async syncNow(agent, presetHint) {
    if (this.disposed || this.retired.has(agent)) return
    const preset = this.presetFor(agent, presetHint)
    if (preset !== PRESET_ID) {
      this.detach(agent)
      return
    }
    if (this.states.has(agent)) return
    const state = new FreeHandAgent(agent)
    this.states.set(agent, state)
    try {
      state.initializing = state.init()
      await state.initializing
    } catch (error) {
      this.states.delete(agent)
      state.dispose()
      throw error
    }
  }

  async attach(agent) {
    await this.sync(agent)
  }

  detach(agent) {
    const state = this.states.get(agent)
    if (!state) return
    this.states.delete(agent)
    state.dispose()
  }

  retire(agent) {
    this.retired.add(agent)
    this.detach(agent)
  }

  agentFor(sessionId) {
    for (const agent of this.ctx.get('agents')?.list?.() ?? []) {
      if (String(agent.session?.id) === String(sessionId)) return agent
    }
    return undefined
  }

  dispose() {
    this.disposed = true
    for (const state of this.states.values()) state.dispose()
    this.states.clear()
    this.pending.clear()
  }
}

/** Per-agent state. The durable DSH session remains the source of truth. */
class FreeHandAgent {
  constructor(agent) {
    this.agent = agent
    this.ctx = agent.ctx
    this.session = agent.session
    this.meter = this.ctx.get?.('tokenMeter')
    this.listeners = []
    this.home = sessionRoot(this.session.id)
    this.stateDir = path.join(this.home, '.state')
    this.location = null
    this.copyActive = false
    this.copyError = null
    this.baselinePath = path.join(this.stateDir, 'baseline.json')
    this.transactionPath = path.join(this.stateDir, 'transaction.json')
    this.events = new Map()
    this.items = []
    this.notes = []
    this.lastWrittenSha = ''
    this.baselineItems = []
    this.pendingEdit = null
    this.pendingBase = null
    this.editedPending = false
    this.transaction = null
    this.restoreBudget = 0
    this.committing = false
    this.transcriptEdits = 0
    this.turns = 0
    this.inputTokens = 0
    this.cachedTokens = 0
    this.cacheWriteTokens = 0
    this.outputTokens = 0
    this.lastContextTokens = 0
    this.startedAt = null
    this.lastStatusTurns = -1
    this.ready = false
    this.disposed = false
  }

  async init() {
    // Use the scoped service proxy. Calling restrict from the host would affect unrelated agents.
    const tools = this.ctx.tools ?? this.ctx.get?.('tools')
    if (tools) {
      this.listeners.push(tools.restrict({ allow: [SHELL] }))
      if (typeof tools.setRoot === 'function') {
        let root = agentToolRoots.get(this.agent)
        if (!root) {
          root = new AllowOnlyToolRegistry([SHELL])
          tools.setRoot(root)
          agentToolRoots.set(this.agent, root)
        }
        root.enabled = true
        this.listeners.push(() => { root.enabled = false })
      }
    }

    this.listeners.push(this.ctx.on('session/event', (session, event) => {
      if (session.id === this.session.id) this.onSessionEvent(event)
    }))
    // Run before compaction's pressure check so a model edit is part of the
    // surface compaction measures, not something discarded afterwards.
    this.listeners.push(this.ctx.on('agent/pre-step', (payload, next) => this.onPreStep(payload, next), { prepend: true }))
    this.listeners.push(this.ctx.on('agent/request-error', (payload, next) => this.onRequestError(payload, next)))

    try {
      const history = await this.session.readEvents()
      if (this.disposed) return
      for (const event of history) this.observe(event)
    } catch (error) {
      this.note(`could not read session history: ${errorText(error)}`)
    }

    if (this.disposed) return
    this.items = buildWorkingItems(this.session)
    this.relocateWorkspace()
    this.ready = true
  }

  note(text) {
    this.notes.push(`[harness] ${text}`)
  }

  observe(event) {
    if (event.surfaceOp !== undefined) {
      if (this.events.has(event.seq)) return
      this.events.set(event.seq, event)
    }
    if (this.startedAt === null && event.type === 'turn/start') this.startedAt = event.time ?? Date.now()
    if (event.type !== 'assistant/message') return

    this.turns += 1
    const usage = event.data?.usage
    if (usage) {
      this.inputTokens += sumUsage(usage, 'inputTokens')
      this.cachedTokens += sumUsage(usage, 'cacheReadTokens')
      this.cacheWriteTokens += sumUsage(usage, 'cacheWriteTokens')
      this.outputTokens += sumUsage(usage, 'outputTokens')
      this.lastContextTokens = sumUsage(usage, 'inputTokens')
        + sumUsage(usage, 'cacheReadTokens')
        + sumUsage(usage, 'cacheWriteTokens')
    }
    if (this.transaction) this.acceptTransaction(event)
  }

  acceptTransaction(event) {
    const last = Math.max(0, ...this.transaction.replacements.map(item => Number(item.seq)))
    if (Number(event.seq) <= last) return
    this.clearTransaction()
    this.restoreBudget = 0
  }

  clearTransaction() {
    this.transaction = null
    try {
      fs.rmSync(this.transactionPath, { force: true })
    } catch {
      // A stale transaction file is harmless; the next init validates it again.
    }
  }

  restorePendingTransaction() {
    const saved = readJson(this.transactionPath)
    if (!saved || !Array.isArray(saved.replacements) || saved.replacements.length === 0) return
    const last = Math.max(...saved.replacements.map(item => Number(item.seq)))
    const accepted = [...this.events.values()].some(event => event.type === 'assistant/message' && Number(event.seq) > last)
    const applicable = liveTransactionReplacements(this.session, saved).length > 0
    if (accepted || !applicable || saved.rollbackAttempted) {
      try { fs.rmSync(this.transactionPath, { force: true }) } catch { /* best effort */ }
      if (!accepted && !applicable) this.note('a saved edit transaction no longer targets the live surface and was dropped.')
      return
    }
    this.transaction = saved
    this.restoreBudget = 1
    this.note('an unconfirmed transcript edit was restored from the previous process; the next API rejection can roll it back once.')
  }

  get transcriptPath() {
    return this.location ? path.join(this.location.root, 'transcript.json') : undefined
  }

  // Failure must propagate: a caller may replace a file only after archiving it.
  archiveUnmerged(raw) {
    const target = path.join(this.stateDir, `transcript.${randomUUID()}.unmerged`)
    fs.writeFileSync(target, raw, { flag: 'wx', mode: 0o600 })
    this.note(`unapplied transcript archived at ${target}`)
  }

  pauseCopy(error) {
    this.copyActive = false
    this.location = null
    const reason = error ? errorText(error) : 'read-only, remote or unavailable sandbox policy'
    if (this.copyError !== reason) this.note(`transcript editing paused: ${reason}`)
    this.copyError = reason
  }

  /**
   * 同步工作副本路径（初始化、目录切换或沙箱权限变更时调用）：
   * 1. 若政策不允许本地落盘（如 read-only/远端），先尽量捕获当前未提交编辑再暂停；
   * 2. 若工作目录或策略发生变化，先从旧位置（或重启前的 baseline.file）捕获未提交编辑；
   * 3. 若目标位置已存在不相干的旧副本，先归档为 `.unmerged` 再写入最新工作副本。
   */
  relocateWorkspace() {
    try {
      const next = locationFor(this.ctx, this.session)
      if (!next) {
        if (this.copyActive) {
          try { this.detectEdit() } catch { /* preserve pause reason from policy change */ }
        }
        return this.pauseCopy()
      }
      const previous = this.location
      const moved = previous && previous.root !== next.root
      if (this.copyActive && !moved) return
      if (this.copyActive && moved) {
        try {
          this.detectEdit()
        } catch (error) {
          this.note(`could not read previous working copy before move: ${errorText(error)}`)
        }
      }
      checkLocation({ root: this.home }, true)
      checkLocation({ root: this.stateDir }, true)
      checkLocation(next, true)
      this.items = buildWorkingItems(this.session)
      const baseline = readJson(this.baselinePath)
      const file = path.join(next.root, 'transcript.json')
      const target = readCopy(next)
      const baselineMatches = baseline?.sessionSig === itemsSignature(this.items)
        && (baseline?.file === undefined || baseline.file === file)
      this.baselineItems = this.items
      if (!previous) this.restorePendingTransaction()
      if (!previous && !this.editedPending && baseline?.file && baseline.file !== file
        && baseline.sessionSig === itemsSignature(this.items)) {
        const oldLoc = recordedLocation(this.home, this.session.id, baseline.file)
        if (oldLoc) {
          try {
            const oldRaw = readCopy(oldLoc)
            if (oldRaw && sha256(oldRaw) !== baseline.fileSha) this.captureEdit(oldRaw)
          } catch (error) {
            this.note(`could not read previous working copy at ${JSON.stringify(baseline.file)}: ${errorText(error)}`)
          }
        }
      }
      if (this.editedPending && target) {
        this.archiveUnmerged(target)
      } else if (target && baselineMatches && sha256(target) !== baseline.fileSha) {
        this.captureEdit(target)
      } else if (target && !baselineMatches) {
        // A target copy from another visit is never allowed to override the
        // current Session surface. Preserve it before rebuilding.
        this.archiveUnmerged(target)
      } else if (baselineMatches) {
        this.lastWrittenSha = baseline.fileSha
      }
      if (this.editedPending && this.pendingEdit) {
        const { raw } = serializeTranscript(this.pendingEdit)
        writeAtomic(file, raw)
        this.lastWrittenSha = sha256(raw)
      } else {
        this.exportItems(file)
      }
      this.location = next
      this.copyActive = true
      this.copyError = null
      if (moved) {
        this.note(`working transcript moved to ${JSON.stringify(file)}`)
        if (this.editedPending) {
          this.note('unapplied edits from the previous working copy were carried over; previous copy was retained')
        } else {
          this.note('previous working copy was retained; the current Session surface is authoritative')
        }
      }
    } catch (error) {
      this.pauseCopy(error)
    }
  }

  writeTranscript() {
    if (!this.copyActive) return
    checkLocation(this.location)
    this.exportItems(this.transcriptPath)
  }

  exportItems(file) {
    const { payload, raw } = serializeTranscript(this.items)
    writeAtomic(file, raw)
    this.lastWrittenSha = sha256(raw)
    this.baselineItems = this.items
    writeJsonAtomic(this.baselinePath, {
      version: payload.version,
      file,
      fileSha: this.lastWrittenSha,
      sessionSig: itemsSignature(this.items),
    })
  }

  /** 检查磁盘上的 `transcript.json` 是否相对上次写入发生了变化，若变化则解析并暂存。 */
  detectEdit() {
    if (!this.copyActive) return false
    const raw = readCopy(this.location)
    if (!raw) return false
    const hash = sha256(raw)
    if (hash === this.lastWrittenSha) return false
    const pending = this.captureEdit(raw)
    if (!pending) this.writeTranscript()
    return pending
  }

  /** 解析并暂存模型刚写入的编辑；若上一笔事务尚未得到 API 确认，或 JSON 非法，则归档为 `.unmerged`。 */
  captureEdit(raw) {
    if (this.transaction) {
      this.archiveUnmerged(raw)
      this.note('a transcript edit arrived while a previous edit is still awaiting API acceptance.')
      return false
    }
    this.pendingEdit = null
    this.pendingBase = null
    this.editedPending = false
    try {
      // The Shell performing the write may still have a pending call. The
      // complete pairing is rechecked against the live surface at commit time.
      const items = parseTranscript(JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')), { allowPendingTail: true })
      // The editor saw the last export, which can predate an append or compaction.
      mergePendingEdit(this.baselineItems, items, this.baselineItems)
      this.pendingEdit = items
      this.pendingBase = this.baselineItems
      this.editedPending = true
      this.lastWrittenSha = sha256(raw)
      return true
    } catch (error) {
      this.note(`transcript.json was edited but could not be applied (${errorText(error)}); the saved history is used.`)
      this.archiveUnmerged(raw)
      return false
    }
  }

  syncTranscript() {
    try {
      if (!this.copyActive) return
      this.items = buildWorkingItems(this.session)
      if (this.detectEdit() || this.editedPending) return
      this.writeTranscript()
    } catch (error) {
      this.pauseCopy(error)
    }
  }

  onSessionEvent(event) {
    if (this.disposed) return
    this.observe(event)
    if (!this.ready || this.committing) return
    if (event.type === 'sandbox/mode' || event.type === 'workspace-root/change') {
      this.relocateWorkspace()
      return
    }
    if (this.transaction && event.surfaceOp?.op === 'replace'
      && liveTransactionReplacements(this.session, this.transaction).length === 0) {
      this.clearTransaction()
      this.restoreBudget = 0
    }
    if (event.type === 'assistant/message') {
      this.syncTranscript()
      return
    }
    if (event.surfaceOp === undefined && event.type !== 'image/offload') return
    this.syncTranscript()
  }

  /** 在进入模型请求前，把暂存的工作副本编辑合并并提交到 DSH 会话。 */
  applyPendingEdit() {
    if (!this.copyActive) return
    this.items = buildWorkingItems(this.session)
    this.detectEdit()
    if (!this.editedPending || this.pendingEdit === null) return
    let ops
    try {
      const merged = this.pendingBase
        ? mergePendingEdit(this.pendingBase, this.pendingEdit, this.items)
        : this.pendingEdit
      ops = planEdits(this.session, merged)
    } catch (error) {
      this.note(`your transcript edit could not be applied (${errorText(error)}); the saved history is used.`)
      this.archiveUnmerged(serializeTranscript(this.pendingEdit).raw)
      this.pendingEdit = null
      this.pendingBase = null
      this.editedPending = false
      try { this.writeTranscript() } catch { /* keep the turn alive */ }
      return
    }
    if (ops.length === 0) {
      this.pendingEdit = null
      this.pendingBase = null
      this.editedPending = false
      try { this.writeTranscript() } catch { /* keep the turn alive */ }
      return
    }
    try {
      const beforeContext = this.currentContext()
      const beforeCount = this.items.length
      this.committing = true
      let transaction
      const result = applyPlan(this.session, ops, this.meter, replacements => {
        transaction = { version: 3, appliedAt: Date.now(), replacements }
        writeJsonAtomic(this.transactionPath, transaction)
      })
      for (const event of result.events) this.events.set(event.seq, event)
      this.transaction = transaction
      this.transcriptEdits += 1
      this.restoreBudget = 1
      this.pendingEdit = null
      this.pendingBase = null
      this.editedPending = false
      this.items = buildWorkingItems(this.session)
      try { this.writeTranscript() } catch (error) { this.note(`edit committed, but could not save transcript.json: ${errorText(error)}`) }
      this.note(formatEditImpact(beforeCount, this.items.length, beforeContext, this.currentContext()))
    } catch (error) {
      this.clearTransaction()
      this.note(`your transcript edit could not be applied (${errorText(error)}); the saved history is used.`)
      if (this.pendingEdit) this.archiveUnmerged(serializeTranscript(this.pendingEdit).raw)
      this.pendingEdit = null
      this.pendingBase = null
      this.editedPending = false
      try { this.writeTranscript() } catch { /* keep the turn alive */ }
    } finally {
      this.committing = false
    }
  }

  restoreLastGood() {
    if (!this.transaction) return false
    let restored = 0
    try {
      this.committing = true
      restored = restoreTransaction(this.session, this.transaction, this.meter)
    } catch (error) {
      this.note(`could not restore the last accepted transcript: ${errorText(error)}`)
      return false
    } finally {
      this.committing = false
    }
    if (restored === 0) return false
    this.clearTransaction()
    this.pendingEdit = null
    this.pendingBase = null
    this.editedPending = false
    this.restoreBudget = 0
    this.items = buildWorkingItems(this.session)
    try { this.writeTranscript() } catch (error) { this.note(`restored the session but could not save transcript.json: ${errorText(error)}`) }
    this.note('the API rejected your edited transcript; surviving text edits were reverted and summarized ranges were recovered where possible.')
    return true
  }

  /** 仅在“存在未确认事务、且报错属于上下文/消息格式类 400/422”时触发一次自动回滚并重试。 */
  async onRequestError(payload, next) {
    if (this.disposed || (payload.agent && payload.agent !== this.agent)) return next()
    const failure = payload.failure
    const code = String(failure?.code ?? '')
    if (
      !payload.signal?.aborted
      && this.transaction
      && this.restoreBudget > 0
      && !/CONTEXT|OVERFLOW|IMAGE_OFFLOAD|RATE_LIMIT|AUTH|TIMEOUT|STREAM/.test(code)
      && /message|transcript|content|tool.?call|tool.?result/i.test(failure?.message ?? '')
      && (failure?.status === 400 || failure?.status === 422)
    ) {
      // Record the one-shot retry before attempting it, including across restarts.
      try { writeJsonAtomic(this.transactionPath, { ...this.transaction, rollbackAttempted: true }) }
      catch (error) { this.note(`could not record rollback attempt: ${errorText(error)}`); return next() }
      this.restoreBudget -= 1
      if (this.restoreLastGood()) return { kind: 'retry' }
      this.clearTransaction()
    }
    return next()
  }

  currentContext() {
    let tokens
    let window = 0
    try {
      const measurement = this.meter?.measure?.(this.session)
      const measured = measurement?.totalTokens
      if (Number.isFinite(measured) && measured >= 0) tokens = measured
      const pressure = this.meter?.contextPressure?.(this.session)
      window = Number(pressure?.contextWindow ?? 0)
    } catch {
      // Measurement is advisory; never break a turn over it.
    }
    return { tokens, window }
  }

  /** 构造每轮注入给模型的 `[harness]` 计量行（步数、上下文占用、Token 统计、编辑次数、耗时）。 */
  statusLine() {
    const elapsed = ((Date.now() - (this.startedAt ?? Date.now())) / 60000).toFixed(1)
    const { tokens, window } = this.currentContext()
    const context = tokens === undefined ? 'unavailable'
      : `~${formatCount(tokens)}${window > 0 ? `/${formatCount(window)} (${(tokens / window * 100).toFixed(1)}%)` : ''} tokens`
    return [
      `[harness] step ${this.turns}`,
      `context ${context}`,
      `last input ${formatCount(this.lastContextTokens)}`,
      `total in ${formatCount(this.inputTokens + this.cachedTokens + this.cacheWriteTokens)} (uncached ${formatCount(this.inputTokens)}, cached ${formatCount(this.cachedTokens)}, cache write ${formatCount(this.cacheWriteTokens)}) out ${formatCount(this.outputTokens)}`,
      `edits ${this.transcriptEdits}`,
      `${elapsed} min elapsed`,
    ].join(' | ')
  }

  /**
   * 在每步模型调用前（且在 DSH 兜底压缩压力检查之前）执行：
   * 先核对工作区路径与提交模型编辑，再把本轮积累的 `[harness]` notice 注入本步消息。
   */
  async onPreStep(payload, next) {
    if (payload.agent && payload.agent !== this.agent) return next()
    try { await this.initializing } catch { return next() }
    if (!this.ready || this.disposed || payload.signal?.aborted) return next()
    this.relocateWorkspace()
    try {
      this.applyPendingEdit()
    } catch (error) {
      this.pauseCopy(error)
    }

    const decision = await next()
    if (decision.kind !== 'enter' || this.disposed) return decision

    const pending = this.notes.map(text => harnessMessage(text))
    this.notes = []
    if (this.turns > 0 && this.lastStatusTurns < this.turns) {
      pending.push(harnessMessage(this.statusLine()))
      this.lastStatusTurns = this.turns
    }
    if (pending.length === 0) return decision
    return { ...decision, messages: [...pending, ...decision.messages] }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const off of this.listeners) {
      try {
        off?.()
      } catch {
        // Teardown is best-effort; the agent context may already be unwinding.
      }
    }
    this.listeners = []
  }
}
