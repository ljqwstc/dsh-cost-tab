/**
 * Reading a session's billed usage out of its log.
 *
 * DSH keeps one append-only log per session under `$DSH_HOME/sessions/<cwd>/<id>/`.
 * The reader needs two things from it: the session envelope (which names the
 * parent, so a subagent tree can be walked) and every `assistant/message`
 * event's token counts.
 *
 * Reading logs rather than subscribing to live events is deliberate: a session
 * that already ended is not running anywhere, and "this session cost X" has to
 * include work that finished before the panel was opened.
 *
 * The two reads are separated because they cost wildly different amounts. One
 * machine can hold hundreds of sessions and hundreds of megabytes of logs, but
 * the envelope lives in the first zstd frame of each file — a few hundred
 * bytes. Walking the tree therefore reads every header and decompresses only
 * the sessions actually being billed.
 */
import { readdir, open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** Where DSH keeps sessions and other state, honouring the same override it does. */
export function dshHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured !== '' ? configured : join(homedir(), '.dsh')
}

const SESSION_BUCKET = /^--.*--$/

/** The zstd frame magic, which every appended chunk of a log starts with. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** The session id an envelope carries, tolerating the `session-` prefix. */
function plainId(value) {
  if (typeof value !== 'string' || value === '') return undefined
  return value.startsWith('session-') ? value.slice('session-'.length) : value
}

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Offset of the first byte after the first zstd frame, or `-1` when the data
 * holds only one. Frames are located by their magic, which is what makes a
 * multi-frame log decodable at all: Node's one-shot and streaming decoders
 * both stop after the first frame, silently truncating the history.
 */
function nextFrameOffset(raw, from) {
  const index = raw.indexOf(ZSTD_MAGIC, from)
  return index
}

/** Decode one frame, returning `null` when it is truncated. */
function decodeFrame(raw, start, end) {
  try {
    return zstdDecompressSync(raw.subarray(start, end)).toString('utf8')
  } catch {
    return null
  }
}

/**
 * Decompress a whole log that may hold many frames.
 *
 * A frame that fails to decode ends the read: that is a partially written tail
 * from a process that died mid-append, and everything before it still counts.
 */
export function decompressLog(raw) {
  const parts = []
  let start = raw.indexOf(ZSTD_MAGIC, 0)
  if (start === -1) return null
  while (start !== -1) {
    const next = nextFrameOffset(raw, start + 1)
    const end = next === -1 ? raw.length : next
    const text = decodeFrame(raw, start, end)
    if (text === null) break
    parts.push(text)
    start = next
  }
  return parts.length === 0 ? null : parts.join('')
}

/**
 * Read just the opening frame, which holds the session envelope.
 *
 * Reading a bounded prefix instead of the file keeps this cheap: 428 sessions
 * cost a few hundred kilobytes rather than a gigabyte.
 */
async function readHead(path) {
  let handle
  try {
    handle = await open(path, 'r')
    const info = await handle.stat()
    if (info.size === 0) return null
    const length = Math.min(info.size, 1 << 17)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, 0)
    // The first frame ends at the next magic, or at the buffer end when the
    // header alone is bigger than the prefix we read.
    const next = nextFrameOffset(buffer, ZSTD_MAGIC.length)
    const end = next === -1 ? length : next
    const text = decodeFrame(buffer, 0, end)
    if (text === null) return null
    const firstLine = text.split('\n', 1)[0]
    if (firstLine === '') return null
    const event = JSON.parse(firstLine)
    if (event === null || typeof event !== 'object' || event.type !== 'session') return null
    return event
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

/**
 * Fold one session log's text into billed usage rows.
 *
 * `inputTokens` is uncached input; the cache buckets are disjoint from it, and
 * `outputTokens` already includes reasoning tokens, so nothing is added twice.
 */
export function foldUsage(text) {
  const usage = []
  if (typeof text !== 'string' || text === '') return usage
  for (const line of text.split('\n')) {
    if (line === '' || !line.includes('"assistant/message"')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    const counts = data.usage
    if (counts === null || typeof counts !== 'object') continue
    const source = data.message?.source
    if (source === null || typeof source !== 'object') continue
    const provider = typeof source.provider === 'string' ? source.provider : ''
    const model = typeof source.model === 'string' ? source.model : ''
    if (provider === '' || model === '') continue
    usage.push({
      provider,
      model,
      at: typeof event.createdAt === 'number' ? event.createdAt : Date.now(),
      bucket: {
        uncached: positive(counts.inputTokens),
        cacheRead: positive(counts.cacheReadTokens),
        cacheWrite: positive(counts.cacheWriteTokens),
        output: positive(counts.outputTokens),
      },
    })
  }
  return usage
}

/** The newest readable log inside one session directory. */
async function logOf(dirPath) {
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return null
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!entry.name.startsWith('session.')) continue
    if (!entry.name.endsWith('.jsonl.zstd') && !entry.name.endsWith('.jsonl')) continue
    const path = join(dirPath, entry.name)
    try {
      const info = await stat(path)
      candidates.push({ path, mtime: info.mtimeMs })
    } catch {
      continue
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.mtime - a.mtime)
  return candidates[0].path
}

/** Every session directory under the sessions root. */
async function sessionDirs(home) {
  const root = join(home, 'sessions')
  let buckets
  try {
    buckets = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs = []
  for (const bucket of buckets) {
    if (!bucket.isDirectory() || !SESSION_BUCKET.test(bucket.name)) continue
    const bucketPath = join(root, bucket.name)
    let entries
    try {
      entries = await readdir(bucketPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      dirs.push({ id: entry.name, path: join(bucketPath, entry.name) })
    }
  }
  return dirs
}

/**
 * Index every session on disk by its envelope alone.
 *
 * This is the cheap pass: one bounded read per session, no full decompression.
 * It is enough to know the parent of each session and therefore to walk a tree.
 */
export async function loadIndex(home = dshHome()) {
  const dirs = await sessionDirs(home)
  const index = new Map()
  await Promise.all(dirs.map(async (dir) => {
    const path = await logOf(dir.path)
    if (path === null) return
    const header = path.endsWith('.zstd') ? await readHead(path) : null
    const envelope = header ?? {}
    const id = plainId(envelope.id) ?? dir.id
    index.set(id, {
      id,
      path,
      createdAt: typeof envelope.createdAt === 'number' ? envelope.createdAt : undefined,
      parentSession: plainId(envelope.parentSession),
      origin: typeof envelope.origin === 'string' ? envelope.origin : undefined,
      isSeeded: envelope.isSeeded === true,
      delegationDepth: typeof envelope.delegationDepth === 'number' ? envelope.delegationDepth : undefined,
      cwd: typeof envelope.cwd === 'string' ? envelope.cwd : undefined,
      title: undefined,
    })
  }))
  return index
}

/**
 * Read the billed usage of the named sessions.
 *
 * Only these logs are decompressed in full, which is what keeps opening the
 * panel on one session cheap even when the machine holds a gigabyte of history.
 */
export async function loadUsage(index, ids) {
  const usage = new Map()
  await Promise.all([...ids].map(async (id) => {
    const entry = index.get(id)
    if (entry === undefined) return
    let text
    try {
      const raw = await readFile(entry.path)
      text = entry.path.endsWith('.zstd') ? decompressLog(raw) : raw.toString('utf8')
    } catch {
      return
    }
    if (text === null) return
    usage.set(id, foldUsage(text))
  }))
  return usage
}

/**
 * The session and every session below it, depth first.
 *
 * A cycle is impossible in a well-formed log, but `seen` guards against a
 * hand-edited or corrupted parent link looping forever.
 */
export function treeOf(index, rootId) {
  const children = new Map()
  for (const session of index.values()) {
    if (session.parentSession === undefined) continue
    const list = children.get(session.parentSession)
    if (list === undefined) children.set(session.parentSession, [session])
    else list.push(session)
  }

  const collected = []
  const seen = new Set()
  const walk = (id, depth) => {
    if (seen.has(id)) return
    seen.add(id)
    const session = index.get(id)
    if (session === undefined) return
    collected.push({ session, depth })
    for (const child of children.get(id) ?? []) walk(child.id, depth + 1)
  }
  walk(rootId, 0)
  return collected
}

/**
 * Gather the usage of a whole tree, keeping seeded replays out of the sum.
 *
 * A forked session is seeded with a copy of its parent's history, so its log
 * replays events the parent already paid for. Billing those again would
 * overstate the tree; the ids are returned so the panel can say what it left
 * out rather than quietly reporting a smaller number.
 */
export async function usageOfTree(index, entries) {
  const live = entries.filter(({ session }) => session.isSeeded !== true)
  const skipped = entries.filter(({ session }) => session.isSeeded === true).map(({ session }) => session.id)
  const perSession = await loadUsage(index, live.map(({ session }) => session.id))
  const usage = []
  for (const { session } of live) {
    for (const row of perSession.get(session.id) ?? []) usage.push(row)
  }
  return { usage, perSession, skipped }
}
