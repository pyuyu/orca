import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { ThreadDirectory } from '../../../../shared/agent-session/lifecycle/thread-location'
import { isDeepStrictEqual } from 'node:util'

export type ThreadAdmission = {
  workspaceId: string
  directory?: ThreadDirectory
  projectRoot?: string
  generation: Int32Array
}
const generations = new Map<string, Int32Array>()

// 代次对象只交给本地写线程，不能序列化进日志或接口响应。
export function captureThreadAdmission(
  record?: AgentSessionRecord | null
): ThreadAdmission | undefined {
  if (record?.botProjectRootId) {
    const root = record.botProjectRootId
    const generation = projectGenerations.get(root) ?? new Int32Array(new SharedArrayBuffer(4))
    projectGenerations.set(root, generation)
    return {
      workspaceId: record.location.workspaceId,
      projectRoot: record.botProjectRootId,
      generation
    }
  }
  if (!record?.threadDirectory) {
    return
  }
  const { workspaceId } = record.location
  const generation = generations.get(workspaceId) ?? new Int32Array(new SharedArrayBuffer(4))
  generations.set(workspaceId, generation)
  return { workspaceId, generation, directory: record.threadDirectory }
}

// 即使路径先变更再改回，旧的准入也必须撤销。
export function invalidateThreadDirectory(workspaceId: string) {
  void invalidateProjectAdmission({ workspaceId })
  const generation = generations.get(workspaceId)
  if (generation) {
    Atomics.store(generation, 0, 1)
    generations.delete(workspaceId)
  }
}

// 只允许 SQL 中的同一工作区、目录身份和仍然有效的代次提交。
export function verifyThreadAdmission(
  admission: ThreadAdmission,
  record: AgentSessionRecord | null | undefined
) {
  if (
    record?.location.workspaceId !== admission.workspaceId ||
    admission.projectRoot !== record.botProjectRootId ||
    !isDeepStrictEqual(record.threadDirectory, admission.directory) ||
    Atomics.load(admission.generation, 0) !== 0
  ) {
    throw new Error('thread_directory_changed')
  }
}

export type ProjectSelector =
  | { root: string }
  | { profile: string }
  | { principal: string }
  | { projectId: string }
  | { workspaceId: string }
type Scope = {
  root: string
  profile: string
  principal: string
  projectId?: string
  workspaceId?: string
}
const projectGenerations = new Map<string, Int32Array>()
const scopes = new Map<string, Scope>()
const paused = new Set<string>()
let persist: ((scope: ProjectSelector) => Promise<unknown>) | undefined
const pending = new Set<ProjectSelector>()

// 写入期间同步封住匹配的主体和目标。尚未装载的根由写线程按持久索引同步暂停。
export function installProjectRevocation(write: typeof persist) {
  persist = write
}

// 验证目标关联后登记，后续目录事件无需全库扫描。
export function trackProjectScope(scope: Scope) {
  scopes.set(scope.root, scope)
  return paused.has(scope.root) || [...pending].some((selector) => matches(scope, selector))
}

// 所有选择条件均由宿主生成。
function matches(scope: Scope, selector: ProjectSelector) {
  if ('root' in selector) {
    return scope.root === selector.root
  }
  if ('principal' in selector) {
    return scope.principal === selector.principal
  }
  if ('profile' in selector) {
    return scope.profile === selector.profile
  }
  if ('workspaceId' in selector) {
    return scope.workspaceId === selector.workspaceId
  }
  return scope.projectId === selector.projectId
}

// 先让写线程中匹配的共享许可失效，再持久化撤权。
export function invalidateProjectAdmission(selector: ProjectSelector) {
  for (const [root, scope] of scopes) {
    if (matches(scope, selector)) {
      paused.add(root)
    }
  }
  for (const [root, generation] of projectGenerations) {
    if (!paused.has(root) && !('root' in selector && selector.root === root)) {
      continue
    }
    Atomics.store(generation, 0, 1)
    projectGenerations.delete(root)
  }
  if ('root' in selector) {
    paused.add(selector.root)
  }
  if (persist) {
    pending.add(selector)
    return persist(selector).then(
      () => {
        pending.delete(selector)
      },
      () => {
        console.warn('[bots] project delivery remains paused')
      }
    )
  }
  return undefined
}

const revoked = new Set<string>()
const listeners = new Set<(principal: string) => void>()
// 同步撤销当前连接和推送重试。配对标识不会分配给另一设备。
export function revokeProjectDevice(principal: string) {
  revoked.add(principal)
  for (const listener of listeners) {
    listener(principal)
  }
  void invalidateProjectAdmission({ principal })
}
// 新帧一律重新判权。
export function deviceRevoked(principal: string | undefined) {
  return !!principal && revoked.has(principal)
}
// 让推送器立即丢弃已撤权收件人的暂存副本。
export function onDeviceRevoked(listener: (principal: string) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
