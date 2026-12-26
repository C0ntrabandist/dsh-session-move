/**
 * Host half of the Session Move bundle.
 *
 * A Session's Workspace membership is validated against the immutable
 * `cwd` recorded in its Session header. DSH 0.3.0-rc.5 has no public "move to
 * another Workspace" operation, so this plugin owns the missing operation for
 * the bundled JSONL persistence backend: it drains and releases a live Agent,
 * re-homes the Session-owned log directory under the target project key,
 * rewrites only the header's `cwd` (event frames stay byte-identical), moves
 * the projection checkpoint to the same new identity, refreshes the Workspace
 * registry index, and finally updates workspace accounting through the
 * registry's public entity methods.
 */
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { encodeSegment, projectKey } from './lib/paths.js'
import { readLogHeader, rewriteHeaderCwd } from './lib/log-file.js'

const CHANNEL = '/session-move'
const ENDPOINT = 'move'
const EFFECT_META = Symbol.for('cordis.effect')
const SAFE_ID = /^[A-Za-z0-9._:-]+$/
const PROJECTION_DOMAIN = 'session_projcache'
const PROJECTION_TABLE = 'sessions'
const CURRENT_HEADER_VERSION = 4

export const name = 'session-move'
export const inject = [
  'connection',
  'sessions',
  'agents',
  'sessionPersistence',
  'workspaceRegistry',
  'sessionController',
]

class SessionMoveError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {unknown} [cause]
   */
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'SessionMoveError'
    this.code = code.startsWith('session-move/') ? code : `session-move/${code}`
  }
}

/** @param {string} code @param {string} message @param {unknown} [cause] */
function fail(code, message, cause) {
  return new SessionMoveError(code, message, cause)
}

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {unknown} value */
function isSafeId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && SAFE_ID.test(value)
}

/**
 * Validate the public RPC payload. Kept pure so it can be unit-tested without
 * constructing a Cordis context.
 * @param {unknown} payload
 * @returns {{ sessionId: string, targetWorkspaceId: string }}
 */
export function parseMoveRequest(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw fail('invalid-request', 'The move request must be a JSON object.')
  }
  const { sessionId, targetWorkspaceId } = /** @type {{ sessionId?: unknown, targetWorkspaceId?: unknown }} */ (payload)
  if (!isSafeId(sessionId)) {
    throw fail('invalid-request', 'The request does not name a valid session.')
  }
  if (!isSafeId(targetWorkspaceId)) {
    throw fail('invalid-request', 'The request does not name a valid target workspace.')
  }
  return { sessionId, targetWorkspaceId }
}

function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

function lifecycleEffectFor(ctx, sessionId) {
  const label = `agentLoop.lifecycle(${sessionId})`
  let runtimes
  try {
    runtimes = typeof ctx.registry?.values === 'function'
      ? ctx.registry.values()
      : ctx.registry?._internal?.values?.() ?? []
  } catch {
    return undefined
  }
  for (const runtime of runtimes) {
    const fibers = runtime?.fibers
    if (fibers === undefined || fibers === null) continue
    for (const fiber of fibers) {
      const disposables = fiber?._disposables
      if (disposables === undefined || disposables === null) continue
      for (const disposer of disposables) {
        if (typeof disposer !== 'function') continue
        if (disposer[EFFECT_META]?.label === label) return disposer
      }
    }
  }
  return undefined
}

function assertRegistryInternals(registry) {
  if (typeof registry?.replaceHeaderIndex !== 'function'
    || typeof registry?.indexLiveSessions !== 'function'
    || !(registry.headers instanceof Map)
    || !(registry.sessionPaths instanceof Map)) {
    throw fail(
      'unsupported-dsh',
      'This DeepSeek Harness version does not expose the workspace header-index refresh this move needs. No files were changed.',
    )
  }
}

/**
 * Rebuild the Workspace registry's cached header and canonical-cwd indexes from
 * persistence. The registry has no public refresh method; the move helper
 * requires the installed 0.3.0-rc.5 implementation and verifies the refreshed
 * entries itself.
 */
async function refreshRegistryIndex(ctx, registry) {
  assertRegistryInternals(registry)
  const snapshots = await ctx.sessionPersistence.list()
  await registry.replaceHeaderIndex(snapshots.map(snapshot => snapshot.header))
  await registry.indexLiveSessions()
  return snapshots
}

export function apply(ctx) {
  let disposed = false
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve()

  ctx.effect(() => () => {
    disposed = true
  }, 'session-move: request state')

  function warn(message, error) {
    const text = `session-move: ${message}${error === undefined ? '' : `: ${errorText(error)}`}`
    if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(text)
    else console.warn(text)
  }

  function enqueue(operation) {
    const run = tail.then(async () => {
      if (disposed) throw fail('unavailable', 'The session move plugin is shutting down.')
      return await operation()
    })
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  async function statSession(sessionId) {
    try {
      return await ctx.sessionPersistence.stat(sessionId)
    } catch (error) {
      throw fail('storage-unavailable', `Could not read session storage: ${errorText(error)}`, error)
    }
  }

  function planFor(id, snapshot, targetCwd) {
    const location = snapshot.location
    if (location === undefined || location === null || location.kind !== 'jsonl' || typeof location.path !== 'string') {
      throw fail(
        'unsupported-storage',
        'This version can move only sessions stored by the bundled JSONL persistence backend. No files were changed.',
      )
    }
    const logPath = location.path
    const filename = path.basename(logPath)
    const compressed = filename.endsWith('.zstd')
    const bare = compressed ? filename.slice(0, -'.zstd'.length) : filename
    if (bare !== `session.v${CURRENT_HEADER_VERSION}.jsonl`) {
      throw fail(
        'unsupported-format',
        `Can only move a current v${CURRENT_HEADER_VERSION} JSONL session log (found "${filename}"). Open the session once so DSH migrates it, then try again. No files were changed.`,
      )
    }
    const dir = path.dirname(logPath)
    const projectDir = path.dirname(dir)
    const sessionsRoot = path.dirname(projectDir)
    const header = snapshot.header
    if (typeof header.cwd !== 'string') {
      throw fail('unsupported-storage', 'The session header does not record a working directory.')
    }
    if (path.basename(dir) !== encodeSegment(id)) {
      throw fail('unsupported-storage', 'The session directory does not match the selected session id.')
    }
    if (path.basename(projectDir) !== projectKey(header.cwd)) {
      throw fail('unsupported-storage', 'The session directory is not stored under the project key of its recorded cwd.')
    }
    const newProjectDir = path.join(sessionsRoot, projectKey(targetCwd))
    const sameProjectDir = samePath(newProjectDir, projectDir)
    const newDir = sameProjectDir ? dir : path.join(newProjectDir, path.basename(dir))
    return {
      id,
      header,
      logPath,
      dir,
      projectDir,
      sessionsRoot,
      newProjectDir,
      newDir,
      sameProjectDir,
      targetLogPath: sameProjectDir ? logPath : path.join(newDir, filename),
      compressed,
      original: undefined,
      rewritten: undefined,
    }
  }

  async function runMove(request) {
    const { sessionId, targetWorkspaceId } = request
    const registry = ctx.workspaceRegistry
    assertRegistryInternals(registry)

    const target = registry.get(targetWorkspaceId)
    if (target === undefined) {
      throw fail('workspace-not-found', `Workspace "${targetWorkspaceId}" was not found.`)
    }
    if (await target.status() !== 'ok') {
      throw fail('workspace-missing', `The directory of workspace "${target.title}" is missing. Restore it before moving a session there.`)
    }

    let liveRoot = ctx.sessions.get(sessionId)
    let rootSnapshot = await statSession(sessionId)
    if (liveRoot !== undefined && (rootSnapshot === undefined || rootSnapshot.location === undefined)) {
      try {
        await ctx.sessions.flush(liveRoot)
      } catch (error) {
        warn('could not flush a pending session before checking its location', error)
      }
      rootSnapshot = await statSession(sessionId)
    }
    if (rootSnapshot === undefined) {
      throw fail('not-found', `Session "${sessionId}" was not found.`)
    }
    const rootHeader = rootSnapshot.header
    if (rootHeader.version !== CURRENT_HEADER_VERSION) {
      throw fail(
        'unsupported-format',
        `Can only move a current v${CURRENT_HEADER_VERSION} session. Open this session once so DSH migrates it, then try again. No files were changed.`,
      )
    }
    if (rootHeader.origin === 'subagent' || rootHeader.origin === 'side') {
      throw fail('unsupported-origin', 'Hidden subagent and side-conversation logs cannot be moved on their own.')
    }
    const sourceCwd = rootHeader.cwd
    if (typeof sourceCwd !== 'string' || sourceCwd.length === 0) {
      throw fail('unsupported-storage', 'The session header does not record a working directory.')
    }
    if (samePath(target.path, sourceCwd) || target.sessionIds.includes(sessionId)) {
      throw fail('same-workspace', 'The session is already in that workspace.')
    }
    const owner = registry.list().find(workspace => workspace.sessionIds.includes(sessionId)) ?? null
    if (owner !== null && owner.id === target.id) {
      throw fail('same-workspace', 'The session is already in that workspace.')
    }
    if (rootSnapshot.location === undefined) {
      throw fail('unsupported-storage', 'The session has no materialized JSONL log yet. Send it one message or wait for it to materialize, then try again. No files were changed.')
    }

    // Collect hidden parts of the same conversation: subagent logs and side
    // conversations whose cwd still follows the source workspace. Visible
    // forks/rewinds remain independent Sessions and are deliberately excluded.
    const allHeaders = new Map()
    for (const snapshot of await ctx.sessionPersistence.list()) allHeaders.set(snapshot.header.id, snapshot.header)
    for (const session of ctx.sessions.list()) allHeaders.set(session.id, session.header)
    allHeaders.set(sessionId, rootHeader)
    const ids = [sessionId]
    for (let index = 0; index < ids.length; index++) {
      const parentId = ids[index]
      for (const [candidateId, header] of allHeaders) {
        if (ids.includes(candidateId)) continue
        if (header.parentSession !== parentId) continue
        if (header.origin !== 'subagent' && header.origin !== 'side') continue
        if (header.cwd !== sourceCwd) continue
        ids.push(candidateId)
      }
    }

    /** @type {Array<ReturnType<typeof planFor>>} */
    const plans = []
    for (const id of ids) {
      const snapshot = id === sessionId ? rootSnapshot : await statSession(id)
      if (snapshot === undefined) {
        throw fail('failed', `A dependent session "${id}" disappeared while preparing the move. No files were changed.`)
      }
      if (snapshot.header.cwd !== sourceCwd) {
        throw fail('failed', `A dependent session "${id}" changed its working directory while preparing the move. No files were changed.`)
      }
      plans.push(planFor(id, snapshot, target.path))
    }
    const projectDirs = new Set(plans.map(plan => path.resolve(plan.projectDir)))
    if (projectDirs.size !== 1) {
      throw fail('unsupported-storage', 'The selected session and its dependents are not stored in one project directory. No files were changed.')
    }

    // Read and verify every header rewrite before the first mutation.
    for (const plan of plans) {
      let original
      try {
        original = await fs.readFile(plan.logPath)
      } catch (error) {
        throw fail('storage-unavailable', `Could not read the session log: ${errorText(error)}`, error)
      }
      const diskHeader = readLogHeader(original, { compressed: plan.compressed, id: plan.id })
      if (diskHeader.cwd !== sourceCwd) {
        throw fail('unsupported-storage', 'The stored session header does not match the workspace being moved from. No files were changed.')
      }
      plan.original = original
      plan.rewritten = rewriteHeaderCwd(original, {
        compressed: plan.compressed,
        id: plan.id,
        oldCwd: sourceCwd,
        newCwd: target.path,
      })
    }
    for (const plan of plans) {
      if (!plan.sameProjectDir && await exists(plan.newDir)) {
        throw fail('destination-exists', `The destination already contains a session directory for "${plan.id}". No files were changed.`)
      }
    }

    const cache = ctx.get('sessionProjectionCache')
    const storageDomain = ctx.get('storageDomain')
    let cacheTable
    try {
      const domain = typeof storageDomain?.get === 'function' ? storageDomain.get(PROJECTION_DOMAIN) : undefined
      if (typeof domain?.table === 'function') cacheTable = domain.table(PROJECTION_TABLE)
    } catch (error) {
      warn('could not access the projection cache table', error)
    }

    /** @type {Map<string, { session?: any, agent?: any }>} */
    const liveBefore = new Map()
    for (const plan of plans) {
      const session = ctx.sessions.get(plan.id)
      const agent = ctx.agents.get(plan.id)
      if (session !== undefined || agent !== undefined) liveBefore.set(plan.id, { session, agent })
    }

    const warnings = []
    const pushWarning = (message, error) => {
      warnings.push(error === undefined ? message : `${message}: ${errorText(error)}`)
      warn(message, error)
    }

    const state = {
      backupDir: undefined,
      filesTouched: false,
      registryRefreshed: false,
      cacheBefore: new Map(),
      committed: false,
      createdProjectDirs: [],
    }

    try {
      // Keep original directories available until the durable membership
      // commit succeeds. They also make every pre-commit failure recoverable.
      state.backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-move-'))
      for (const plan of plans) {
        const backup = path.join(state.backupDir, plan.id)
        await fs.cp(plan.dir, backup, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: true })
        const copied = await fs.readFile(path.join(backup, path.basename(plan.logPath)))
        if (!copied.equals(plan.original)) {
          throw fail('failed', 'The rollback copy did not match the original session log. No files were changed.')
        }
      }

      // Let the projection-cache write-behind drain, then stop every live Agent
      // in the moved bundle through its own lifecycle effect.
      for (const plan of plans) {
        const previous = liveBefore.get(plan.id)?.session
        if (previous !== undefined && typeof cache?.write === 'function') {
          try {
            await cache.write(previous)
          } catch (error) {
            pushWarning('could not checkpoint the live session before the move', error)
          }
        }
      }
      for (const plan of [...plans].reverse()) {
        if (!liveBefore.has(plan.id)) continue
        if (ctx.agents.get(plan.id) === undefined && ctx.sessions.get(plan.id) === undefined) continue
        const agent = ctx.agents.get(plan.id)
        if (agent === undefined) {
          throw fail('live-session', 'The session is live but is not owned by a movable Agent, so it cannot be stopped safely.')
        }
        const disposer = lifecycleEffectFor(ctx, plan.id)
        if (disposer === undefined) {
          throw fail('live-agent', 'The session is still active and its Agent lifecycle could not be found. Reload DeepSeek Harness and try again.')
        }
        try {
          await disposer()
        } catch (error) {
          throw fail('live-agent', `Could not stop the live session: ${errorText(error)}`, error)
        }
        if (ctx.agents.get(plan.id) !== undefined || ctx.sessions.get(plan.id) !== undefined) {
          throw fail('live-agent', 'The session is still active after the stop request, so no files were changed.')
        }
        const previous = liveBefore.get(plan.id)?.session
        if (previous !== undefined && typeof cache?.write === 'function') {
          try {
            await cache.write(previous)
          } catch (error) {
            pushWarning('could not join the final projection-cache write', error)
          }
        }
      }

      state.filesTouched = true
      if (plans.some(plan => !plan.sameProjectDir)) {
        const newProjectDir = plans[0].newProjectDir
        if (!await exists(newProjectDir)) {
          await fs.mkdir(newProjectDir, { recursive: true })
          state.createdProjectDirs.push(newProjectDir)
        }
        for (const plan of plans) {
          if (plan.sameProjectDir) continue
          await fs.rename(plan.dir, plan.newDir)
        }
      }
      for (const plan of plans) {
        const targetPath = plan.sameProjectDir ? plan.logPath : plan.targetLogPath
        const temporary = `${targetPath}.session-move-${randomUUID()}.tmp`
        await fs.writeFile(temporary, plan.rewritten, { flag: 'wx' })
        try {
          await fs.rename(temporary, targetPath)
        } catch (error) {
          await fs.rm(temporary, { force: true }).catch(() => undefined)
          throw error
        }
        const written = await fs.readFile(targetPath)
        if (!written.equals(plan.rewritten)) {
          throw fail('failed', `The rewritten session log for "${plan.id}" did not verify after writing.`)
        }
      }

      // The checkpoint identity includes cwd. Re-key existing records without
      // touching their projection rows so cold list rows keep their titles.
      if (cacheTable !== undefined) {
        for (const plan of plans) {
          const record = cacheTable.get(plan.id)
          if (record === undefined || record === null) continue
          const identity = record.identity
          if (identity === null || typeof identity !== 'object') continue
          if (identity.cwd !== sourceCwd || identity.createdAt !== plan.header.createdAt) continue
          state.cacheBefore.set(plan.id, record)
          await cacheTable.put(plan.id, { ...record, identity: { ...identity, cwd: target.path } })
        }
      } else {
        pushWarning('projection-cache table is unavailable; titles may need the session to be opened again')
      }

      state.registryRefreshed = true
      await refreshRegistryIndex(ctx, registry)
      for (const plan of plans) {
        const indexed = registry.headers.get(plan.id)
        if (indexed?.cwd !== target.path || registry.sessionPaths.get(plan.id) !== target.path) {
          throw fail('failed', `The Workspace index did not accept the new location for "${plan.id}".`)
        }
      }

      // Commit point: the target receives the root Session first. Only after
      // that durable write can the old accounting slots be removed safely.
      let attachError
      try {
        await target.attachSession(sessionId)
      } catch (error) {
        attachError = error
      }
      if (attachError !== undefined && !target.sessionIds.includes(sessionId)) {
        throw fail('failed', `Could not attach the session to workspace "${target.title}": ${errorText(attachError)}`, attachError)
      }
      if (attachError !== undefined) {
        pushWarning(`the target attached the session but reported a write warning`, attachError)
      }
      state.committed = true
      for (const workspace of registry.list()) {
        if (workspace.id === target.id) continue
        try {
          await workspace.detachSession(sessionId)
        } catch (error) {
          pushWarning(`could not detach the session from workspace "${workspace.title}"`, error)
        }
      }
    } catch (error) {
      let originalError = error
      if (!(error instanceof SessionMoveError)) {
        originalError = fail('failed', errorText(error), error)
      }
      const rollbackProblems = []
      if (!state.committed) {
        if (state.filesTouched) {
          for (const plan of [...plans].reverse()) {
            try {
              if (!plan.sameProjectDir) await fs.rm(plan.newDir, { recursive: true, force: true })
              await fs.rm(plan.dir, { recursive: true, force: true })
              await fs.mkdir(path.dirname(plan.dir), { recursive: true })
              await fs.cp(path.join(state.backupDir, plan.id), plan.dir, { recursive: true, preserveTimestamps: true })
            } catch (rollbackError) {
              rollbackProblems.push(`restore files ${plan.id}: ${errorText(rollbackError)}`)
            }
          }
          for (const dir of state.createdProjectDirs) {
            try {
              await fs.rmdir(dir)
            } catch {
              // Non-empty or already removed: leave it alone.
            }
          }
        }
        if (cacheTable !== undefined) {
          for (const [id, record] of state.cacheBefore) {
            try {
              await cacheTable.put(id, record)
            } catch (rollbackError) {
              rollbackProblems.push(`restore projection cache ${id}: ${errorText(rollbackError)}`)
            }
          }
        }
        if (state.registryRefreshed) {
          try {
            await refreshRegistryIndex(ctx, registry)
          } catch (rollbackError) {
            rollbackProblems.push(`refresh registry index: ${errorText(rollbackError)}`)
          }
        }
      }

      // Restore the previously live root (and any visible owners) whether the
      // failure happened before disposal or after a rolled-back file phase.
      if (liveBefore.has(sessionId) && !state.committed) {
        try {
          const resumed = await ctx.sessionController.resolveAgent(sessionId)
          if (resumed?.error) rollbackProblems.push(`restore live session: ${resumed.error.message ?? String(resumed.error)}`)
        } catch (rollbackError) {
          rollbackProblems.push(`restore live session: ${errorText(rollbackError)}`)
        }
      }
      if (state.backupDir !== undefined && rollbackProblems.length === 0) {
        await fs.rm(state.backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (rollbackProblems.length > 0) {
        ctx.logger?.warn?.(`session-move: rollback incomplete for "${sessionId}": ${rollbackProblems.join('; ')}; backup: ${state.backupDir}`)
        throw fail(
          originalError.code.replace(/^session-move\//, '') || 'failed',
          `${originalError.message} Rollback also reported: ${rollbackProblems.join('; ')}. Backup kept at ${state.backupDir}.`,
          originalError,
        )
      }
      throw originalError
    }

    // Post-commit: keep the previous live root live on the new header.
    const restoredLive = []
    if (liveBefore.has(sessionId)) {
      try {
        const resumed = await ctx.sessionController.resolveAgent(sessionId)
        if (resumed?.error) pushWarning('the session moved but could not be re-activated', resumed.error.message ?? String(resumed.error))
        else restoredLive.push(sessionId)
      } catch (error) {
        pushWarning('the session moved but could not be re-activated', error)
      }
    }
    if (state.backupDir !== undefined) {
      await fs.rm(state.backupDir, { recursive: true, force: true }).catch(error => warn('could not remove the move staging directory', error))
    }
    return {
      sessionId,
      fromWorkspaceId: owner?.id ?? null,
      toWorkspaceId: target.id,
      movedSessionIds: plans.map(plan => plan.id),
      restoredLive,
      warnings,
    }
  }

  ctx.provide('sessionMove', Object.freeze({
    moveSession(sessionId, targetWorkspaceId) {
      return Promise.resolve().then(() => {
        const request = parseMoveRequest({ sessionId, targetWorkspaceId })
        return enqueue(() => runMove(request))
      })
    },
  }))

  async function handle(endpoint, payload, _signal, peer) {
    if (peer?.principal?.kind !== 'owner') {
      return { ok: false, error: { code: 'session-move/forbidden', message: 'Only the Harness owner can move sessions.', details: {} } }
    }
    if (endpoint !== ENDPOINT) {
      return { ok: false, error: { code: 'session-move/not-found-endpoint', message: `Unknown session-move endpoint "${endpoint}".`, details: {} } }
    }
    let request
    try {
      request = parseMoveRequest(payload)
      const value = await enqueue(() => runMove(request))
      return { ok: true, value }
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('session-move/')
        ? error.code
        : 'session-move/failed'
      const message = errorText(error)
      warn(`failed for "${request?.sessionId ?? 'invalid request'}": ${message}`)
      return {
        ok: false,
        error: {
          code,
          message,
          details: request === undefined ? {} : { sessionId: request.sessionId, targetWorkspaceId: request.targetWorkspaceId },
        },
      }
    }
  }

  ctx.effect(() => ctx.connection.rpc.handle(CHANNEL, handle), 'session-move: move RPC')
}
