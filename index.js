/**
 * dshsos — lightweight automatic session backup.
 *
 * Backups are session-sync compatible zips containing session.json and referenced
 * image attachments (no workspace). Every session change is backed up after a short
 * debounce, and startup scans all stored sessions. The newest 15 backups per
 * session are retained in both %APPDATA%\betterdsh\dshbkup and
 * %LOCALAPPDATA%\betterdsh\dshbkup.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createZip, readZip } from './zip.js'
import { exportSessionAttachments, restoreSessionAttachments } from './attachments-archive.js'

export const name = 'dshsos'
export const inject = ['connection', 'tools']

const FORMAT = 'dsh-session-sync'
const FORMAT_VERSION = 1
const KEEP_PER_SESSION = 15
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024
const TEXT_OUTPUT = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

function appDataRoots() {
  const roots = []
  for (const value of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
    if (typeof value === 'string' && value.trim().length > 0) {
      const root = resolve(value.trim(), 'betterdsh', 'dshbkup')
      if (!roots.some((item) => item.toLowerCase() === root.toLowerCase())) roots.push(root)
    }
  }
  if (roots.length === 0) {
    roots.push(resolve(homedir(), 'AppData', 'Roaming', 'betterdsh', 'dshbkup'))
  }
  return roots
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function fail(error) {
  const status = Number.isInteger(error?.status) ? error.status : 400
  return jsonResponse({ ok: false, error: { code: error?.code ?? 'error', message: error?.message ?? String(error) } }, status)
}

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'session'
}

function stamp() {
  const d = new Date()
  const p = (v, n = 2) => String(v).padStart(n, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

function titleOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/title' && typeof event?.data?.title === 'string') return event.data.title
  }
  return ''
}

function plainHeader(header) {
  return {
    version: header.version,
    id: header.id,
    createdAt: header.createdAt,
    ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
    ...(header.parentSession !== undefined ? { parentSession: header.parentSession } : {}),
    isSeeded: header.isSeeded,
    ...(header.origin !== undefined ? { origin: header.origin } : {}),
    delegationDepth: header.delegationDepth ?? 0,
    ...(header.agentPreset !== undefined ? { agentPreset: header.agentPreset } : {}),
  }
}

function rewriteReference(value, from, to) {
  if (typeof value === 'string') return value === from ? to : value
  if (Array.isArray(value)) return value.map((item) => rewriteReference(item, from, to))
  if (value !== null && typeof value === 'object') {
    const next = {}
    for (const [key, nested] of Object.entries(value)) next[key] = rewriteReference(nested, from, to)
    return next
  }
  return value
}

function rewriteSessionReferences(events, from, to) {
  if (typeof from !== 'string' || from.length === 0 || from === to) return [...events]
  return events.map((event) => rewriteReference(event, from, to))
}

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel.length > 0 && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)
}

async function readStoredSession(ctx, sessionId, signal) {
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  if (live !== undefined) await sessions.flush(live)
  signal?.throwIfAborted()
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.open !== 'function') {
    throw Object.assign(new Error('sessionPersistence is unavailable'), { code: 'unavailable', status: 503 })
  }
  let handle
  try {
    handle = await persistence.open(sessionId, 'read', { signal })
  } catch (error) {
    if (error instanceof SessionPersistenceNotFoundError) {
      throw Object.assign(new Error(`session ${sessionId} was not found`), { code: 'session-not-found', status: 404 })
    }
    throw error
  }
  try {
    const { events } = await handle.read(0, undefined, { signal })
    return { header: handle.header, events }
  } finally {
    await handle.close()
  }
}

export function apply(ctx) {
  const roots = appDataRoots()
  const timers = new Map()
  const flushTimers = new Set()
  let disposed = false
  let chain = Promise.resolve()

  for (const root of roots) {
    try { mkdirSync(root, { recursive: true }) } catch {}
  }

  const latestMeta = (sessionId) => {
    const dir = join(roots[0], safeName(sessionId))
    let names = []
    try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort().reverse() } catch { return undefined }
    for (const n of names) {
      try { return JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch {}
    }
    return undefined
  }

  const pruneSession = (root, sessionId) => {
    const dir = join(root, safeName(sessionId))
    let names = []
    try { names = readdirSync(dir).filter((n) => n.endsWith('.zip')).sort().reverse() } catch { return }
    for (const name of names.slice(KEEP_PER_SESSION)) {
      try { rmSync(join(dir, name), { force: true }) } catch {}
      try { rmSync(join(dir, name.replace(/\.zip$/, '.json')), { force: true }) } catch {}
    }
  }

  const backupSession = async (sessionId, reason = 'change') => {
    if (disposed) return { ok: false, skipped: true }
    const { header, events } = await readStoredSession(ctx, SessionId(sessionId))
    if (header.isSeeded === true) return { ok: false, skipped: true, reason: 'seeded' }
    const attachmentArchive = await exportSessionAttachments(ctx, events, { maxAttachmentBytes: MAX_ATTACHMENT_BYTES })
    const document = {
      format: FORMAT,
      version: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      session: { header: plainHeader(header), events },
      attachments: attachmentArchive.manifest,
      attachmentsMissing: attachmentArchive.missing,
      workspace: { included: false },
      dshsos: { reason },
    }
    const hashInput = Buffer.concat([
      Buffer.from(JSON.stringify(document), 'utf8'),
      ...attachmentArchive.files.map((file) => file.data),
    ])
    const contentHash = createHash('sha256').update(hashInput).digest('hex')
    const previous = latestMeta(sessionId)
    if (previous?.contentHash === contentHash) return { ok: true, skipped: true, reason: 'unchanged' }
    const entries = [{ name: 'session.json', data: Buffer.from(JSON.stringify(document), 'utf8') }]
    for (const file of attachmentArchive.files) entries.push({ name: file.path, data: file.data })
    const zip = createZip(entries)
    if (zip.length > MAX_ARCHIVE_BYTES) {
      throw Object.assign(new Error('backup archive is too large'), { code: 'too-large', status: 413 })
    }
    const fileName = `${stamp()}.zip`
    const meta = {
      sessionId: String(sessionId),
      title: titleOf(events),
      backedUpAt: new Date().toISOString(),
      bytes: zip.length,
      contentHash,
      attachments: attachmentArchive.manifest.length,
      attachmentsMissing: attachmentArchive.missing.length,
    }
    let wrote = 0
    for (const root of roots) {
      const dir = join(root, safeName(sessionId))
      await mkdir(dir, { recursive: true })
      const file = join(dir, fileName)
      await writeFile(file, zip)
      await writeFile(join(dir, fileName.replace(/\.zip$/, '.json')), JSON.stringify(meta, null, 2), 'utf8')
      pruneSession(root, sessionId)
      wrote += 1
    }
    return { ok: true, skipped: false, path: join(roots[0], safeName(sessionId), fileName), bytes: zip.length, copies: wrote, meta }
  }

  const listBackups = () => {
    const seen = new Map()
    for (const root of roots) {
      let dirs = []
      try { dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { continue }
      for (const dirEntry of dirs) {
        const dir = join(root, dirEntry.name)
        let names = []
        try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort().reverse() } catch { continue }
        for (const name of names) {
          try {
            const meta = JSON.parse(readFileSync(join(dir, name), 'utf8'))
            const zipPath = join(dir, name.replace(/\.json$/, '.zip'))
            if (!existsSync(zipPath)) continue
            const key = `${meta.sessionId}|${basename(zipPath)}`
            const entry = seen.get(key)
            if (entry === undefined) {
              seen.set(key, {
                ...meta,
                path: zipPath,
                root,
                roots: [root],
              })
            } else {
              entry.roots.push(root)
              if (!entry.path || !existsSync(entry.path)) entry.path = zipPath
            }
          } catch {}
        }
      }
    }
    return [...seen.values()].sort((a, b) => String(b.backedUpAt).localeCompare(String(a.backedUpAt)))
  }

  const backupAll = async (reason = 'startup') => {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') return { ok: false, error: 'sessionPersistence unavailable' }
    const snapshots = await persistence.list()
    const results = []
    for (const snapshot of snapshots) {
      try {
        const result = await backupSession(snapshot.header.id, reason)
        results.push({ sessionId: snapshot.header.id, ...result })
      } catch (error) {
        results.push({ sessionId: snapshot.header.id, ok: false, error: error?.message ?? String(error) })
      }
    }
    return { ok: true, checked: snapshots.length, backedUp: results.filter((item) => item.ok && !item.skipped).length, results }
  }

  const scheduleBackup = (sessionId) => {
    const id = String(sessionId)
    if (timers.has(id)) clearTimeout(timers.get(id))
    const timer = setTimeout(() => {
      timers.delete(id)
      chain = chain.then(() => backupSession(id, 'change')).catch((error) => {
        ctx.logger?.warn?.(`dshsos: backup failed for ${id}: ${error?.message ?? String(error)}`)
      })
    }, 3000)
    timer.unref?.()
    timers.set(id, timer)
  }

  const restore = async (backupPath, mode, confirm, signal) => {
    const absolute = resolve(String(backupPath ?? ''))
    const allowed = roots.some((root) => isInside(root, absolute))
    if (!allowed) throw Object.assign(new Error('backup path is outside the dshsos backup roots'), { code: 'bad-path', status: 400 })
    if (mode !== 'new' && mode !== 'overwrite') throw Object.assign(new Error('mode must be new or overwrite'), { code: 'bad-mode', status: 400 })
    const input = new Uint8Array(await readFile(absolute))
    let entries
    try { entries = readZip(input, { maxTotalBytes: MAX_ARCHIVE_BYTES }) } catch (error) {
      throw Object.assign(new Error(`the backup zip could not be read: ${error?.message ?? String(error)}`), { code: 'bad-archive', status: 400 })
    }
    const sessionEntry = entries.find((entry) => entry.name === 'session.json')
    if (sessionEntry === undefined) throw Object.assign(new Error('the backup has no session.json'), { code: 'bad-archive', status: 400 })
    let archive
    try { archive = JSON.parse(sessionEntry.data.toString('utf8')) } catch {
      throw Object.assign(new Error('session.json is not valid JSON'), { code: 'bad-archive', status: 400 })
    }
    if (archive?.format !== FORMAT || archive.version !== FORMAT_VERSION) {
      throw Object.assign(new Error('unsupported backup format'), { code: 'unsupported-archive', status: 400 })
    }
    const header = archive.session?.header
    const events = archive.session?.events
    if (header === undefined || !Array.isArray(events) || events.length === 0) {
      throw Object.assign(new Error('the backup has no session header or events'), { code: 'bad-archive', status: 400 })
    }
    if (header.isSeeded === true) throw Object.assign(new Error('seeded sessions cannot be restored'), { code: 'seeded-unsupported', status: 400 })
    const attachmentEntries = new Map(entries.filter((entry) => entry.name.startsWith('attachments/')).map((entry) => [entry.name, entry.data]))
    const originalId = String(header.id)
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.create !== 'function') {
      throw Object.assign(new Error('sessionPersistence is unavailable'), { code: 'unavailable', status: 503 })
    }
    const liveAgent = ctx.get('agents')?.get?.(SessionId(originalId))
    const liveSession = ctx.get('sessions')?.get?.(SessionId(originalId))
    if (mode === 'overwrite') {
      if (liveAgent !== undefined || liveSession !== undefined) {
        throw Object.assign(new Error('the target session is open/resident; close it or restart DSH before overwriting'), { code: 'session-live', status: 409 })
      }
      if (confirm !== true) throw Object.assign(new Error('overwrite requires confirm=true'), { code: 'confirmation-required', status: 400 })
      try { await backupSession(originalId, 'pre-restore') } catch {}
      let location
      try { location = (await persistence.stat(SessionId(originalId)))?.location?.path } catch {}
      if (typeof location === 'string' && location.length > 0) {
        await rm(dirname(location), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
    const newId = mode === 'new' ? SessionId(randomUUID()) : SessionId(originalId)
    const newHeader = {
      version: SESSION_FORMAT_VERSION,
      id: newId,
      createdAt: mode === 'new' ? Date.now() : header.createdAt,
      ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
      isSeeded: false,
      delegationDepth: header.delegationDepth ?? 0,
      ...(header.agentPreset !== undefined ? { agentPreset: header.agentPreset } : {}),
    }
    const restoredEvents = mode === 'new' ? rewriteSessionReferences(events, originalId, String(newId)) : events
    const restored = await restoreSessionAttachments(ctx, restoredEvents, archive, attachmentEntries, signal)
    const handle = await persistence.create(newHeader, { signal })
    try {
      await handle.append(restored.events)
      await handle.flush()
    } finally {
      await handle.close()
    }
    if (mode === 'new' && typeof newHeader.cwd === 'string') {
      try {
        const registry = ctx.get('workspaceRegistry')
        if (registry !== undefined) {
          let workspace = await registry.resolveByPath(newHeader.cwd)
          if (workspace === undefined) workspace = await registry.create(newHeader.cwd, titleOf(restored.events) || 'dshsos 恢复')
          await workspace.attachSession(newId)
        }
      } catch (error) {
        ctx.logger?.warn?.(`dshsos: restored session but workspace attach failed: ${error?.message ?? String(error)}`)
      }
    }
    return {
      ok: true,
      mode,
      sessionId: String(newId),
      sourceSessionId: originalId,
      title: titleOf(restored.events),
      attachmentsImported: restored.stats.attachmentsImported,
      attachmentsMissing: restored.stats.attachmentsMissing,
    }
  }

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (disposed) return
    const id = session?.id ?? session?.header?.id
    if (id === undefined || id === null) return
    if (event?.type === 'turn/end' || event?.type === 'session/title') scheduleBackup(id)
  }), 'dshsos: session change backups')

  const startupTimer = setTimeout(() => {
    chain = chain.then(() => backupAll('startup')).catch((error) => {
      ctx.logger?.warn?.(`dshsos: startup backup failed: ${error?.message ?? String(error)}`)
    })
  }, 4000)
  startupTimer.unref?.()

  const backupsRoute = async (request) => {
    try {
      if (request.method === 'GET') {
        return jsonResponse({ ok: true, value: { roots, backups: listBackups() } })
      }
      const body = await request.json()
      if (body?.action === 'backup') {
        if (typeof body.sessionId === 'string' && body.sessionId.length > 0) {
          return jsonResponse({ ok: true, value: await backupSession(body.sessionId, 'manual') })
        }
        return jsonResponse({ ok: true, value: await backupAll('manual') })
      }
      if (body?.action === 'restore') {
        return jsonResponse({ ok: true, value: await restore(body.path, body.mode, body.confirm === true, request.signal) })
      }
      return jsonResponse({ ok: false, error: { code: 'bad-request', message: 'unknown action' } }, 400)
    } catch (error) {
      return fail(error)
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dshsos',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: backupsRoute,
  }), 'dshsos: backup route')

  const listTool = defineTool({
    name: 'dshsos_list',
    description: 'List dshsos automatic session backups in the Roaming and Local backup roots.',
    parameters: {},
    output: TEXT_OUTPUT,
    async execute() {
      return JSON.stringify({ ok: true, roots, backups: listBackups() })
    },
  })
  const backupTool = defineTool({
    name: 'dshsos_backup',
    description: 'Immediately back up all stored sessions, or one session when sessionId is supplied.',
    parameters: {
      sessionId: { type: 'string', description: 'Optional session id; omit for all sessions' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      if (typeof args.sessionId === 'string' && args.sessionId.length > 0) {
        return JSON.stringify({ ok: true, value: await backupSession(args.sessionId, 'manual') })
      }
      return JSON.stringify({ ok: true, value: await backupAll('manual') })
    },
  })
  const restoreTool = defineTool({
    name: 'dshsos_restore',
    description: 'Restore a dshsos backup zip. mode=new imports as a new session; mode=overwrite replaces the original stored session and requires confirm=true and the session to be closed/not resident.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path of a backup zip under a dshsos backup root' },
      mode: { type: 'string', required: true, description: 'new or overwrite' },
      confirm: { type: 'boolean', description: 'Required true for overwrite' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      return JSON.stringify(await restore(args.path, args.mode, args.confirm === true, exec.signal))
    },
  })
  ctx.effect(() => ctx.tools.register(listTool), 'dshsos: list tool')
  ctx.effect(() => ctx.tools.register(backupTool), 'dshsos: backup tool')
  ctx.effect(() => ctx.tools.register(restoreTool), 'dshsos: restore tool')

  ctx.effect(() => () => {
    disposed = true
    clearTimeout(startupTimer)
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    for (const timer of flushTimers) clearTimeout(timer)
    flushTimers.clear()
  }, 'dshsos: cleanup')
}
