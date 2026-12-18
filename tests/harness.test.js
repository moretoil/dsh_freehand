import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { FreeHandHarness, SHELL } from '../src/harness.js'
import { applyPlan, buildWorkingItems, harnessMessage, liveTransactionReplacements, parseTranscript, planEdits, restoreTransaction } from '../src/transcript.js'

const user = text => ({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [textBlock(text)] })
const textBlock = value => ({ type: 'text', text: value })
const assistant = { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'a', arguments: '{}' }] }
const result = { role: 'tool', tool_call_id: 'a', content: [textBlock('long output')] }

test('accepts text edits and balanced summary ranges only', () => {
  assert.deepEqual(parseTranscript([assistant, result]).length, 2)
  assert.throws(() => parseTranscript([result]), /tool result has no matching/)
  assert.throws(() => parseTranscript([{ role: 'system', content: [] }]), /unsupported transcript role/)
  assert.throws(() => parseTranscript([{ role: 'user', content: [textBlock('x')], summary_of: [] }]), /summary_of/)
  assert.equal(parseTranscript([{ role: 'user', content: [textBlock('summary')], summary_of: ['1', '2'] }]).length, 1)
})

test('harness notices are not genuine user messages', () => {
  const message = harnessMessage('[harness] context 10 tokens')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'freehand-harness')
  assert.equal(message.source.form, 'notice')
})

const root = process.env.FREEHAND_DSH_PACKAGES
const fullAccess = { resolve: () => ({ mode: 'danger-full-access' }) }
const getService = name => name === 'sandboxPolicy' ? fullAccess : undefined
test('V3 session: edits, conflict merge, summary, durable rollback and measurement', { skip: !root }, async t => {
  const load = name => import(pathToFileURL(path.join(root, `dsh-${name}/lib/index.js`)))
  const { Session } = await load('session-store')
  const { ArraySessionData } = await load('session-data')
  const data = new ArraySessionData({ header: { id: 'offline-v3', agentPreset: 'freehand' }, events: [], inheritedEventCount: 0 }, {})
  const session = Session.fromData(data, { mode: 'create' })
  const append = (type, payload) => session.append(type, payload, { surfaceOp: 'append' })
  append('user/message', user('original task'))
  append('assistant/message', { message: assistant, usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 4 } })
  append('tool/result', { message: { role: 'tool', toolCallId: 'a', content: result.content }, callId: 'a' })
  append('user/message', user('recent request'))
  append('assistant/message', { message: { role: 'assistant', content: [textBlock('recent answer')] }, usage: { inputTokens: 20, outputTokens: 3 } })

  const home = fs.mkdtempSync(path.join(process.cwd(), '.freehand-test-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  const agent = { session, ctx: { get: getService, on: () => () => {} } }
  const harness = new FreeHandHarness({ get: () => undefined })
  await harness.attach(agent)
  let state = harness.states.get(agent)
  assert.match(state.statusLine(), /last input 20 .*total in 37/)
  assert.equal(JSON.parse(fs.readFileSync(state.transcriptPath)).version, 3)
  const surfaceBefore = session.surface.nodes.length
  state.notes.push('[harness] test notice')
  const step = await state.onPreStep({}, async () => ({ kind: 'enter', messages: [user('task')] }))
  assert.equal(session.surface.nodes.length, surfaceBefore, 'the hook returns notices; the host, not the hook, commits them')
  assert.equal(step.messages[0].source.kind, 'freehand-harness')

  const read = () => JSON.parse(fs.readFileSync(state.transcriptPath))
  const write = items => fs.writeFileSync(state.transcriptPath, JSON.stringify({ version: 3, items }))

  // 1. In-place text edits apply to editable tool output; human input stays protected.
  let doc = read()
  doc.items[2].content[0].text = 'ok'
  write(doc.items)
  state.applyPendingEdit()
  assert.deepEqual(session.deriveMessages().map(message => message.role), ['user', 'assistant', 'tool', 'user', 'assistant'])
  assert.equal(session.deriveMessages()[0].content[0].text, 'original task')
  assert.equal(session.deriveMessages()[2].content[0].text, 'ok', state.notes.join(' | '))
  assert.ok(state.transaction)
  state.acceptTransaction({ seq: 9999 })

  // 2. A DSH replacement in an unrelated range detects and re-anchors
  // an edit even if it has not been read from disk yet.
  doc = read()
  doc.items[2].content[0].text = 'conflict edit'
  write(doc.items)
  const summaryEvent = session.append('user/message', user('old A'), { surfaceOp: { op: 'replace', startSeq: session.surface.nodes[0], endSeq: session.surface.nodes[0] }, sourceEventSeqs: [session.surface.nodes[0]] })
  state.onSessionEvent(summaryEvent)
  assert.ok(state.editedPending, 'non-overlapping DSH replacement must not discard the pending edit')
  state.applyPendingEdit()
  assert.equal(session.deriveMessages()[2].content[0].text, 'conflict edit')

  // 3. API rejection rolls the edits back exactly.
  const request = code => state.onRequestError({ failure: { status: 400, code, message: 'invalid message content' } }, () => 'delegate')
  assert.equal(await request('CONTEXT_WINDOW_EXCEEDED'), 'delegate')
  assert.deepEqual(await request('INVALID_REQUEST'), { kind: 'retry' })
  assert.equal(session.deriveMessages()[2].content[0].text, 'ok')

  // 4. A pending transaction survives reconstruction and can still roll back.
  doc = read()
  doc.items[2].content[0].text = 'restart-edited'
  write(doc.items)
  state.applyPendingEdit()
  assert.equal(session.deriveMessages()[2].content[0].text, 'restart-edited')
  harness.detach(agent)
  await harness.attach(agent)
  state = harness.states.get(agent)
  assert.ok(state.transaction, 'pending transaction must be reloaded')
  assert.deepEqual(await request('INVALID_REQUEST'), { kind: 'retry' })
  assert.equal(session.deriveMessages()[2].content[0].text, 'ok')

  // 5. A model-authored summary folds a balanced range into one user message.
  doc = read()
  const exchange = doc.items.slice(1, 3)
  write([doc.items[0], { role: 'user', content: [textBlock('Summary of the first tool exchange.')], summary_of: exchange.map(item => item.ref) }, ...doc.items.slice(3)])
  state.applyPendingEdit()
  assert.equal(session.deriveMessages()[0].content[0].text, 'old A')
  assert.equal(session.deriveMessages()[1].content[0].text, 'Summary of the first tool exchange.', state.notes.join(' | '))
  assert.equal(session.deriveMessages()[2].role, 'user')
  assert.equal(session.deriveMessages()[2].content[0].text, 'recent request')

  // 6. Overlapping or malformed summaries are rejected without mutating history.
  const before = session.deriveMessages().length
  assert.throws(() => {
    doc = read()
    planEdits(session, [{ role: 'user', content: [textBlock('bad')], summary_of: [doc.items[0].ref] }])
  }, /protected/)
  assert.equal(session.deriveMessages().length, before)

  // 7. Rejecting a summary falls back to one data checkpoint, never a broken surface.
  assert.deepEqual(await request('INVALID_REQUEST'), { kind: 'retry' })
  assert.equal(session.deriveMessages()[0].content[0].text, 'old A')
  assert.match(session.deriveMessages()[1].content[0].text, /restored an earlier context segment/)

  harness.dispose()
})

test('preset switching mounts and unmounts the harness', { skip: !root }, async () => {
  const load = name => import(pathToFileURL(path.join(root, `dsh-${name}/lib/index.js`)))
  const { Session } = await load('session-store')
  const { ArraySessionData } = await load('session-data')
  const session = Session.fromData(new ArraySessionData({ header: { id: 'switch', agentPreset: 'standard' }, events: [], inheritedEventCount: 0 }, {}), { mode: 'create' })
  const home = fs.mkdtempSync(path.join(process.cwd(), '.freehand-switch-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const agent = { session, ctx: { on: () => () => {} } }
    const harness = new FreeHandHarness({ get: () => undefined })
    await harness.sync(agent, 'freehand')
    assert.ok(harness.states.has(agent))
    await harness.sync(agent, 'standard')
    assert.equal(harness.states.has(agent), false)
    harness.dispose()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  }
})

async function sessionFixture(id, cwd) {
  const load = name => import(pathToFileURL(path.join(root, `dsh-${name}/lib/index.js`)))
  const { Session } = await load('session-store')
  const { ArraySessionData } = await load('session-data')
  const header = { id, ...(cwd ? { cwd } : {}), agentPreset: 'freehand' }
  return Session.fromData(new ArraySessionData({ header, events: [], inheritedEventCount: 0 }, {}), { mode: 'create' })
}

test('summary shadows hidden notices, protects instructions and cannot cross developer nodes', { skip: !root }, async () => {
  const session = await sessionFixture('summary-boundaries')
  const append = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  append('user/message', user('old task'))
  append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'a', arguments: '{}' }] } })
  const notice = append('user/message', harnessMessage('[harness] context 10 tokens'))
  append('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [textBlock('long output')] }, callId: 'a' })
  const items = buildWorkingItems(session)
  const summary = (range, role = 'user') => ({ role, content: [textBlock('short summary')], summary_of: range.map(item => item.ref) })
  assert.equal(items[0].protected, true)
  assert.equal(items[2].editable, true)
  assert.throws(() => planEdits(session, [summary(items.slice(0, 1))]), /protected/)
  assert.throws(() => planEdits(session, [summary(items.slice(1), 'assistant'), items[0]]), /role user/)
  const { events } = applyPlan(session, planEdits(session, [items[0], summary(items.slice(1))]), { estimateMessage: () => 2 })
  assert.equal(events[0].data.shadowedTokenCount, 6)
  assert.ok(events[1].sourceEventSeqs.includes(notice.seq))
  assert.deepEqual(session.deriveMessages().map(message => message.content[0].text), ['old task', 'short summary'])

  const guarded = await sessionFixture('developer-boundary')
  const add = (type, data) => guarded.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('task'))
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'b', arguments: '{}' }] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'b', content: [textBlock('output')] }, callId: 'b' })
  add('developer/message', { message: { ...user('host instruction'), role: 'developer' } })
  add('assistant/message', { message: { role: 'assistant', content: [textBlock('done')] } })
  const guardedItems = buildWorkingItems(guarded)
  assert.throws(() => planEdits(guarded, [guardedItems[0], summary(guardedItems.slice(1))]), /protected DSH surface/)
})

test('single assistant summary rolls back as a checkpoint, with other text edits restored', { skip: !root }, async () => {
  const session = await sessionFixture('single-assistant')
  const add = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('first'))
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'z', arguments: '{}' }] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'z', content: [textBlock('long tool output')] }, callId: 'z' })
  add('assistant/message', { message: { role: 'assistant', content: [textBlock('an answer')] } })
  const [prompt, call, toolOut, answer] = buildWorkingItems(session)
  assert.equal(prompt.protected, true)
  assert.equal(toolOut.editable, true)
  const edited = [prompt, call, { ...toolOut, content: [textBlock('short output')] }, { role: 'user', content: [textBlock('answer summary')], summary_of: [answer.ref] }]
  let prepared
  const { events, replacements } = applyPlan(session, planEdits(session, edited), undefined, wal => {
    prepared = { replacements: wal }
    assert.equal(liveTransactionReplacements(session, prepared).length, 0, 'an uncommitted journal cannot roll back')
  })
  assert.equal(events.length, 2, 'no shadow-price claim without a meter')
  assert.deepEqual(liveTransactionReplacements(session, prepared), replacements)
  assert.equal(restoreTransaction(session, prepared), 2)
  const [, , restoredTool, checkpoint] = session.deriveMessages()
  assert.equal(restoredTool.content[0].text, 'long tool output')
  assert.equal(checkpoint.source.kind, 'freehand-restore')
  assert.match(checkpoint.content[0].text, /an answer/)
})

test('replayed transaction restores only surviving replacements', { skip: !root }, async () => {
  const session = await sessionFixture('partial-replay')
  const add = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('task'))
  add('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'a', arguments: '{}' }, { type: 'tool-call', name: 'pwsh', id: 'b', arguments: '{}' }] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [textBlock('first original')] }, callId: 'a' })
  add('tool/result', { message: { role: 'tool', toolCallId: 'b', content: [textBlock('second original')] }, callId: 'b' })
  const edited = buildWorkingItems(session).map(item => item.editable ? { ...item, content: [textBlock('edited')] } : item)
  const { replacements } = applyPlan(session, planEdits(session, edited))
  const seq = replacements[0].seq
  session.append('user/message', user('host summary'), { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })

  const load = name => import(pathToFileURL(path.join(root, `dsh-${name}/lib/index.js`)))
  const { Session } = await load('session-store')
  const { ArraySessionData } = await load('session-data')
  const events = JSON.parse(JSON.stringify(await session.readEvents()))
  const restored = Session.fromData(new ArraySessionData({ header: session.header, events, inheritedEventCount: 0 }, {}), { mode: 'restore' })
  assert.equal(restoreTransaction(restored, JSON.parse(JSON.stringify({ replacements }))), 1)
  const messages = restored.deriveMessages()
  assert.equal(messages.at(-2).content[0].text, 'host summary')
  assert.equal(messages.at(-1).content[0].text, 'second original')
})

test('Shell can edit a prior tool result while a new call is pending; overlapping edits are preserved separately', { skip: !root }, async t => {
  const session = await sessionFixture('shell-edit')
  const home = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-shell-edit-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.path
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    home.remove()
  })
  const emit = new Map()
  const meter = { measure: () => ({ surfaceTokens: 12, totalTokens: 24 }), contextPressure: () => ({ contextWindow: 100 }) }
  const agent = { session, ctx: { get: name => name === 'tokenMeter' ? meter : getService(name),
    on(name, cb) { emit.set(name, cb); return () => emit.delete(name) } } }
  const harness = new FreeHandHarness({ get: () => undefined })
  t.after(() => harness.dispose())
  const append = (type, data, surfaceOp = 'append', sourceEventSeqs) => {
    const event = session.append(type, data, { surfaceOp, ...sourceEventSeqs && { sourceEventSeqs } })
    emit.get('session/event')?.(session, event)
  }
  append('user/message', user('long task'))
  append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'a', arguments: '{}' }] } })
  append('tool/result', { message: { role: 'tool', toolCallId: 'a', content: result.content }, callId: 'a' })
  await harness.attach(agent)
  const state = harness.states.get(agent)
  assert.match(state.statusLine(), /context ~24\/100 \(24.0%\) tokens/)
  const edit = text => {
    const doc = JSON.parse(fs.readFileSync(state.transcriptPath))
    doc.items.find(item => item.tool_call_id === 'a').content = [textBlock(text)]
    fs.writeFileSync(state.transcriptPath, `\uFEFF${JSON.stringify(doc)}`)
  }
  append('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', id: 'b', arguments: '{}' }] } })
  edit('short output')
  append('tool/result', { message: { role: 'tool', toolCallId: 'b', content: [textBlock('second output')] }, callId: 'b' })
  await emit.get('agent/pre-step')({}, async () => {
    assert.equal(session.deriveMessages().find(message => message.role === 'tool' && message.toolCallId === 'a').content[0].text, 'short output', 'edit is visible to the downstream pressure check')
    return { kind: 'enter', messages: [] }
  })
  append('assistant/message', { message: { role: 'assistant', content: [textBlock('done')] } })
  edit('overlapping change')
  const seq = session.surface.nodes.find(nodeSeq => {
    const message = session.deriveEventMessage(session.eventAt(nodeSeq))
    return message?.role === 'tool' && message.toolCallId === 'a'
  })
  append('user/message', user('host summary'), { op: 'replace', startSeq: seq, endSeq: seq }, [seq])
  state.applyPendingEdit()
  assert.equal(session.deriveMessages()[2].content[0].text, 'host summary')
  const backup = fs.readdirSync(state.stateDir).find(name => name.endsWith('.unmerged'))
  assert.ok(backup)
  assert.match(fs.readFileSync(path.join(state.stateDir, backup), 'utf8'), /overlapping change/)
})

test('V3.2 keeps the active copy in the session workspace and retains the old copy on relocation', { skip: !root }, async t => {
  const workspace = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-workspace-'))
  const otherWorkspace = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-workspace-next-'))
  const home = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.path
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    home.remove()
    workspace.remove()
    otherWorkspace.remove()
  })
  let cwd = workspace.path
  const workingDirectory = { get: () => cwd }
  const session = await sessionFixture('workspace-layout')
  const sandboxPolicy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) }
  const ctx = { get: name => ({ workingDirectory, sandboxPolicy })[name], on: () => () => {} }
  const harness = new FreeHandHarness(ctx)
  t.after(() => harness.dispose())
  const agent = { session, ctx }
  await harness.attach(agent)
  const state = harness.states.get(agent)
  const first = path.join(workspace.path, '.freehand', 'sessions', 'workspace-layout', 'transcript.json')
  assert.equal(state.transcriptPath, first)
  assert.equal(harness.transcriptPathFor(session), first)
  assert.ok(fs.existsSync(first))
  assert.equal(fs.readFileSync(path.join(workspace.path, '.freehand', '.gitignore'), 'utf8'), '*\n')
  assert.equal(state.stateDir, path.join(home.path, 'freehand', 'sessions', 'workspace-layout', '.state'))
  assert.ok(fs.existsSync(path.join(state.stateDir, 'baseline.json')))
  assert.equal(fs.existsSync(path.join(state.stateDir, 'transcript.json')), false)

  cwd = otherWorkspace.path
  await state.onPreStep({}, async () => ({ kind: 'enter', messages: [] }))
  const moved = path.join(otherWorkspace.path, '.freehand', 'sessions', 'workspace-layout', 'transcript.json')
  assert.equal(state.transcriptPath, moved)
  assert.equal(harness.transcriptPathFor(session), moved)
  assert.ok(fs.existsSync(moved))
  assert.ok(fs.existsSync(first), 'the previous workspace copy is retained rather than deleted')
  assert.equal(fs.readFileSync(path.join(otherWorkspace.path, '.freehand', '.gitignore'), 'utf8'), '*\n')
})

test('V3.1 protects human and injected instructions while allowing editable tool output and own summaries', { skip: !root }, async () => {
  const session = await sessionFixture('protected-sources')
  const add = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('human requirement'))
  add('user/message', { id: randomUUID(), role: 'user', source: { kind: 'agent-instructions' }, content: [textBlock('Only read files.')] })
  add('user/message', { id: randomUUID(), role: 'user', source: { kind: 'runtime-context' }, content: [textBlock('Permission: read-only')] })
  add('assistant/message', { message: { role: 'assistant', content: [assistant.content[0]] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [textBlock('long output')] }, callId: 'a' })
  const items = buildWorkingItems(session)
  assert.deepEqual(items.slice(0, 3).map(item => [item.source, item.protected === true, item.editable]), [
    ['user', true, false],
    ['agent-instructions', true, false],
    ['runtime-context', true, false],
  ])
  assert.equal(items[3].role, 'assistant')
  assert.equal(items[3].editable, false)
  assert.equal(items[3].protected, undefined)
  assert.equal(items[4].editable, true)
  for (const index of [0, 1, 2]) {
    const altered = items.map((item, i) => i === index ? { ...item, content: [textBlock('changed')] } : item)
    assert.throws(() => planEdits(session, altered), /protected/)
  }
  const summary = refs => ({ role: 'user', content: [textBlock('summary')], summary_of: refs })
  assert.throws(() => planEdits(session, [summary(items.map(item => item.ref))]), /protected/)
  const { events } = applyPlan(session, planEdits(session, [items[0], items[1], items[2], summary([items[3].ref, items[4].ref])]))
  assert.equal(events.length, 1)
  assert.deepEqual(session.deriveMessages().map(message => message.role), ['user', 'user', 'user', 'user'])
  assert.equal(session.deriveMessages()[3].source.kind, 'freehand-summary')
  const after = buildWorkingItems(session)
  const own = after.find(item => item.summary === true)
  assert.equal(own.editable, true)
  assert.equal(own.protected, undefined)
  const ops = planEdits(session, after.map(item => item.summary ? { ...item, content: [textBlock('shorter summary')] } : item))
  assert.equal(ops.length, 1)
  assert.equal(ops[0].kind, 'text')
})

test('V3.1 accepted edits report estimated context reduction', { skip: !root }, async t => {
  const session = await sessionFixture('edit-impact')
  const add = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('task'))
  add('assistant/message', { message: { role: 'assistant', content: [assistant.content[0]] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [textBlock('long output')] }, callId: 'a' })
  const home = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-impact-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.path
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    home.remove()
  })
  const measurements = [{ totalTokens: 100 }, { totalTokens: 60 }]
  const meter = {
    measure: () => measurements.shift() ?? { totalTokens: 60 },
    contextPressure: () => ({ contextWindow: 1000 }),
  }
  const agent = { session, ctx: { get: name => name === 'tokenMeter' ? meter : getService(name), on: () => () => {} } }
  const harness = new FreeHandHarness({ get: () => undefined })
  t.after(() => harness.dispose())
  await harness.attach(agent)
  const state = harness.states.get(agent)
  const doc = JSON.parse(fs.readFileSync(state.transcriptPath))
  doc.items.find(item => item.tool_call_id === 'a').content = [textBlock('short')]
  fs.writeFileSync(state.transcriptPath, JSON.stringify(doc))
  state.applyPendingEdit()
  const note = state.notes.find(line => line.includes('transcript edit accepted'))
  assert.match(note, /context ~100 -> ~60 tokens \(40 fewer, 40\.0%\)/)
})

test('V3.2 isolates FreeHand tools to single SHELL including own-scope CUA registrations', { skip: !root }, async t => {
  const loadPkg = (pkg, subpath = 'lib/index.js') => import(pathToFileURL(path.join(root, '..', pkg, subpath)))
  const { Context } = await loadPkg('@deepseek-ai/cordis', 'lib/index.js')
  const { createScope } = await loadPkg('@deepseek-ai/dsh-scope', 'lib/index.js')
  const { default: ToolsPlugin } = await loadPkg('@deepseek-ai/dsh-tools', 'lib/index.js')
  const { NativeToolRegistry } = await loadPkg('@deepseek-ai/dsh-tools', 'lib/pipeline.js')

  const ctx = new Context()
  ctx.provide('systemPrompt', { section: () => () => {}, tools: () => () => {} })
  const fiber = ctx.plugin(ToolsPlugin)
  t.after(() => ctx.stop?.())
  await fiber.await()

  const rootRegistry = new NativeToolRegistry()
  ctx.tools.setRoot(rootRegistry)
  const dummyTool = name => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: value => [{ type: 'text', text: String(value) }] },
    execute: async () => name,
  })
  ctx.tools.register(dummyTool(SHELL))
  ctx.tools.register(dummyTool('session_telecom'))

  const sessionA = await sessionFixture('cua-freehand')
  const sessionB = await sessionFixture('cua-standard')
  sessionB.header.agentPreset = 'standard'

  const injectedCtx = await new Promise(resolve => ctx.inject(['tools'], resolve))
  const agentA = { session: sessionA }
  const agentB = { session: sessionB }
  agentA.ctx = createScope(injectedCtx, agentA).ctx
  agentB.ctx = createScope(injectedCtx, agentB).ctx

  // Simulate dsh-cua registering cua_run_code on each agent's own scope.
  const cuaScopeA = createScope(agentA.ctx, agentA)
  const cuaScopeB = createScope(agentB.ctx, agentB)
  cuaScopeA.ctx.get('tools').register(dummyTool('cua_run_code'))
  cuaScopeB.ctx.get('tools').register(dummyTool('cua_run_code'))

  const home = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-tools-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.path
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    home.remove()
  })

  const harness = new FreeHandHarness(ctx)
  t.after(() => harness.dispose())
  await harness.attach(agentA)

  const names = scope => ctx.tools.getAll(scope).map(tool => tool.name).sort()
  assert.deepEqual(names(agentA), [SHELL])
  assert.equal(ctx.tools.get('cua_run_code', agentA), undefined)
  assert.deepEqual(names(agentB), ['cua_run_code', SHELL, 'session_telecom'].sort())

  // Switching away from freehand restores agentA's original tool visibility,
  // and switching back to freehand re-isolates without reinstalling a root.
  await harness.sync(agentA, 'standard')
  assert.deepEqual(names(agentA), ['cua_run_code', SHELL, 'session_telecom'].sort())
  await harness.sync(agentA, 'freehand')
  assert.deepEqual(names(agentA), [SHELL])
})

test('V3.2 carries unapplied edits across directory relocation, handles round-trip and restart, respects read-only, and preserves target on archive failure', { skip: !root }, async t => {
  const session = await sessionFixture('relocate-p1')
  const add = (type, data) => session.append(type, data, { surfaceOp: 'append' })
  add('user/message', user('task'))
  add('assistant/message', { message: { role: 'assistant', content: [assistant.content[0]] } })
  add('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [textBlock('original output')] }, callId: 'a' })

  const home = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-p1-home-'))
  const dirA = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-p1-a-'))
  const dirB = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-p1-b-'))
  const dirRO = fs.mkdtempDisposableSync(path.join(process.cwd(), '.freehand-p1-ro-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.path
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    home.remove()
    dirA.remove()
    dirB.remove()
    dirRO.remove()
  })

  let mode = 'workspace-write'
  let workspaceRoot = dirA.path
  const sandboxPolicy = { resolve: () => ({ mode, workspaceRoot }) }
  let preStep = async () => ({ kind: 'enter', messages: [] })
  const agent = {
    session,
    ctx: {
      get: name => name === 'sandboxPolicy' ? sandboxPolicy : undefined,
      on: (event, listener) => {
        if (event === 'agent/pre-step') preStep = listener
        return () => {}
      },
    },
  }

  // 1. Edit in dirA, then relocate to dirB before pre-step: edit is carried to dirB and applied.
  const harness = new FreeHandHarness({ get: () => undefined })
  await harness.attach(agent)
  const state = harness.states.get(agent)
  const copyA = state.transcriptPath
  assert.ok(copyA.startsWith(dirA.path))
  const docA = JSON.parse(fs.readFileSync(copyA, 'utf8'))
  docA.items.find(item => item.tool_call_id === 'a').content = [textBlock('edited in A')]
  fs.writeFileSync(copyA, JSON.stringify(docA))

  workspaceRoot = dirB.path
  state.onSessionEvent({ type: 'workspace-root/change' })
  const copyB = state.transcriptPath
  assert.ok(copyB.startsWith(dirB.path))
  assert.ok(fs.existsSync(copyA), 'previous working copy is retained')
  assert.equal(JSON.parse(fs.readFileSync(copyB, 'utf8')).items.find(item => item.tool_call_id === 'a').content[0].text, 'edited in A')

  await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(session.deriveMessages()[2].content[0].text, 'edited in A')

  // 2. Round-trip back to dirA where a stale copy already exists: dirA copy is archived as .unmerged before overwrite.
  workspaceRoot = dirA.path
  state.onSessionEvent({ type: 'workspace-root/change' })
  const stateDir = path.join(home.path, 'freehand', 'sessions', 'relocate-p1', '.state')
  const unmergedAfterRoundTrip = fs.readdirSync(stateDir).filter(name => name.endsWith('.unmerged'))
  assert.equal(unmergedAfterRoundTrip.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(copyA, 'utf8')).items.find(item => item.tool_call_id === 'a').content[0].text, 'edited in A')

  // 3. Process restart after editing dirA while policy/cwd already points to dirB: unapplied edit in dirA is recovered via baseline.file.
  state.clearTransaction()
  const docA2 = JSON.parse(fs.readFileSync(copyA, 'utf8'))
  docA2.items.find(item => item.tool_call_id === 'a').content = [textBlock('edited in A before restart')]
  fs.writeFileSync(copyA, JSON.stringify(docA2))
  harness.dispose()

  workspaceRoot = dirB.path
  const harness2 = new FreeHandHarness({ get: () => undefined })
  t.after(() => harness2.dispose())
  await harness2.attach(agent)
  const state2 = harness2.states.get(agent)
  assert.ok(state2.transcriptPath.startsWith(dirB.path))
  await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(session.deriveMessages()[2].content[0].text, 'edited in A before restart')

  // 4. Read-only mode pauses without creating .freehand in the workspace.
  mode = 'read-only'
  workspaceRoot = dirRO.path
  state2.onSessionEvent({ type: 'sandbox/mode' })
  assert.equal(state2.copyActive, false)
  assert.equal(state2.transcriptPath, undefined)
  assert.equal(fs.existsSync(path.join(dirRO.path, '.freehand')), false)
  assert.ok(state2.notes.some(line => line.includes('transcript editing paused')))

  // 5. Archive failure on relocation preserves the existing target copy and pauses.
  mode = 'workspace-write'
  workspaceRoot = dirA.path
  fs.writeFileSync(copyA, JSON.stringify({ version: 3, items: [{ ref: 'stale', role: 'user', content: [textBlock('do not clobber')] }] }))
  state2.archiveUnmerged = () => { throw new Error('disk full') }
  state2.onSessionEvent({ type: 'workspace-root/change' })
  assert.equal(state2.copyActive, false)
  assert.equal(JSON.parse(fs.readFileSync(copyA, 'utf8')).items[0].content[0].text, 'do not clobber')
  assert.ok(state2.notes.some(line => line.includes('disk full')))
})
