/**
 * @module dsh-plugin-codex-bridge/inbox (host half)
 *
 * A file-drop relay: another process (an external agent driver such as codex)
 * writes one JSON file, and THIS Host — the one that actually owns the Session
 * and holds its writer lock — delivers it as a prompt.
 *
 * Why a relay instead of a direct call: a Session has exactly one writer. When
 * the desktop window has a Session open, that process holds `session.lock`, and
 * any other Host that tries to write it fails with `session/writer-held` (by
 * design — two writers would corrupt the log). The owning Host is the only party
 * that can deliver into it, so the message is dropped in a shared directory that
 * the owner watches. No credentials, no lock stealing, no second writer.
 *
 * Safety stance — this relay exists to hand work to the owner, never to disturb
 * it:
 *   - `mode: 'queue'` is the only delivery mode allowed by default: the prompt
 *     waits in the session inbox and is claimed at the next turn boundary, so a
 *     turn that is already running is untouched.
 *   - `mode: 'steer'` (interjecting into a running turn) is REJECTED unless
 *     `allowSteer` is explicitly enabled in the profile patch.
 *   - Nothing here cancels, interrupts, archives, renames or locks anything.
 *   - A failed delivery is recorded in a receipt and the request is consumed —
 *     it is never retried in a loop against a busy Session.
 *
 * Wire format — `$DSH_HOME/inbox/<anything>.json`:
 *   {
 *     "sessionId": "session-7502f96e-…",   // required
 *     "text": "…",                          // required, non-empty
 *     "mode": "queue",                      // optional, default "queue"
 *     "model": "deepseek-flash",            // optional model id or provider/model
 *     "reasoningEffort": "low",             // optional, validated against the live model catalog
 *     "id": "codex-2026-10-13-1",           // optional idempotency key (file name)
 *     "from": "codex"                       // optional, echoed into the receipt
 *   }
 *
 * A task-dispatch request creates/reuses a Workspace and a Session in THIS Host
 * and then queues the first prompt, so an external driver never needs a second
 * DSH host or its own DSH authentication:
 *   {
 *     "kind": "task",                       // opt-in request variant
 *     "workspace": "/absolute/path",        // required existing directory
 *     "title": "…",                         // optional session title
 *     "text": "…",                          // required, non-empty
 *     "mode": "queue",                      // optional, only "queue"
 *     "model": "deepseek-flash",            // optional exact model id or provider/model
 *     "reasoningEffort": "low",             // optional, validated against the live model catalog
 *     "id": "codex-task-…",                 // optional idempotency key (file name)
 *     "from": "codex"
 *   }
 *
 * Outcomes:
 *   receipts/<id>.json    one per consumed request: { ok, accepted, mode, … }
 *   archive/YYYY-MM/<id>.json  older receipts, kept for idempotency lookup
 *   rejected/<id>.json    malformed or refused requests, moved aside untouched
 *   sessions.json         refreshed index of deliverable Sessions (id/cwd/running)
 *
 * Different Sessions are processed with bounded concurrency
 * (`inbox.maxConcurrency`); requests for the same Session stay serialized.
 */

import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { createModelSelector } from './model-selection.js'

/** Defaults; the caller resolves `dir` (normally `<DSH_HOME>/inbox`). */
export const DEFAULT_INBOX = {
  enabled: true,
  dir: null,
  intervalMs: 1000,
  allowSteer: false,
  maxTextBytes: 200000,
  indexIntervalMs: 10000,
  deliveryTimeoutMs: 30000,
  maxConcurrency: 4,
  receiptRetentionDays: 30,
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

const workspaceIdOf = (item) => {
  if (item === null || typeof item !== 'object') return null
  if (typeof item.id === 'string' && item.id.length > 0) return item.id
  if (typeof item.workspaceId === 'string' && item.workspaceId.length > 0) return item.workspaceId
  return null
}

const clampInt = (value, fallback, min, max) => {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * Resolve the `inbox` block of the loader row defensively.
 *
 * @param raw - the row's `config.inbox` (any shape).
 * @returns the effective inbox config plus warnings for ignored keys.
 */
export const readInboxConfig = (raw) => {
  const warnings = []
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULT_INBOX }

  if (typeof input.enabled === 'boolean') cfg.enabled = input.enabled
  if (typeof input.dir === 'string' && input.dir.length > 0) cfg.dir = input.dir
  if (typeof input.allowSteer === 'boolean') cfg.allowSteer = input.allowSteer
  cfg.intervalMs = clampInt(input.intervalMs, DEFAULT_INBOX.intervalMs, 200, 600000)
  cfg.maxTextBytes = clampInt(input.maxTextBytes, DEFAULT_INBOX.maxTextBytes, 1, 10_000_000)
  cfg.indexIntervalMs = clampInt(input.indexIntervalMs, DEFAULT_INBOX.indexIntervalMs, 1000, 600000)
  cfg.deliveryTimeoutMs = clampInt(input.deliveryTimeoutMs, DEFAULT_INBOX.deliveryTimeoutMs, 1000, 600000)
  cfg.maxConcurrency = clampInt(input.maxConcurrency, DEFAULT_INBOX.maxConcurrency, 1, 32)
  cfg.receiptRetentionDays = clampInt(input.receiptRetentionDays, DEFAULT_INBOX.receiptRetentionDays, 0, 3650)

  for (const key of Object.keys(input)) {
    if (!(key in DEFAULT_INBOX) && key !== 'dir') warnings.push(`未知 inbox 配置项已忽略：${key}`)
  }
  return { cfg, warnings }
}

/** Write a file atomically so a reader never sees a half-written receipt. */
const writeJsonAtomic = (path, value) => {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * Build the relay.
 *
 * @param options.ctx - Cordis context (only `get` is used).
 * @param options.cfg - resolved inbox config.
 * @param options.log - `(level, message) => void`.
 */
export const createInbox = ({ ctx, cfg, log }) => {
  const dir = cfg.dir
  const receiptsDir = join(dir, 'receipts')
  const rejectedDir = join(dir, 'rejected')
  const archiveDir = join(dir, 'archive')
  const staleClaimMs = Math.max(cfg.deliveryTimeoutMs * 4, 5 * 60 * 1000)
  const receiptRetentionMs = cfg.receiptRetentionDays > 0 ? cfg.receiptRetentionDays * 86_400_000 : 0
  const archiveCheckMs = Math.min(3_600_000, Math.max(60_000, Math.floor(receiptRetentionMs / 4) || 60_000))
  const modelSelector = createModelSelector({ ctx })

  /** Features this Host can actually serve, published in `sessions.json`. */
  const capabilities = () => {
    const controller = ctx.get('sessionController')
    const registry = ctx.get('workspaceRegistry')
    const caps = []
    if (typeof controller?.prompt === 'function') caps.push('prompt')
    if (caps.includes('prompt') && typeof controller?.create === 'function'
      && typeof registry?.create === 'function') caps.push('task')
    if (caps.includes('prompt') && modelSelector.supported()) caps.push('modelSelection')
    return caps
  }

  let lastIndexAt = 0
  let emptyStreak = 0
  let lastArchiveAt = 0
  let resultSeq = 0
  let lastResultSeq = 0
  const activeConsumes = new Set()
  const activeTargets = new Set()
  const targetLocks = new Map()
  const archivedPaths = new Map()
  const stats = { consumed: 0, delivered: 0, rejected: 0, failed: 0, duplicates: 0, last: null }

  const ensureDirs = () => {
    for (const path of [dir, receiptsDir, rejectedDir, archiveDir]) {
      if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    }
  }

  /** Serialize delivery per target Session while allowing unrelated Sessions to run concurrently. */
  const withTargetLock = (key, fn) => {
    const previous = targetLocks.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    const guard = run.then(() => {}, () => {})
    targetLocks.set(key, guard)
    guard.finally(() => {
      if (targetLocks.get(key) === guard) targetLocks.delete(key)
    })
    return run
  }

  const findArchivedReceipt = (id) => {
    const fileName = `${id}.json`
    const walk = (directory) => {
      let entries = []
      try {
        entries = readdirSync(directory, { withFileTypes: true })
      } catch {
        return null
      }
      for (const entry of entries) {
        const full = join(directory, entry.name)
        if (entry.isFile() && entry.name === fileName) return full
        if (entry.isDirectory()) {
          const found = walk(full)
          if (found !== null) return found
        }
      }
      return null
    }
    return walk(archiveDir)
  }

  /** Idempotency lookup spans the hot receipt directory and the archive. */
  const findExistingReceipt = (id) => {
    const hot = join(receiptsDir, `${id}.json`)
    if (existsSync(hot)) return hot
    const cached = archivedPaths.get(id)
    if (typeof cached === 'string' && existsSync(cached)) return cached
    const archived = findArchivedReceipt(id)
    if (archived !== null) archivedPaths.set(id, archived)
    return archived
  }

  /**
   * Move old receipts out of the hot directory without deleting the durable
   * idempotency record. findExistingReceipt() still finds archived ids.
   */
  const archiveReceipts = (force = false) => {
    if (receiptRetentionMs === 0) return 0
    const now = Date.now()
    if (!force && now - lastArchiveAt < archiveCheckMs) return 0
    lastArchiveAt = now
    let names = []
    try {
      names = readdirSync(receiptsDir)
    } catch {
      return 0
    }
    let moved = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const from = join(receiptsDir, name)
      let info
      try {
        info = statSync(from)
        if (!info.isFile()) continue
      } catch {
        continue
      }
      if (now - info.mtimeMs < receiptRetentionMs) continue
      const id = name.slice(0, -'.json'.length)
      const month = new Date(info.mtimeMs).toISOString().slice(0, 7)
      const monthDir = join(archiveDir, month)
      const to = join(monthDir, name)
      try {
        mkdirSync(monthDir, { recursive: true, mode: 0o700 })
        if (existsSync(to)) continue
        renameSync(from, to)
        archivedPaths.set(id, to)
        moved += 1
      } catch { /* best effort; retry next pass */ }
    }
    if (moved > 0) {
      log('info', `workspace-sync inbox：已归档 ${moved} 条超过 ${cfg.receiptRetentionDays} 天的回执`)
    }
    return moved
  }

  /**
   * Claim pending requests by renaming them: rename is atomic, so two Hosts
   * watching the same directory can never both take the same file.
   * At most one pending request per target Session is claimed at a time, so
   * queued same-Session work cannot occupy the concurrency slots of other
   * Sessions while it waits behind its own target lock.
   */
  const targetKeyOfPending = (name) => {
    const fallbackId = name.slice(0, -'.json'.length)
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        const id = typeof raw.id === 'string' && REQUEST_ID.test(raw.id) ? raw.id : fallbackId
        if (raw.kind === 'task') return `task:${id}`
        if (typeof raw.sessionId === 'string' && raw.sessionId.length > 0) return `session:${raw.sessionId}`
      }
    } catch { /* let consume move malformed files to rejected/ */ }
    return `file:${name}`
  }

  const claim = (limit = Infinity, busyTargets = null) => {
    let names = []
    try {
      names = readdirSync(dir).sort()
    } catch {
      return []
    }
    const claimed = []
    const chosenTargets = new Set()
    for (const name of names) {
      if (claimed.length >= limit) break
      if (!name.endsWith('.json') || name.endsWith('.claim') || name === 'sessions.json') continue
      const targetKey = targetKeyOfPending(name)
      if (chosenTargets.has(targetKey)) continue
      if (busyTargets !== null && busyTargets.has(targetKey)) continue
      const from = join(dir, name)
      const to = `${from}.claim`
      try {
        if (!statSync(from).isFile()) continue
        renameSync(from, to)
        chosenTargets.add(targetKey)
        claimed.push({ id: name.slice(0, -'.json'.length), path: to, name, targetKey })
      } catch {
        /* another Host took it, or it vanished mid-scan */
      }
    }
    return claimed
  }

  const hasPendingRequests = () => {
    try {
      return readdirSync(dir).some((name) => name.endsWith('.json') && !name.endsWith('.claim') && name !== 'sessions.json')
    } catch {
      return false
    }
  }

  /**
   * A crash between claiming a file (`<name>.claim`) and writing its receipt
   * would otherwise strand the request forever: claim() ignores .claim files.
   * Once a claim is well past any live delivery deadline, publish an explicit
   * "interrupted, outcome unknown" receipt instead of silently losing it.
   */
  const recoverStaleClaims = () => {
    let names = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    const now = Date.now()
    for (const name of names) {
      if (!name.endsWith('.json.claim')) continue
      const from = join(dir, name)
      try {
        const info = statSync(from)
        if (!info.isFile() || now - info.mtimeMs < staleClaimMs) continue
      } catch {
        continue
      }
      const base = name.slice(0, -'.claim'.length)
      const id = base.slice(0, -'.json'.length)
      const receiptPath = join(receiptsDir, `${id}.json`)
      try {
        if (findExistingReceipt(id) !== null) {
          rmSync(from, { force: true })
          continue
        }
        const receipt = {
          ok: false,
          id,
          reason: 'delivery-interrupted',
          code: 'DELIVERY_INTERRUPTED',
          message: '宿主上次处理请求时中断，结果未知；请核对会话与回执后再决定，不要盲目重投',
          at: now,
        }
        writeJsonAtomic(receiptPath, receipt)
        renameSync(from, join(rejectedDir, base))
        stats.consumed += 1
        stats.failed += 1
        stats.last = receipt
        log('warn', `workspace-sync inbox：请求 ${id} 的处理被中断，已写入未知结果回执`)
      } catch { /* best effort; retry next tick */ }
    }
  }

  /** Validate one decoded request; returns `{ request }` or `{ reason }`. */
  const validate = (raw, fallbackId) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'not-an-object' }
    // `id` becomes a receipt filename below: never allow path separators or `..`.
    if (raw.id !== undefined && (typeof raw.id !== 'string' || !REQUEST_ID.test(raw.id))) return { reason: 'bad-id' }
    const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : fallbackId
    const kind = raw.kind === undefined ? 'prompt' : raw.kind
    if (kind !== 'prompt' && kind !== 'task') return { reason: 'bad-kind' }

    const { text } = raw
    if (typeof text !== 'string' || text.trim().length === 0) return { reason: 'empty-text' }
    if (Buffer.byteLength(text, 'utf8') > cfg.maxTextBytes) return { reason: 'text-too-long' }

    const mode = raw.mode === undefined ? 'queue' : raw.mode
    if (mode !== 'queue' && mode !== 'steer') return { reason: 'bad-mode' }
    if (mode === 'steer' && cfg.allowSteer !== true) return { reason: 'steer-disabled' }
    const from = typeof raw.from === 'string' ? raw.from.slice(0, 200) : null
    const clientTimeZone = typeof raw.clientTimeZone === 'string' ? raw.clientTimeZone : undefined
    let model
    if (raw.model !== undefined) {
      if (typeof raw.model !== 'string') return { reason: 'bad-model' }
      const trimmed = raw.model.trim()
      if (trimmed.length === 0 || trimmed.length > 200 || /[\s\u0000-\u001f]/.test(trimmed)) return { reason: 'bad-model' }
      model = trimmed
    }
    let reasoningEffort
    if (raw.reasoningEffort !== undefined) {
      if (typeof raw.reasoningEffort !== 'string') return { reason: 'bad-reasoning-effort' }
      const normalized = raw.reasoningEffort.trim().toLowerCase()
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(normalized)) return { reason: 'bad-reasoning-effort' }
      reasoningEffort = normalized
    }
    const modelOptions = {
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }

    if (kind === 'task') {
      const { workspace } = raw
      if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096 || !isAbsolute(workspace)) {
        return { reason: 'bad-workspace' }
      }
      if (mode !== 'queue') return { reason: 'bad-mode' }
      if (raw.title !== undefined
        && (typeof raw.title !== 'string' || raw.title.trim().length === 0 || raw.title.trim().length > 500)) {
        return { reason: 'bad-title' }
      }
      return {
        request: {
          id,
          kind: 'task',
          workspacePath: workspace,
          title: typeof raw.title === 'string' ? raw.title.trim() : null,
          text,
          mode,
          from,
          clientTimeZone,
          ...modelOptions,
        },
      }
    }

    const { sessionId } = raw
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { reason: 'bad-session-id' }
    return {
      request: {
        id,
        kind: 'prompt',
        sessionId,
        text,
        mode,
        from,
        clientTimeZone,
        ...modelOptions,
      },
    }
  }

  /** Live Session facts, used only to describe the target in the receipt. */
  const describeSession = async (sessionId) => {
    try {
      const controller = ctx.get('sessionController')
      const value = await controller?.list?.({}, undefined)
      const item = (value?.items ?? []).find((entry) => entry?.sessionId === sessionId)
      if (item === undefined) return { known: false, running: false }
      return {
        known: true,
        running: item.running === true,
        blank: item.blank === true,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
        cwd: typeof item.cwd === 'string' ? item.cwd : null,
      }
    } catch {
      return { known: null, running: null }
    }
  }

  const consume = async (claimed) => {
    const { id, path } = claimed
    const started = Date.now()
    let raw = null

    const returnDuplicate = (requestId, receiptPath) => {
      // `id` is the idempotency key. A consumed request leaves its receipt
      // behind; a retry reusing that id must never be delivered twice or
      // overwrite the original receipt with a later rejection.
      let existing = null
      try {
        existing = JSON.parse(readFileSync(receiptPath, 'utf8'))
      } catch { /* keep the duplicate observable even if the old receipt is unreadable */ }
      stats.consumed += 1
      stats.duplicates += 1
      try {
        rmSync(path, { force: true })
      } catch { /* best effort */ }
      const duplicate = {
        ...(existing !== null && typeof existing === 'object' ? existing : {}),
        id: requestId,
        duplicate: true,
      }
      log('warn', `workspace-sync inbox：请求 ${requestId} 已有回执，作为重复请求丢弃（未再次投递）`)
      return duplicate
    }

    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      // A malformed retry reusing a consumed id must not overwrite the original
      // receipt: the receipt is the durable idempotency/audit record.
      const existingReceiptPath = findExistingReceipt(id)
      if (existingReceiptPath !== null) return returnDuplicate(id, existingReceiptPath)
      stats.consumed += 1
      stats.rejected += 1
      const receipt = {
        ok: false, id, reason: 'unreadable-request', message: String(error?.message ?? error), at: started,
      }
      try {
        writeJsonAtomic(join(receiptsDir, `${id}.json`), receipt)
        renameSync(path, join(rejectedDir, `${id}.json`))
      } catch { /* best effort */ }
      log('warn', `workspace-sync inbox：请求 ${id} 无法解析，已移入 rejected/`)
      return receipt
    }

    // Check the receipt before full validation: a retry reusing a consumed id
    // must stay idempotent even if the retry body is malformed or different.
    const rawIsObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    const rawId = rawIsObject ? raw.id : undefined
    const candidateId = rawId !== undefined
      ? (typeof rawId === 'string' && REQUEST_ID.test(rawId) ? rawId : null)
      : id
    if (candidateId !== null) {
      const existingReceiptPath = findExistingReceipt(candidateId)
      if (existingReceiptPath !== null) return returnDuplicate(candidateId, existingReceiptPath)
    }

    const validated = validate(raw, id)
    if (validated.reason !== undefined) {
      stats.consumed += 1
      stats.rejected += 1
      // `id` from a valid request body is the sender's idempotency key; the
      // file name is only the fallback when the body has no usable id.
      const receiptId = candidateId !== null ? candidateId : id
      const requestedModelSelection = {}
      if (typeof raw?.model === 'string' && raw.model.trim().length > 0) {
        requestedModelSelection.model = raw.model.trim()
      }
      if (typeof raw?.reasoningEffort === 'string' && raw.reasoningEffort.trim().length > 0) {
        requestedModelSelection.reasoningEffort = raw.reasoningEffort.trim().toLowerCase()
      }
      const receipt = {
        ok: false,
        id: receiptId,
        reason: validated.reason,
        sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId : null,
        at: started,
        hint: validated.reason === 'steer-disabled'
          ? 'steer 默认禁用（会插话到正在跑的轮次）；如确需，在 profile patch 里设 inbox.allowSteer: true'
          : undefined,
        ...(Object.keys(requestedModelSelection).length > 0 ? { requestedModelSelection } : {}),
      }
      try {
        const rejectedReceiptPath = join(receiptsDir, `${receiptId}.json`)
        if (!existsSync(rejectedReceiptPath)) writeJsonAtomic(rejectedReceiptPath, receipt)
        renameSync(path, join(rejectedDir, `${receiptId}.json`))
      } catch { /* best effort */ }
      log('warn', `workspace-sync inbox：请求 ${receiptId} 被拒（${validated.reason}）`)
      return receipt
    }

    const { request } = validated
    const targetKey = request.kind === 'task' ? `task:${request.id}` : `session:${request.sessionId}`
    return withTargetLock(targetKey, async () => {
    const isTask = request.kind === 'task'
    let sessionId = isTask ? null : request.sessionId
    let workspaceId = null
    let resolvedWorkspacePath = null
    let appliedTitle = null
    const taskWarnings = []
    const textSha256 = isTask ? createHash('sha256').update(request.text, 'utf8').digest('hex') : null
    const modelRequested = request.model !== undefined || request.reasoningEffort !== undefined
    const requestedModelSelection = modelRequested
      ? {
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      : null
    let appliedModelSelection = null
    const modelReceiptFields = () => {
      if (!modelRequested) return {}
      return {
        requestedModelSelection,
        ...(appliedModelSelection === null ? {} : {
          modelSelection: appliedModelSelection.effective,
          model: appliedModelSelection.effective.model,
          reasoningEffort: appliedModelSelection.effective.reasoningEffort ?? null,
          previousModelSelection: appliedModelSelection.previous,
        }),
      }
    }
    let before = isTask ? { known: false, running: false } : { known: null, running: null }
    const controller = ctx.get('sessionController')
    // `prompt(request, signal)` opens with `signal.throwIfAborted()`, so it needs a
    // REAL AbortSignal — passing undefined fails before the Session is ever
    // reached. The signal also bounds a hung admission: without it a stuck call
    // would keep this relay's single in-flight slot forever.
    const abort = new AbortController()
    let timer = null
    // Aborting the signal is not enough on its own: a call that never settles
    // would leave this relay's single in-flight slot stuck forever. Race the
    // delivery against the deadline, and abort so the Host side also learns the
    // call was abandoned.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abort.abort(new Error('delivery timeout'))
        reject(new Error(`delivery timeout after ${cfg.deliveryTimeoutMs}ms`))
      }, cfg.deliveryTimeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
    })
    void deadline.catch(() => { /* handled by the race below */ })
    // Every Host interaction in this request is bounded: a hung list, create,
    // rename or prompt must not park the relay's single in-flight slot forever.
    const bounded = (promise) => Promise.race([promise, deadline])
    let receipt
    try {
      if (isTask) {
        const registry = ctx.get('workspaceRegistry')
        if (typeof registry?.create !== 'function') {
          throw Object.assign(new Error('workspaceRegistry.create 不可用'), { code: 'task-unsupported' })
        }
        if (typeof controller?.create !== 'function') {
          throw Object.assign(new Error('sessionController.create 不可用'), { code: 'task-unsupported' })
        }
        // Validate a requested model/effort before creating a Workspace or
        // Session, so an unsupported value causes no Host side effects.
        let modelPlan = null
        if (modelRequested) {
          modelPlan = await bounded(modelSelector.prepareForNew(requestedModelSelection))
        }
        let workspacePath
        try {
          workspacePath = realpathSync(request.workspacePath)
          if (!statSync(workspacePath).isDirectory()) throw new Error('not a directory')
        } catch {
          throw Object.assign(new Error(`工作区目录不可用：${request.workspacePath}`), { code: 'bad-workspace' })
        }
        resolvedWorkspacePath = workspacePath
        const workspace = await bounded(registry.create(workspacePath))
        workspaceId = workspaceIdOf(workspace)
        if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
          throw Object.assign(new Error('workspaceRegistry.create 未返回 workspace id'), { code: 'task-unsupported' })
        }
        const created = await bounded(controller.create({ workspaceId }))
        if (typeof created?.sessionId !== 'string' || created.sessionId.length === 0) {
          throw Object.assign(new Error('sessionController.create 未返回 sessionId'), { code: 'task-failed' })
        }
        sessionId = created.sessionId
        if (modelPlan !== null) {
          const agent = await bounded(modelSelector.resolveAgent(sessionId))
          appliedModelSelection = modelSelector.apply(agent, modelPlan)
        }
        if (request.title !== null) {
          if (typeof controller.rename === 'function') {
            try {
              await bounded(controller.rename({ sessionId, title: request.title }))
              appliedTitle = request.title
            } catch (error) {
              taskWarnings.push(`标题设置失败：${String(error?.message ?? error)}`)
            }
          } else {
            taskWarnings.push('当前 DSH 不支持 sessionController.rename，标题未设置')
          }
        }
        before = await bounded(describeSession(sessionId))
      } else {
        if (modelRequested) {
          const agent = await bounded(modelSelector.resolveAgent(request.sessionId))
          const modelPlan = await bounded(modelSelector.prepareForAgent(agent, requestedModelSelection))
          appliedModelSelection = modelSelector.apply(agent, modelPlan)
        }
        before = await bounded(describeSession(request.sessionId))
      }
      if (typeof controller?.prompt !== 'function') throw new Error('sessionController.prompt 不可用')
      const accepted = await bounded(controller.prompt({
        requestId: request.id,
        sessionId,
        mode: request.mode,
        content: [{ type: 'text', text: request.text }],
        ...(request.clientTimeZone === undefined ? {} : { clientTimeZone: request.clientTimeZone }),
      }, abort.signal))
      stats.consumed += 1
      stats.delivered += 1
      receipt = {
        ok: true,
        id: request.id,
        kind: request.kind,
        accepted: accepted?.accepted === true,
        sessionId,
        ...(isTask ? {
          workspaceId,
          workspacePath: resolvedWorkspacePath ?? request.workspacePath,
          title: appliedTitle,
          textSha256,
          ...(taskWarnings.length > 0 ? { warnings: taskWarnings } : {}),
        } : {}),
        ...modelReceiptFields(),
        mode: request.mode,
        from: request.from,
        // `running: true` means the prompt is waiting for the current turn to
        // finish — it did NOT interrupt anything.
        targetRunning: before.running,
        targetKnown: before.known,
        queuedBehindRunningTurn: before.running === true && request.mode === 'queue',
        elapsedMs: Date.now() - started,
        at: started,
      }
      log('info', `workspace-sync inbox：已投递 ${request.id} → ${sessionId}`
        + `${before.running === true && request.mode === 'queue' ? '（目标正在跑，已排队等待本轮结束）' : ''}`)
    } catch (error) {
      stats.consumed += 1
      stats.failed += 1
      receipt = {
        ok: false,
        id: request.id,
        kind: request.kind,
        reason: abort.signal.aborted
          ? 'delivery-timeout'
          : error?.selectionFailure ? 'model-selection-failed' : isTask ? 'task-failed' : 'delivery-failed',
        code: error?.code ?? null,
        message: String(error?.message ?? error),
        sessionId,
        ...(isTask ? {
          workspaceId,
          workspacePath: resolvedWorkspacePath ?? request.workspacePath,
          title: appliedTitle,
          textSha256,
          ...(taskWarnings.length > 0 ? { warnings: taskWarnings } : {}),
        } : {}),
        ...modelReceiptFields(),
        ...(error?.details === undefined ? {} : { details: error.details }),
        mode: request.mode,
        from: request.from,
        targetRunning: before.running,
        targetKnown: before.known,
        at: started,
      }
      log('warn', `workspace-sync inbox：投递 ${request.id} 失败（${receipt.code ?? 'unknown'}）：${receipt.message}`)
    } finally {
      if (timer !== null) clearTimeout(timer)
    }

    try {
      writeJsonAtomic(join(receiptsDir, `${request.id}.json`), receipt)
      rmSync(path, { force: true })
    } catch { /* best effort */ }
    return receipt
    })
  }

  /**
   * Bounded-concurrency drain: requests for different Sessions proceed in
   * parallel while requests for one Session stay ordered. A slow request no
   * longer parks unrelated Sessions until its delivery timeout.
   */
  const drain = async (reason = 'timer') => {
    ensureDirs()
    archiveReceipts()
    recoverStaleClaims()
    // A request must survive a cold host: claiming it before the Session
    // service exists would turn a transient startup state into a permanent
    // "delivery failed" receipt. Leave every file untouched and retry next tick.
    const controller = ctx.get('sessionController')
    if (typeof controller?.prompt !== 'function') {
      log('warn', 'workspace-sync inbox：sessionController 尚未就绪，本轮不取件')
      return []
    }
    const local = []
    let claimedCount = 0
    const waitForSlot = async () => {
      while (activeConsumes.size >= cfg.maxConcurrency) {
        await Promise.race([...activeConsumes])
      }
    }
    while (hasPendingRequests()) {
      await waitForSlot()
      if (!hasPendingRequests()) break
      const capacity = Math.max(0, cfg.maxConcurrency - activeConsumes.size)
      let claimed = capacity > 0 ? claim(capacity, activeTargets) : []
      if (claimed.length === 0) {
        if (activeConsumes.size === 0) {
          claimed = claim(1, null)
          if (claimed.length === 0) break
        } else {
          // Pending files all belong to targets with active work; wait for a
          // target to free instead of occupying another Session's slot.
          await Promise.race([...activeConsumes])
          continue
        }
      }
      claimedCount += claimed.length
      for (const item of claimed) {
        activeTargets.add(item.targetKey)
        resultSeq += 1
        const seq = resultSeq
        const tracked = consume(item).then((result) => {
          if (seq >= lastResultSeq) {
            lastResultSeq = seq
            stats.last = result
          }
          return result
        })
        activeConsumes.add(tracked)
        tracked.then(
          () => {
            activeConsumes.delete(tracked)
            activeTargets.delete(item.targetKey)
          },
          () => {
            activeConsumes.delete(tracked)
            activeTargets.delete(item.targetKey)
          },
        )
        local.push(tracked)
      }
    }
    if (claimedCount > 0) log('info', `workspace-sync inbox[${reason}]：处理 ${claimedCount} 条`)
    return Promise.all(local)
  }

  /**
   * Refresh `sessions.json` — the index a sender reads instead of parsing DSH
   * internals. Throttled; a failure only means the previous file stays.
   *
   * An unavailable or cold `sessionController` writes NOTHING rather than an
   * empty index: a "0 sessions" file looks authoritative to a sender while
   * actually meaning "this Host is not ready yet", which is exactly the kind of
   * false fact a relay must never publish.
   */
  const refreshIndex = async (force = false) => {
    const now = Date.now()
    if (!force && now - lastIndexAt < cfg.indexIntervalMs) return
    lastIndexAt = now
    try {
      const controller = ctx.get('sessionController')
      if (typeof controller?.list !== 'function') {
        log('warn', 'workspace-sync inbox：sessionController 尚未就绪，本轮不写会话索引')
        lastIndexAt = 0
        return
      }
      const value = await controller.list({}, undefined)
      const items = (value?.items ?? []).map((item) => ({
        sessionId: item?.sessionId,
        cwd: typeof item?.cwd === 'string' ? item.cwd : null,
        running: item?.running === true,
        blank: item?.blank === true,
        updatedAt: typeof item?.updatedAt === 'number' ? item.updatedAt : null,
        origin: item?.origin ?? null,
      }))
      // A cold boot can answer with an empty list; retry eagerly for a while
      // instead of letting that answer stand for the next ten seconds.
      if (items.length === 0 && emptyStreak < 30) {
        emptyStreak += 1
        lastIndexAt = 0
      } else if (items.length > 0) {
        emptyStreak = 0
      }
      ensureDirs()
      writeJsonAtomic(join(dir, 'sessions.json'), {
        generatedAt: now,
        count: items.length,
        capabilities: capabilities(),
        sources: { sessionController: items.length },
        items,
      })
    } catch (error) {
      log('warn', `workspace-sync inbox：刷新会话索引失败：${String(error?.message ?? error)}`)
    }
  }

  const directoryStats = (directory) => {
    let count = 0
    let bytes = 0
    let oldestMs = null
    const walk = (current) => {
      let entries = []
      try {
        entries = readdirSync(current, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        let info
        try {
          info = statSync(full)
        } catch {
          continue
        }
        count += 1
        bytes += info.size
        if (oldestMs === null || info.mtimeMs < oldestMs) oldestMs = info.mtimeMs
      }
    }
    walk(directory)
    return {
      count,
      bytes,
      oldestAt: oldestMs === null ? null : new Date(oldestMs).toISOString(),
    }
  }

  const countStaleClaims = () => {
    const now = Date.now()
    let count = 0
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json.claim')) continue
        try {
          const info = statSync(join(dir, name))
          if (info.isFile() && now - info.mtimeMs >= staleClaimMs) count += 1
        } catch { /* race with recovery */ }
      }
    } catch { /* inbox may not exist yet */ }
    return count
  }

  const status = () => {
    let pending = 0
    try {
      pending = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.endsWith('.claim') && name !== 'sessions.json').length
    } catch { /* directory may not exist yet */ }
    return {
      dir,
      pending,
      staleClaims: countStaleClaims(),
      allowSteer: cfg.allowSteer,
      consumed: stats.consumed,
      delivered: stats.delivered,
      rejected: stats.rejected,
      failed: stats.failed,
      duplicates: stats.duplicates,
      capabilities: capabilities(),
      maxConcurrency: cfg.maxConcurrency,
      receiptRetentionDays: cfg.receiptRetentionDays,
      files: {
        receipts: directoryStats(receiptsDir),
        archive: directoryStats(archiveDir),
        rejected: directoryStats(rejectedDir),
      },
      last: stats.last,
    }
  }

  return { drain, refreshIndex, status, ensureDirs, archiveReceipts, dir }
}
