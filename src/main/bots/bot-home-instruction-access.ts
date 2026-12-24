import { randomUUID } from 'node:crypto'
import {
  lstat,
  open,
  readFile,
  realpath,
  readdir,
  rename,
  unlink,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { errnoCodeOrUnknown } from '../../shared/errors/errno-code'

const prefix = '.orca-instruction-'
const writer = `${prefix}writer`
const residue = [
  '.hermes.md',
  '.goosehints',
  'GEMINI.md',
  'QWEN.md',
  'AGENTS.local.md',
  'CODEBUDDY.local.md',
  'AGENTS.override.md',
  'CLAUDE.local.md',
  '.kimi-code/AGENTS.md',
  '.cline/rules/orca.md',
  '.claude/CLAUDE.md',
  '.claude/rules',
  '.cursor/rules'
]

// 只接受明确不存在，权限错误和损坏的链接均视为占用。
async function absent(path: string) {
  try {
    await lstat(path)
    return false
  } catch (error) {
    if (errnoCodeOrUnknown(error) === 'ENOENT') {
      return true
    }
    throw error
  }
}

// 进程号复用、权限不足与未知系统错误都不能证明进程已退出。
function absentPid(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined
  }
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errnoCodeOrUnknown(error) === 'ESRCH' ? true : undefined
  }
}

// 崩溃后只有宿主与已登记的子进程都消失才可回收。启动中断、旧格式及非正常释放保持隔离。
async function conflicts(home: string, name: string, read: boolean) {
  for (const entry of await readdir(home)) {
    if (entry === name) {
      continue
    }
    if (entry.includes('.orca-saved-')) {
      return true
    }
    if (!entry.startsWith(prefix)) {
      continue
    }
    const match = /^\.orca-instruction-([a-f0-9-]{36})\.(\d+)\.(idle|starting|\d+)$/.exec(entry)
    if (!match) {
      return true
    }
    const [, key, holder, child] = match
    const file = join(home, entry)
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.nlink !== 1 || (await readFile(file, 'utf8')) !== key) {
        return true
      }
      const gone = absentPid(Number(holder))
      if (gone) {
        if (child !== 'idle' && !absentPid(Number(child))) {
          return true
        }
        await unlink(file)
      } else if (gone === undefined || !read) {
        return true
      }
    } catch (error) {
      // 其他读者释放或转换文件名时，写者不能假定转换后的文件已消失。
      if (errnoCodeOrUnknown(error) !== 'ENOENT' || !read) {
        return true
      }
    }
  }
  return false
}

// 先登记再互查。交叉进入时至多一方成功，崩溃留下的未知占用不按时间强拆。
async function lease(home: string, read: boolean) {
  const nonce = randomUUID()
  const stem = `${prefix}${nonce}.${process.pid}.`
  let name = read ? `${stem}idle` : writer
  let file = join(home, name)
  await writeFile(file, nonce, { flag: 'wx', mode: 0o600 })
  const check = async () => {
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file) {
      throw new Error('bot_context_lease_changed')
    }
    const handle = await open(file, 'r')
    try {
      if ((await handle.readFile('utf8')) !== nonce) {
        throw new Error('bot_context_lease_changed')
      }
    } finally {
      await handle.close()
    }
  }
  let pendingExit: AbortSignal | undefined
  const release = async (proven = true): Promise<void> => {
    await check()
    if (!proven && !pendingExit?.aborted) {
      // 终止信号不能证明退出。保留隔离标记，重启后同样拒绝新读者和写者。
      const isolated = join(home, `${prefix}unproven-${nonce}`)
      await rename(file, isolated)
      file = isolated
      // 更名期间也可能收到退出证明。只回收仍属于本次租约的标记。
      if (pendingExit?.aborted) {
        await release()
      } else {
        pendingExit?.addEventListener(
          'abort',
          () => {
            void release().catch(() => {})
          },
          { once: true }
        )
      }
      return
    }
    await unlink(file)
  }
  try {
    await check()
    if (await conflicts(home, name, read)) {
      throw new Error('bot_context_home_in_use')
    }
    // 更名使崩溃恢复始终看见一个完整状态，不能把尚未回报 PID 的子进程当作未启动。
    const mark = async (stage: string) => {
      const next = stem + stage
      if (name === next) {
        return
      }
      await check()
      await rename(file, join(home, next))
      name = next
      file = join(home, next)
    }
    return {
      check,
      release,
      waitForExit: (signal: AbortSignal) => {
        pendingExit = signal
      },
      spawning: () => mark('starting'),
      spawned: (pid: number) => mark(String(pid))
    }
  } catch (error) {
    await release()
    throw error
  }
}

// 仅共享 Bot Home 需要跨进程互斥，普通仓库不产生租约文件。
export async function botHomeWriter(folder: string, creating = false) {
  const home = await realpath(folder)
  if (!creating && (await absent(join(home, 'bot.json')))) {
    return undefined
  }
  return (await lease(home, false)).release
}

// 打开前后都校验实际文件，拒绝链接、被调换的目录及任何额外默认指令。
export async function readBotHomeInstructions(
  folder: string,
  files: readonly { path: string; text: string }[]
) {
  const home = await realpath(folder)
  const identity = await lstat(home, { bigint: true })
  const held = await lease(home, true)
  const verify = async () => {
    await held.check()
    if (await conflicts(home, '', true)) {
      throw new Error('bot_context_home_in_use')
    }
    for (const file of files) {
      const path = join(home, file.path)
      const expected = Buffer.from(file.text)
      const before = await lstat(path, { bigint: true })
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size !== BigInt(expected.length) ||
        (await realpath(path)) !== path
      ) {
        throw new Error('bot_context_home_not_clean')
      }
      const handle = await open(path, 'r')
      try {
        const info = await handle.stat({ bigint: true })
        if (
          info.dev !== before.dev ||
          info.ino !== before.ino ||
          !(await handle.readFile()).equals(expected)
        ) {
          throw new Error('bot_context_home_not_clean')
        }
        const after = await lstat(path, { bigint: true })
        if (info.dev !== after.dev || info.ino !== after.ino || info.ctimeNs !== after.ctimeNs) {
          throw new Error('bot_context_home_changed')
        }
      } finally {
        await handle.close()
      }
    }
    for (const path of residue) {
      if (!(await absent(join(home, path)))) {
        throw new Error('bot_context_home_not_clean')
      }
    }
    const current = await lstat(home, { bigint: true })
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      (await realpath(folder)) !== home
    ) {
      throw new Error('bot_context_home_changed')
    }
    await held.check()
  }
  try {
    await verify()
    return {
      verify,
      release: held.release,
      spawning: held.spawning,
      spawned: held.spawned,
      waitForExit: held.waitForExit
    }
  } catch (error) {
    await held.release()
    throw error
  }
}
