import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { sha256 } from './transcript.js'

/** 计算会话在 `$DSH_HOME/freehand/sessions/` 下的内部状态与归档根目录。 */
export function sessionRoot(id) {
  const raw = String(id)
  // 对不安全的会话 ID 做哈希兜底，防止路径穿越
  const segment = /^[a-z0-9_-][a-z0-9._-]*$/i.test(raw) && !raw.endsWith('.')
    ? raw : `session-${sha256(raw)}`
  return path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'freehand', 'sessions', segment)
}

/**
 * 根据当前执行主机与沙箱策略决定工作副本 `transcript.json` 的存放位置：
 * - 远端执行主机 / 只读或未知策略：返回 `null`（暂停工作副本编辑）
 * - `danger-full-access`：放在 `$DSH_HOME/freehand/sessions/<id>/`
 * - `workspace-write`：放在会话工作区 `.freehand/sessions/<id>/`
 *
 * Only resolve local paths under an explicit, current policy. Auto uses the host's full sandbox mode.
 */
export function locationFor(ctx, session) {
  const directory = ctx.get?.('workingDirectory')
  if (directory?.host?.(session)) return null
  const policy = ctx.get?.('sandboxPolicy')?.resolve({ session })
  const home = sessionRoot(session.id)
  if (!policy) return { root: home }
  if (policy?.mode === 'danger-full-access') return { root: home }
  if (policy?.mode !== 'workspace-write') return null
  const cwd = policy.workspaceRoot
  if (!cwd || !path.isAbsolute(cwd)) return null
  const workspaceBase = path.resolve(cwd, '.freehand')
  return { workspaceBase, root: path.join(workspaceBase, 'sessions', path.basename(home)) }
}

/** 校验 `baseline.json` 中记录的旧路径是否仍属于合法的本会话工作副本位置。 */
export function recordedLocation(home, id, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'transcript.json') return undefined
  const resolved = path.resolve(file)
  const homeRoot = path.resolve(home)
  if (resolved === path.join(homeRoot, 'transcript.json')) return { root: homeRoot }
  const root = path.dirname(resolved)
  const sessions = path.dirname(root)
  const workspaceBase = path.dirname(sessions)
  const expected = path.basename(sessionRoot(id))
  if (path.basename(root) !== expected || path.basename(sessions) !== 'sessions' || path.basename(workspaceBase) !== '.freehand') return undefined
  return { root, workspaceBase }
}

/** 确保目录为真实物理目录（拒绝符号链接，防止目录逃逸）。 */
function checkDirectory(dir, create) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`expected a physical directory: ${dir}`)
}

// Refuse to follow workspace links into an unrelated directory. Never replace a user's ignore rules.
export function checkLocation({ root, workspaceBase }, create = false) {
  if (workspaceBase) {
    const workspace = path.dirname(workspaceBase)
    checkDirectory(workspace)
    checkDirectory(workspaceBase, create)
    if (create) {
      const ignore = path.join(workspaceBase, '.gitignore')
      try { fs.writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 }) }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
        const stat = fs.lstatSync(ignore)
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('expected a regular .freehand/.gitignore')
        const text = fs.readFileSync(ignore, 'utf8')
        if (!text.split(/\r?\n/).some(line => line.trim() === '*' || line.trim() === 'sessions/')) {
          fs.appendFileSync(ignore, `${text.endsWith('\n') || text.length === 0 ? '' : '\n'}sessions/\n`, 'utf8')
        }
      }
    }
    checkDirectory(path.join(workspaceBase, 'sessions'), create)
  } else if (create) {
    fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 })
  }
  checkDirectory(root, create)
}

/** 读取工作副本原文；只接受普通且无硬链接的文件。 */
export function readCopy(location) {
  checkLocation(location)
  const file = path.join(location.root, 'transcript.json')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('expected a regular transcript file')
  return fs.readFileSync(file)
}

/** 通过“同目录临时文件 + rename”原子写入，避免模型或宿主读到半截 JSON。 */
export function writeAtomic(file, raw) {
  const temporary = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, raw, { flag: 'wx', mode: 0o600 })
  try { fs.renameSync(temporary, file) }
  catch (error) {
    try { fs.unlinkSync(temporary) } catch { /* Preserve the original failure. */ }
    throw error
  }
}
