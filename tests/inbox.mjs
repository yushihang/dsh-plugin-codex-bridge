/**
 * Inbox (relay) harness for dsh-plugin-codex-bridge.
 *
 * Exercises the real `lib/inbox.js` against a mock Session controller and real
 * temporary directories: claim/consume/receipt behaviour, the steer refusal, and
 * every rejection path. Nothing here touches a live Session.
 *
 * Run: node tests/inbox.mjs
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInbox, readInboxConfig } from '../lib/inbox.js'

let passed = 0
const failures = []
const test = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push({ label, error })
    console.error(`FAIL  ${label}\n      ${error?.message ?? error}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'wsync-inbox-'))
let caseIndex = 0

/** Fresh inbox dir + mock controller for one case. */
const setup = ({
  config = {}, sessions = [], promptImpl = null, listImpl = null, workspaceCreateImpl = null,
  modelSetup = null, reuseDir = null,
} = {}) => {
  const dir = reuseDir ?? join(root, `case-${caseIndex += 1}`)
  mkdirSync(dir, { recursive: true })
  const calls = []
  const workspaceCreates = []
  const workspaces = new Map()
  const createdSessions = []
  const renames = []
  const modelCalls = []
  const agents = new Map()
  const selectionCopy = (value) => ({ ...value })
  const controller = {
    prompt: async (request, signal) => {
      // The real service's Remote wrapper opens with `signal.throwIfAborted()`,
      // so a missing signal fails before the Session is touched at all. Mirror
      // that here: the bug this guards against shipped once already.
      if (signal === undefined || typeof signal.throwIfAborted !== 'function') {
        throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')")
      }
      calls.push({ request, signal })
      if (promptImpl !== null) return promptImpl(request, calls.length)
      return { accepted: true }
    },
    list: async () => (listImpl !== null ? listImpl(sessions) : { items: sessions }),
    create: async (request) => {
      createdSessions.push(request)
      return { sessionId: `session-created-${createdSessions.length}` }
    },
    rename: async (request) => {
      renames.push(request)
      return { title: request.title, seq: 0 }
    },
  }
  const workspaceRegistry = {
    create: async (path) => {
      workspaceCreates.push(path)
      if (workspaceCreateImpl !== null) return workspaceCreateImpl(path, workspaceCreates)
      if (!workspaces.has(path)) {
        workspaces.set(path, {
          id: `workspace-${workspaces.size + 1}`,
          sessionIds: [],
          attachSession: async () => {},
        })
      }
      return workspaces.get(path)
    },
  }
  const logs = []
  const ctx = {
    get: (key) => {
      if (key === 'sessionController') return controller
      if (key === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
  }
  if (modelSetup !== null) {
    const catalog = modelSetup.providers
    const defaultSelection = modelSetup.defaultSelection
    const findModel = (provider, model) => (catalog[provider]?.models ?? []).find((entry) => entry.id === model)
    const makeAgent = (sessionId, initial) => {
      const state = { current: selectionCopy(initial) }
      agents.set(sessionId, state)
      return {
        model: {
          current: () => selectionCopy(state.current),
          select: (selection) => {
            modelCalls.push({ sessionId, selection: selectionCopy(selection) })
            state.current = selectionCopy(selection)
          },
        },
      }
    }
    for (const session of sessions) {
      if (typeof session?.sessionId !== 'string') continue
      makeAgent(session.sessionId, session.modelSelection ?? defaultSelection)
    }
    const originalCreate = controller.create
    controller.create = async (request) => {
      const created = await originalCreate(request)
      makeAgent(created.sessionId, defaultSelection)
      return created
    }
    controller.resolveAgent = async (sessionId) => {
      const state = agents.get(sessionId)
      if (state === undefined) {
        return { error: Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' }) }
      }
      return { agent: makeAgent(sessionId, state.current) }
    }
    const llm = {
      listProviders: () => Object.keys(catalog).map((id) => ({ id, name: catalog[id].name ?? id })),
      listModels: async (provider) => {
        const entry = catalog[provider]
        if (entry === undefined) {
          throw Object.assign(new Error(`provider "${provider}" is not registered`), { code: 'PROVIDER_UNKNOWN' })
        }
        return entry.models.map((model) => ({ provider, id: model.id, name: model.name ?? model.id }))
      },
      resolveModelInfo: async (provider, model) => {
        const entry = findModel(provider, model)
        if (entry === undefined) {
          throw Object.assign(new Error(`model "${provider}/${model}" not found`), { code: 'MODEL_NOT_FOUND' })
        }
        const efforts = entry.efforts ?? []
        return {
          provider, id: model, name: entry.name ?? model,
          ...(efforts.length === 0 ? {} : {
            reasoning: {
              efforts: efforts.map((id) => ({ id, name: id })),
              ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort }),
            },
          }),
        }
      },
      resolveCallConfig: async (selection) => {
        const entry = findModel(selection.provider, selection.model)
        if (entry === undefined) {
          throw Object.assign(new Error(`model "${selection.provider}/${selection.model}" not found`), { code: 'MODEL_NOT_FOUND' })
        }
        const efforts = entry.efforts ?? []
        let effort = selection.reasoningEffort
        if (effort !== undefined) {
          if (!efforts.includes(effort)) {
            throw Object.assign(
              new Error(`provider "${selection.provider}" model "${selection.model}" does not support reasoning effort "${effort}"`),
              { code: 'UNSUPPORTED_REASONING_EFFORT' },
            )
          }
        } else if (entry.defaultEffort !== undefined) {
          effort = entry.defaultEffort
        }
        return {
          provider: selection.provider,
          model: selection.model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }
      },
    }
    const agentDefaultModel = { currentSelection: () => selectionCopy(defaultSelection) }
    const originalGet = ctx.get
    ctx.get = (key) => {
      if (key === 'llm') return llm
      if (key === 'agentDefaultModel') return agentDefaultModel
      return originalGet(key)
    }
  }
  const { cfg } = readInboxConfig({ dir, intervalMs: 1000, ...config })
  const inbox = createInbox({ ctx, cfg, log: (level, message) => logs.push({ level, message }) })
  return {
    dir, inbox, calls, logs, controller, workspaceCreates, workspaces, createdSessions, renames,
    modelCalls, getSelection: (sessionId) => agents.get(sessionId)?.current ?? null,
    defaultSelection: () => (modelSetup === null ? null : { ...modelSetup.defaultSelection }),
  }
}

const drop = (dir, name, value) => {
  const path = join(dir, name)
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  return path
}

const receipt = (dir, id) => JSON.parse(readFileSync(join(dir, 'receipts', `${id}.json`), 'utf8'))

const MODEL_SETUP = {
  defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
  providers: {
    'deepseek-account': {
      name: 'DeepSeek Account',
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
        { id: 'deepseek-chat-nothink', name: 'NoThink', efforts: ['off'], defaultEffort: 'off' },
      ],
    },
    'other-provider': {
      name: 'Other',
      models: [{ id: 'other-model', name: 'Other', efforts: ['low', 'high'], defaultEffort: 'low' }],
    },
  },
}

try {
  await test('delivers a queued prompt with the exact request shape and writes a receipt', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'req-1.json', { sessionId: 'session-7502f96e-6e67-42dd-9994-ef3d51b4b326', text: '请修复 PR #10 的审查意见', from: 'codex' })
    const results = await inbox.drain('test')

    assert.equal(results.length, 1)
    assert.equal(calls.length, 1)
    const sent = calls[0].request
    assert.equal(sent.requestId, 'req-1')
    assert.equal(sent.sessionId, 'session-7502f96e-6e67-42dd-9994-ef3d51b4b326')
    assert.equal(sent.mode, 'queue')
    assert.deepEqual(sent.content, [{ type: 'text', text: '请修复 PR #10 的审查意见' }])

    const r = receipt(dir, 'req-1')
    assert.equal(r.ok, true)
    assert.equal(r.accepted, true)
    assert.equal(r.mode, 'queue')
    assert.equal(r.from, 'codex')

    // request consumed, no claim left behind
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.json') && name !== 'sessions.json'), [])
  })

  await test('a running target is queued behind its current turn, never interrupted', async () => {
    const { dir, inbox, calls } = setup({
      sessions: [{ sessionId: 'session-target', running: true, cwd: '/tmp/x', updatedAt: 1 }],
    })
    drop(dir, 'req-2.json', { sessionId: 'session-target', text: '第二轮修复' })
    await inbox.drain('test')

    assert.equal(calls.length, 1)
    assert.equal(calls[0].request.mode, 'queue', 'queue is the only non-disruptive mode')
    const r = receipt(dir, 'req-2')
    assert.equal(r.ok, true)
    assert.equal(r.targetRunning, true)
    assert.equal(r.queuedBehindRunningTurn, true)
  })

  await test('steer is refused unless explicitly enabled', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'req-3.json', { sessionId: 'session-target', text: '插一句', mode: 'steer' })
    await inbox.drain('test')

    assert.equal(calls.length, 0, 'a refused steer must never reach the Session')
    const r = receipt(dir, 'req-3')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'steer-disabled')
    assert.ok(existsSync(join(dir, 'rejected', 'req-3.json')), 'refused request is kept aside')
  })

  await test('steer is delivered when the owner opted in', async () => {
    const { dir, inbox, calls } = setup({ config: { allowSteer: true } })
    drop(dir, 'req-4.json', { sessionId: 'session-target', text: '插一句', mode: 'steer' })
    await inbox.drain('test')

    assert.equal(calls.length, 1)
    assert.equal(calls[0].request.mode, 'steer')
    assert.equal(receipt(dir, 'req-4').ok, true)
  })

  await test('rejects malformed and invalid requests without calling the Session', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'bad-json.json', '{ not json')
    drop(dir, 'bad-id.json', { sessionId: '../../etc/passwd', text: 'x' })
    drop(dir, 'bad-request-id.json', { id: '../../escape', sessionId: 'session-ok', text: 'x' })
    drop(dir, 'no-text.json', { sessionId: 'session-ok' })
    drop(dir, 'blank.json', { sessionId: 'session-ok', text: '   ' })
    drop(dir, 'bad-mode.json', { sessionId: 'session-ok', text: 'x', mode: 'interrupt' })
    await inbox.drain('test')

    assert.equal(calls.length, 0)
    assert.equal(receipt(dir, 'bad-json').reason, 'unreadable-request')
    assert.equal(receipt(dir, 'bad-id').reason, 'bad-session-id')
    assert.equal(receipt(dir, 'bad-request-id').reason, 'bad-id')
    assert.ok(!existsSync(join(dir, '..', 'escape.json')), 'a request id must never escape the inbox')
    assert.equal(receipt(dir, 'no-text').reason, 'empty-text')
    assert.equal(receipt(dir, 'blank').reason, 'empty-text')
    assert.equal(receipt(dir, 'bad-mode').reason, 'bad-mode')
    assert.equal(readdirSync(join(dir, 'rejected')).filter((n) => n.endsWith('.json')).length, 6)
  })

  await test('task request creates a workspace and session, names it, and queues the first prompt', async () => {
    const workspaceDir = join(root, 'task-workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const target = realpathSync(workspaceDir)
    const { dir, inbox, calls, workspaceCreates, createdSessions, renames } = setup()
    drop(dir, 'task-1.json', {
      kind: 'task', workspace: workspaceDir, title: '审查并修复', text: '修复这个问题并补测试。', from: 'codex',
    })
    const results = await inbox.drain('test')

    assert.equal(results.length, 1)
    assert.deepEqual(workspaceCreates, [target], 'workspace must be canonicalized and created/reused through the registry')
    assert.deepEqual(createdSessions, [{ workspaceId: 'workspace-1' }])
    assert.deepEqual(renames, [{ sessionId: 'session-created-1', title: '审查并修复' }])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].request.sessionId, 'session-created-1')
    assert.equal(calls[0].request.requestId, 'task-1')
    assert.equal(calls[0].request.mode, 'queue')
    assert.deepEqual(calls[0].request.content, [{ type: 'text', text: '修复这个问题并补测试。' }])

    const r = receipt(dir, 'task-1')
    assert.equal(r.ok, true)
    assert.equal(r.accepted, true)
    assert.equal(r.kind, 'task')
    assert.equal(r.sessionId, 'session-created-1')
    assert.equal(r.workspaceId, 'workspace-1')
    assert.equal(r.workspacePath, target)
    assert.equal(r.title, '审查并修复')
    assert.match(r.textSha256, /^[0-9a-f]{64}$/)
  })

  await test('a reused request id is idempotent and never creates a second session or prompt', async () => {
    const workspaceDir = join(root, 'task-idempotent')
    mkdirSync(workspaceDir, { recursive: true })
    const { dir, inbox, calls, createdSessions } = setup()
    drop(dir, 'task-dup.json', { kind: 'task', workspace: workspaceDir, text: '第一次', from: 'codex' })
    await inbox.drain('test')
    const firstReceipt = receipt(dir, 'task-dup')

    drop(dir, 'task-dup.json', { kind: 'task', workspace: workspaceDir, text: '第二次（不应投递）', from: 'codex' })
    const results = await inbox.drain('test')

    assert.equal(createdSessions.length, 1, 'duplicate id must not create another session')
    assert.equal(calls.length, 1, 'duplicate id must not prompt again')
    assert.equal(receipt(dir, 'task-dup').textSha256, firstReceipt.textSha256, 'original receipt must stay authoritative')
    assert.equal(results[0].duplicate, true)
    assert.equal(inbox.status().duplicates, 1)

    // Even a malformed retry reusing the id must not overwrite the original receipt.
    drop(dir, 'task-dup.json', { kind: 'task', id: 'task-dup', workspace: workspaceDir, text: '   ' })
    const malformedRetry = await inbox.drain('test')
    assert.equal(malformedRetry[0].duplicate, true)
    assert.equal(receipt(dir, 'task-dup').ok, true)
    assert.equal(receipt(dir, 'task-dup').textSha256, firstReceipt.textSha256)
    assert.equal(calls.length, 1)
  })

  await test('task requests are validated before touching the host', async () => {
    const { dir, inbox, calls, createdSessions } = setup()
    drop(dir, 'task-bad-workspace.json', { kind: 'task', workspace: 'relative/path', text: 'x' })
    drop(dir, 'task-bad-title.json', { kind: 'task', workspace: root, title: '   ', text: 'x' })
    drop(dir, 'task-steer.json', { kind: 'task', workspace: root, text: 'x', mode: 'steer' })
    drop(dir, 'task-bad-kind.json', { kind: 'other', workspace: root, text: 'x' })
    drop(dir, 'task-missing-dir.json', { kind: 'task', workspace: join(root, 'does-not-exist'), text: 'x' })
    await inbox.drain('test')

    assert.equal(calls.length, 0)
    assert.equal(createdSessions.length, 0)
    assert.equal(receipt(dir, 'task-bad-workspace').reason, 'bad-workspace')
    assert.equal(receipt(dir, 'task-bad-title').reason, 'bad-title')
    assert.equal(receipt(dir, 'task-steer').reason, 'steer-disabled')
    assert.equal(receipt(dir, 'task-bad-kind').reason, 'bad-kind')
    const missing = receipt(dir, 'task-missing-dir')
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'task-failed')
    assert.equal(missing.code, 'bad-workspace')
  })

  await test('task requests fail cleanly on a host without session creation', async () => {
    const workspaceDir = join(root, 'task-unsupported')
    mkdirSync(workspaceDir, { recursive: true })
    const { dir, inbox, calls, controller } = setup()
    delete controller.create
    drop(dir, 'task-old-host.json', { kind: 'task', workspace: workspaceDir, text: 'x' })
    await inbox.drain('test')

    assert.equal(calls.length, 0)
    const r = receipt(dir, 'task-old-host')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'task-failed')
    assert.equal(r.code, 'task-unsupported')
  })

  await test('a delivery failure is recorded with its code and never retried', async () => {
    const { dir, inbox, calls } = setup({
      promptImpl: () => {
        const error = new Error('session is held by another writer')
        error.code = 'session/writer-held'
        throw error
      },
    })
    drop(dir, 'req-5.json', { sessionId: 'session-target', text: 'x' })
    await inbox.drain('test')
    await inbox.drain('test')

    assert.equal(calls.length, 1, 'a consumed request is not retried on the next pass')
    const r = receipt(dir, 'req-5')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'delivery-failed')
    assert.equal(r.code, 'session/writer-held')
  })

  await test('a malformed retry for a consumed id never overwrites the original receipt', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'stable-1.json', { sessionId: 'session-target', text: 'first' })
    await inbox.drain('test')
    const receiptPath = join(dir, 'receipts', 'stable-1.json')
    const original = readFileSync(receiptPath, 'utf8')

    drop(dir, 'stable-1.json', '{ not json')
    const results = await inbox.drain('test')
    assert.equal(results[0].duplicate, true)
    assert.equal(results[0].ok, true)
    assert.equal(readFileSync(receiptPath, 'utf8'), original, 'the original accepted receipt stays authoritative')
    assert.equal(calls.length, 1)
  })

  await test('a rejected request is receipted under its declared id even when the filename differs', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'wire-name.json', { id: 'declared-id', sessionId: 'session-ok', text: 'x', mode: 'steer' })
    const results = await inbox.drain('test')
    assert.equal(results[0].id, 'declared-id')
    assert.equal(receipt(dir, 'declared-id').reason, 'steer-disabled')
    assert.ok(existsSync(join(dir, 'rejected', 'declared-id.json')))
    assert.ok(!existsSync(join(dir, 'receipts', 'wire-name.json')))
    assert.equal(calls.length, 0)
  })

  await test('a hung session list times out and does not park the relay', async () => {
    let listCalls = 0
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 1000 },
      listImpl: (sessions) => {
        listCalls += 1
        return listCalls === 1 ? new Promise(() => {}) : { items: sessions }
      },
    })
    const keepAlive = setInterval(() => {}, 50)
    try {
      drop(dir, 'hung-list.json', { sessionId: 'session-target', text: 'first' })
      const first = await inbox.drain('test')
      assert.equal(first[0].ok, false)
      assert.equal(first[0].reason, 'delivery-timeout')

      drop(dir, 'after-hung-list.json', { sessionId: 'session-target', text: 'second' })
      const second = await inbox.drain('test')
      assert.equal(second[0].ok, true)
      assert.equal(calls.length, 1)
    } finally {
      clearInterval(keepAlive)
    }
  })

  await test('a hung task workspace create times out and releases the relay slot', async () => {
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 1000 },
      workspaceCreateImpl: (path, creates) => (creates.length === 1
        ? new Promise(() => {})
        : Promise.resolve({ id: 'workspace-after-timeout' })),
    })
    const keepAlive = setInterval(() => {}, 50)
    try {
      drop(dir, 'task-hang.json', { kind: 'task', workspace: root, title: '会卡住', text: '创建会话' })
      const first = await inbox.drain('test')
      assert.equal(first[0].ok, false)
      assert.equal(first[0].reason, 'delivery-timeout')
      assert.equal(first[0].kind, 'task')

      drop(dir, 'after-task-hang.json', { sessionId: 'session-target', text: '下一条' })
      const second = await inbox.drain('test')
      assert.equal(second[0].ok, true)
      assert.equal(calls.length, 1)
    } finally {
      clearInterval(keepAlive)
    }
  })

  await test('a hung delivery times out and does not block the relay', async () => {
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 1000 },
      promptImpl: (request, n) => (n === 1 ? new Promise(() => {}) : { accepted: true }),
    })
    // The deadline timer is `unref()`d on purpose (it must not hold a real app
    // open). In a test process that also lets Node decide the loop is idle and
    // exit on the unsettled top-level await, so keep the loop alive here.
    const keepAlive = setInterval(() => {}, 50)
    try {
      drop(dir, 'hang-1.json', { sessionId: 'session-target', text: '会卡住的这条' })
      const first = await inbox.drain('test')
      assert.equal(first[0].reason, 'delivery-timeout')
      assert.match(first[0].message, /delivery timeout/)

      drop(dir, 'ok-2.json', { sessionId: 'session-target', text: '下一条' })
      const second = await inbox.drain('test')
      assert.equal(second[0].ok, true, 'the single in-flight slot is released again')
      assert.equal(calls.length, 2)
    } finally {
      clearInterval(keepAlive)
    }
  })

  await test('a claimed file is invisible, and concurrent drains share one pass', async () => {
    const { dir, inbox, calls } = setup()
    writeFileSync(join(dir, 'inflight.json.claim'), JSON.stringify({ sessionId: 'session-x', text: 'x' }))
    drop(dir, 'req-6.json', { sessionId: 'session-target', text: '一次' })

    const first = inbox.drain('test')
    const second = inbox.drain('test')
    await Promise.all([first, second])

    assert.equal(calls.length, 1, 'the same pass must not deliver twice')
    assert.ok(existsSync(join(dir, 'inflight.json.claim')), 'a foreign claim is left alone')
  })

  await test('a stale claim is finalized with an interrupted receipt instead of staying stuck', async () => {
    const { dir, inbox, calls } = setup()
    const stalePath = join(dir, 'stale.json.claim')
    writeFileSync(stalePath, JSON.stringify({ sessionId: 'session-x', text: 'x' }))
    const old = new Date(Date.now() - 20 * 60 * 1000)
    utimesSync(stalePath, old, old)

    const results = await inbox.drain('test')
    assert.deepEqual(results, [])
    const r = receipt(dir, 'stale')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'delivery-interrupted')
    assert.ok(!existsSync(stalePath), 'the stale claim is no longer stranded in the inbox')
    assert.ok(existsSync(join(dir, 'rejected', 'stale.json')))
    assert.equal(calls.length, 0)
  })

  await test('refreshIndex publishes the deliverable session list', async () => {
    const { dir, inbox } = setup({
      sessions: [
        { sessionId: 'session-a', cwd: '/tmp/a', running: false, blank: false, updatedAt: 111 },
        { sessionId: 'session-b', cwd: '/tmp/b', running: true, blank: true, updatedAt: 222 },
      ],
    })
    await inbox.refreshIndex(true)
    const index = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))
    assert.equal(index.count, 2)
    assert.deepEqual(index.capabilities, ['prompt', 'task'])
    assert.deepEqual(index.items.map((item) => item.sessionId), ['session-a', 'session-b'])
    assert.equal(index.items[1].running, true)
  })

  await test('status counts what happened and what is pending', async () => {
    const { dir, inbox } = setup()
    drop(dir, 'req-7.json', { sessionId: 'session-target', text: 'ok' })
    drop(dir, 'req-8.json', { sessionId: 'session-target', text: 'x', mode: 'steer' })
    assert.equal(inbox.status().pending, 2)
    await inbox.drain('test')
    const status = inbox.status()
    assert.equal(status.delivered, 1)
    assert.equal(status.rejected, 1)
    assert.equal(status.pending, 0)
    // `last` is the most recently consumed request; req-8 (the refused steer) sorts last.
    assert.equal(status.last.ok, false)
    assert.equal(status.last.reason, 'steer-disabled')

    drop(dir, 'later.json', { sessionId: 'session-target', text: 'later' })
    assert.equal(inbox.status().pending, 1, 'a file dropped after the pass is pending again')
  })

  await test('publishes no index while the controller is unavailable', async () => {
    const dir = join(root, `case-${caseIndex += 1}`)
    mkdirSync(dir, { recursive: true })
    const { cfg } = readInboxConfig({ dir })
    const cold = createInbox({ ctx: { get: () => undefined }, cfg, log: () => {} })
    await cold.refreshIndex(true)
    assert.ok(!existsSync(join(dir, 'sessions.json')), 'an empty index would read as "there are no sessions"')

    const ready = createInbox({
      ctx: { get: (key) => (key === 'sessionController' ? { list: () => ({ items: [] }) } : undefined) },
      cfg,
      log: () => {},
    })
    await ready.refreshIndex(true)
    const index = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))
    assert.equal(index.count, 0)
    assert.deepEqual(index.sources, { sessionController: 0 }, 'the index names where its numbers came from')
  })

  await test('leaves pending requests untouched while the Session service is still booting', async () => {
    const dir = join(root, `case-${caseIndex += 1}`)
    mkdirSync(dir, { recursive: true })
    const { cfg } = readInboxConfig({ dir })
    const cold = createInbox({ ctx: { get: () => undefined }, cfg, log: () => {} })
    drop(dir, 'boot-request.json', { sessionId: 'session-target', text: '启动后再投递' })

    const first = await cold.drain('boot')
    assert.deepEqual(first, [])
    assert.ok(existsSync(join(dir, 'boot-request.json')), 'the request must not be claimed or failed while services are cold')
    assert.ok(!existsSync(join(dir, 'receipts', 'boot-request.json')))
  })

  await test('config parsing is defensive and reports ignored keys', () => {
    const { cfg, warnings } = readInboxConfig({ intervalMs: 10, allowSteer: 'yes', nope: 1 })
    assert.equal(cfg.intervalMs, 200, 'below the floor is clamped')
    assert.equal(cfg.allowSteer, false, 'a non-boolean is ignored')
    assert.ok(warnings.some((warning) => warning.includes('nope')))
    assert.equal(readInboxConfig(undefined).cfg.enabled, true)
    assert.equal(readInboxConfig({ maxConcurrency: 99 }).cfg.maxConcurrency, 32, 'concurrency is clamped')
    assert.equal(readInboxConfig({ maxConcurrency: 0 }).cfg.maxConcurrency, 1)
    assert.equal(readInboxConfig({ receiptRetentionDays: -1 }).cfg.receiptRetentionDays, 0)
    assert.equal(readInboxConfig({ receiptRetentionDays: 100000 }).cfg.receiptRetentionDays, 3650)
  })

  await test('a hung request for one Session does not block another Session', async () => {
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 1000, maxConcurrency: 4 },
      sessions: [{ sessionId: 'session-slow' }, { sessionId: 'session-fast' }],
      promptImpl: (request) => (request.sessionId === 'session-slow'
        ? new Promise(() => {})
        : Promise.resolve({ accepted: true })),
    })
    const keepAlive = setInterval(() => {}, 50)
    try {
      drop(dir, 'a-slow.json', { sessionId: 'session-slow', text: '会超时' })
      drop(dir, 'b-fast.json', { sessionId: 'session-fast', text: '应立即完成' })
      const started = Date.now()
      const drainPromise = inbox.drain('test')
      let fastAt = null
      while (Date.now() - started < 700) {
        if (existsSync(join(dir, 'receipts', 'b-fast.json'))) {
          fastAt = Date.now()
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(fastAt !== null, 'the fast Session should get a receipt before the slow timeout')
      assert.ok(fastAt - started < 500, `fast request took ${fastAt - started}ms; expected <500ms`)
      assert.ok(!existsSync(join(dir, 'receipts', 'a-slow.json')), 'the slow request is still pending')

      const results = await drainPromise
      const slow = results.find((entry) => entry.id === 'a-slow')
      assert.equal(slow.reason, 'delivery-timeout')
      assert.equal(calls.length, 2)
    } finally {
      clearInterval(keepAlive)
    }
  })

  await test('requests for the same Session remain serialized in claim order', async () => {
    const { dir, inbox, calls } = setup({
      sessions: [{ sessionId: 'session-same' }],
      promptImpl: async (request) => {
        if (request.requestId === 'a-first') await new Promise((resolve) => setTimeout(resolve, 60))
        return { accepted: true }
      },
    })
    drop(dir, 'a-first.json', { sessionId: 'session-same', text: 'first' })
    drop(dir, 'b-second.json', { sessionId: 'session-same', text: 'second' })
    const results = await inbox.drain('test')
    assert.deepEqual(calls.map((entry) => entry.request.requestId), ['a-first', 'b-second'])
    assert.equal(results.length, 2)
  })

  await test('queued requests for one Session do not fill slots and block another Session', async () => {
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 3000, maxConcurrency: 2 },
      sessions: [{ sessionId: 'session-busy' }, { sessionId: 'session-other' }],
      promptImpl: (request) => (request.sessionId === 'session-busy'
        ? new Promise((resolve) => setTimeout(() => resolve({ accepted: true }), 250))
        : Promise.resolve({ accepted: true })),
    })
    drop(dir, 'a-1.json', { sessionId: 'session-busy', text: '1' })
    drop(dir, 'a-2.json', { sessionId: 'session-busy', text: '2' })
    drop(dir, 'a-3.json', { sessionId: 'session-busy', text: '3' })
    drop(dir, 'b-other.json', { sessionId: 'session-other', text: 'other' })

    const started = Date.now()
    const drainPromise = inbox.drain('test')
    let otherAt = null
    while (Date.now() - started < 200) {
      if (existsSync(join(dir, 'receipts', 'b-other.json'))) {
        otherAt = Date.now()
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(otherAt !== null, 'the unrelated Session should complete while the same-Session queue runs')
    assert.ok(otherAt - started < 180, `unrelated Session waited ${otherAt - started}ms for same-Session queue`)

    const results = await drainPromise
    assert.equal(results.length, 4)
    assert.deepEqual(
      calls.filter((entry) => entry.request.sessionId === 'session-busy')
        .map((entry) => entry.request.requestId),
      ['a-1', 'a-2', 'a-3'],
    )
  })

  await test('old receipts are archived but duplicate lookup preserves idempotency', async () => {
    const { dir, inbox, calls } = setup({ config: { receiptRetentionDays: 1 } })
    drop(dir, 'arch-1.json', { sessionId: 'session-target', text: 'first' })
    await inbox.drain('test')
    const receiptPath = join(dir, 'receipts', 'arch-1.json')
    const original = readFileSync(receiptPath, 'utf8')
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    utimesSync(receiptPath, old, old)

    assert.equal(inbox.archiveReceipts(true), 1)
    assert.ok(!existsSync(receiptPath))
    const months = readdirSync(join(dir, 'archive'))
    assert.equal(months.length, 1)
    const archivedPath = join(dir, 'archive', months[0], 'arch-1.json')
    assert.ok(existsSync(archivedPath))
    assert.equal(readFileSync(archivedPath, 'utf8'), original, 'archiving must not rewrite the receipt')

    const restarted = setup({ reuseDir: dir, config: { receiptRetentionDays: 1 } })
    drop(dir, 'arch-1.json', { sessionId: 'session-target', text: 'different content' })
    const duplicate = await restarted.inbox.drain('test')
    assert.equal(duplicate[0].duplicate, true)
    assert.equal(duplicate[0].ok, true)
    assert.equal(restarted.calls.length, 0)
    assert.equal(calls.length, 1)

    drop(dir, 'arch-1.json', '{ not json')
    const malformed = await restarted.inbox.drain('test')
    assert.equal(malformed[0].duplicate, true)
    assert.equal(restarted.calls.length, 0)

    const status = restarted.inbox.status()
    assert.equal(status.files.receipts.count, 0)
    assert.equal(status.files.archive.count, 1)
    assert.equal(status.files.archive.oldestAt !== null, true)
    assert.equal(status.maxConcurrency, 4)
    assert.equal(status.receiptRetentionDays, 1)
  })

  await test('retention 0 disables archiving', () => {
    const { dir, inbox } = setup({ config: { receiptRetentionDays: 0 } })
    drop(dir, 'keep-hot.json', { sessionId: 'session-target', text: 'x' })
    // Archive is a no-op with retention disabled; create a receipt via drain asynchronously.
    return inbox.drain('test').then(() => {
      const receiptPath = join(dir, 'receipts', 'keep-hot.json')
      const old = new Date(Date.now() - 500 * 24 * 60 * 60 * 1000)
      utimesSync(receiptPath, old, old)
      assert.equal(inbox.archiveReceipts(true), 0)
      assert.ok(existsSync(receiptPath))
    })
  })

  await test('a retry with the same id after a timeout never dispatches twice', async () => {
    let callsCount = 0
    const { dir, inbox, calls } = setup({
      config: { deliveryTimeoutMs: 1000 },
      promptImpl: () => {
        callsCount += 1
        return callsCount === 1 ? new Promise(() => {}) : Promise.resolve({ accepted: true })
      },
    })
    const keepAlive = setInterval(() => {}, 50)
    try {
      drop(dir, 'timeout-retry.json', { sessionId: 'session-target', text: 'x' })
      const first = await inbox.drain('test')
      assert.equal(first[0].reason, 'delivery-timeout')
      drop(dir, 'timeout-retry.json', { sessionId: 'session-target', text: 'x' })
      const second = await inbox.drain('test')
      assert.equal(second[0].duplicate, true)
      assert.equal(second[0].reason, 'delivery-timeout')
      assert.equal(calls.length, 1)
    } finally {
      clearInterval(keepAlive)
    }
  })

  await test('a restart after crash mid-claim writes an unknown receipt instead of replaying', async () => {
    const dir = join(root, `restart-crash-${caseIndex += 1}`)
    mkdirSync(dir, { recursive: true })
    const stalePath = join(dir, 'crash-1.json.claim')
    writeFileSync(stalePath, JSON.stringify({ sessionId: 'session-target', text: 'x' }))
    const old = new Date(Date.now() - 20 * 60 * 1000)
    utimesSync(stalePath, old, old)

    const restarted = setup({ reuseDir: dir })
    const results = await restarted.inbox.drain('test')
    assert.deepEqual(results, [])
    const r = receipt(dir, 'crash-1')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'delivery-interrupted')
    assert.equal(restarted.calls.length, 0)
    assert.ok(existsSync(join(dir, 'rejected', 'crash-1.json')))
  })

  await test('sessions index advertises modelSelection when the host supports it', async () => {
    const { dir, inbox } = setup({ modelSetup: MODEL_SETUP })
    await inbox.refreshIndex(true)
    const index = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))
    assert.deepEqual(index.capabilities, ['prompt', 'task', 'modelSelection'])
  })

  await test('task with reasoningEffort Low applies Low to the new Session only', async () => {
    const workspaceDir = join(root, 'task-low-workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const { dir, inbox, calls, modelCalls, createdSessions, getSelection, defaultSelection } = setup({ modelSetup: MODEL_SETUP })
    drop(dir, 'task-low.json', {
      kind: 'task', workspace: workspaceDir, title: '低思考', text: '实现并验证。', reasoningEffort: 'Low',
    })
    const results = await inbox.drain('test')

    assert.equal(results.length, 1)
    assert.equal(results[0].ok, true)
    assert.equal(createdSessions.length, 1)
    assert.equal(calls.length, 1)
    assert.deepEqual(modelCalls, [{
      sessionId: 'session-created-1',
      selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
    }])
    assert.deepEqual(getSelection('session-created-1'), {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    assert.deepEqual(defaultSelection(), MODEL_SETUP.defaultSelection, 'the profile default stays unchanged')
    const r = receipt(dir, 'task-low')
    assert.deepEqual(r.requestedModelSelection, { reasoningEffort: 'low' })
    assert.deepEqual(r.modelSelection, {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    assert.equal(r.model, 'deepseek-flash')
    assert.equal(r.reasoningEffort, 'low')
    assert.deepEqual(r.previousModelSelection, MODEL_SETUP.defaultSelection)
  })

  await test('send applies Low to an existing Session without touching others or the default', async () => {
    const sessions = [
      {
        sessionId: 'session-a',
        modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
      },
      {
        sessionId: 'session-b',
        modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
      },
    ]
    const { dir, inbox, calls, modelCalls, getSelection, defaultSelection } = setup({ sessions, modelSetup: MODEL_SETUP })
    drop(dir, 'send-low.json', { sessionId: 'session-a', text: '继续使用低推理。', reasoningEffort: 'low' })
    const results = await inbox.drain('test')

    assert.equal(results[0].ok, true)
    assert.equal(calls[0].request.sessionId, 'session-a')
    assert.deepEqual(modelCalls, [{
      sessionId: 'session-a',
      selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
    }])
    assert.deepEqual(getSelection('session-a'), {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    assert.deepEqual(getSelection('session-b'), {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
    })
    assert.deepEqual(defaultSelection(), MODEL_SETUP.defaultSelection)
    const r = receipt(dir, 'send-low')
    assert.deepEqual(r.modelSelection, {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    assert.equal(r.reasoningEffort, 'low')
  })

  await test('model-only selection preserves a compatible inherited effort and falls back otherwise', async () => {
    const sessions = [
      {
        sessionId: 'session-compatible',
        modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
      },
      {
        sessionId: 'session-incompatible',
        modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
      },
    ]
    const { dir, inbox, getSelection } = setup({ sessions, modelSetup: MODEL_SETUP })
    drop(dir, 'switch-pro.json', { sessionId: 'session-compatible', text: 'x', model: 'deepseek-v4-pro' })
    drop(dir, 'switch-nothink.json', {
      sessionId: 'session-incompatible', text: 'x', model: 'deepseek-account/deepseek-chat-nothink',
    })
    const results = await inbox.drain('test')
    const byId = new Map(results.map((entry) => [entry.id, entry]))

    assert.equal(byId.get('switch-pro').ok, true)
    assert.deepEqual(getSelection('session-compatible'), {
      provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max',
    })
    assert.deepEqual(byId.get('switch-pro').modelSelection, {
      provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max',
    })

    assert.equal(byId.get('switch-nothink').ok, true)
    assert.deepEqual(getSelection('session-incompatible'), {
      provider: 'deepseek-account', model: 'deepseek-chat-nothink',
    })
    assert.deepEqual(byId.get('switch-nothink').modelSelection, {
      provider: 'deepseek-account', model: 'deepseek-chat-nothink', reasoningEffort: 'off',
    })
  })

  await test('omitting model and effort leaves existing selection and default untouched', async () => {
    const sessions = [{
      sessionId: 'session-low',
      modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
    }]
    const { dir, inbox, calls, modelCalls, getSelection, defaultSelection } = setup({ sessions, modelSetup: MODEL_SETUP })
    drop(dir, 'send-default.json', { sessionId: 'session-low', text: '保持原配置。' })
    const results = await inbox.drain('test')

    assert.equal(results[0].ok, true)
    assert.equal(calls.length, 1)
    assert.equal(modelCalls.length, 0)
    assert.deepEqual(getSelection('session-low'), {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    assert.deepEqual(defaultSelection(), MODEL_SETUP.defaultSelection)
    assert.equal(results[0].modelSelection, undefined)
    assert.equal(results[0].requestedModelSelection, undefined)
  })

  await test('unsupported reasoning effort rejects a task before creating a Workspace or Session', async () => {
    const workspaceDir = join(root, 'task-bad-effort-workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const { dir, inbox, calls, workspaceCreates, createdSessions, modelCalls } = setup({ modelSetup: MODEL_SETUP })
    drop(dir, 'task-bad-effort.json', {
      kind: 'task', workspace: workspaceDir, text: 'x', reasoningEffort: 'minimal',
    })
    const results = await inbox.drain('test')

    assert.equal(results[0].ok, false)
    assert.equal(results[0].reason, 'model-selection-failed')
    assert.equal(results[0].code, 'unsupported-reasoning-effort')
    assert.match(results[0].message, /minimal/)
    assert.deepEqual(results[0].details.availableReasoningEfforts, ['off', 'low', 'high', 'max'])
    assert.equal(calls.length, 0)
    assert.equal(workspaceCreates.length, 0)
    assert.equal(createdSessions.length, 0)
    assert.equal(modelCalls.length, 0)
  })

  await test('unsupported model or effort on an existing Session rejects without changing it', async () => {
    const sessions = [{
      sessionId: 'session-target',
      modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
    }]
    const { dir, inbox, calls, modelCalls, getSelection } = setup({ sessions, modelSetup: MODEL_SETUP })
    drop(dir, 'send-bad-model.json', { sessionId: 'session-target', text: 'x', model: 'no-such-model' })
    drop(dir, 'send-bad-effort.json', { sessionId: 'session-target', text: 'x', reasoningEffort: 'minimal' })
    const results = await inbox.drain('test')
    const byId = new Map(results.map((entry) => [entry.id, entry]))

    assert.equal(byId.get('send-bad-model').ok, false)
    assert.equal(byId.get('send-bad-model').code, 'model-unavailable')
    assert.equal(byId.get('send-bad-effort').ok, false)
    assert.equal(byId.get('send-bad-effort').code, 'unsupported-reasoning-effort')
    assert.deepEqual(byId.get('send-bad-effort').details.availableReasoningEfforts, ['off', 'low', 'high', 'max'])
    assert.equal(calls.length, 0)
    assert.equal(modelCalls.length, 0)
    assert.deepEqual(getSelection('session-target'), {
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max',
    })
  })

  await test('host without modelSelection support fails clearly instead of silently delivering', async () => {
    const { dir, inbox, calls } = setup()
    drop(dir, 'prompt-no-model-support.json', {
      sessionId: 'session-target', text: 'x', reasoningEffort: 'low',
    })
    const results = await inbox.drain('test')

    assert.equal(results[0].ok, false)
    assert.equal(results[0].reason, 'model-selection-failed')
    assert.equal(results[0].code, 'model-selection-unsupported')
    assert.equal(calls.length, 0)
  })

  await test('repeating a model-selection request id never selects or dispatches twice', async () => {
    const workspaceDir = join(root, 'task-low-dup-workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const { dir, inbox, calls, modelCalls, createdSessions } = setup({ modelSetup: MODEL_SETUP })
    drop(dir, 'task-low-dup.json', {
      kind: 'task', workspace: workspaceDir, text: 'x', model: 'deepseek-flash', reasoningEffort: 'low',
    })
    await inbox.drain('test')
    drop(dir, 'task-low-dup.json', {
      kind: 'task', workspace: workspaceDir, text: 'x', model: 'deepseek-v4-pro', reasoningEffort: 'high',
    })
    const second = await inbox.drain('test')

    assert.equal(second[0].duplicate, true)
    assert.equal(second[0].model, 'deepseek-flash')
    assert.equal(second[0].reasoningEffort, 'low')
    assert.equal(calls.length, 1)
    assert.equal(createdSessions.length, 1)
    assert.equal(modelCalls.length, 1)
    assert.equal(modelCalls[0].selection.model, 'deepseek-flash')
    assert.equal(modelCalls[0].selection.reasoningEffort, 'low')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exitCode = 1
