import type { DeviceRegistry } from '../runtime/rpc/server/pairing/device-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { RpcContext } from '../runtime/rpc/core'
import { rpcCallerOperationKey } from '../runtime/rpc/callers/rpc-caller-identity'
import {
  revokeProjectDevice,
  deviceRevoked
} from '../runtime/agent-session/launch/thread-directory-generation'
import { projectDevices } from '../runtime/orchestration/db/bot-requests/bot-conversation-acts-for-store'
const registries = new WeakMap<OrcaRuntimeService, (principal: string) => boolean | undefined>()
// 使用运行时实际服务的注册表，绝不让辅助读取的另一份注册表撤销本宿主许可。
export function restoreProjectDevices(
  runtime: OrcaRuntimeService,
  registry: Pick<DeviceRegistry, 'getDevice' | 'isReadable'> | null
) {
  const check = (deviceId: string) => {
    if (!registry?.isReadable()) {
      return undefined
    }
    const row = registry.getDevice(deviceId)
    return (
      !!row &&
      row.scope === 'runtime' &&
      row.lastSeenAt > 0 &&
      !row.parentDeviceId &&
      !row.delegatedBrowser &&
      !row.ephemeral &&
      !row.bearerRetired
    )
  }
  registries.set(runtime, check)
  try {
    const db = runtime.getExistingOrchestrationDbForReceipts?.()
    if (db) {
      for (const id of projectDevices.call(db)) {
        if (check(id) === false) {
          revokeProjectDevice(id)
        }
      }
    }
  } catch {
    // 数据库尚未打开时，每个根首次使用前仍须核验。
  }
}

// 只有真实桌面所有者或直接配对的桌面拥有显式上下文，转授权与移动订阅均不授予。
export function projectPrincipal(ctx: Partial<RpcContext>) {
  const caller = ctx.caller,
    scope = ctx.callerScope
  if (
    ctx.plugin ||
    ctx.orchestrationCaller ||
    !caller ||
    deviceRevoked(ctx.pairedDeviceId) ||
    ctx.pairedDeviceParentId ||
    ctx.signal?.aborted
  ) {
    return null
  }
  if (
    caller.kind === 'desktop' &&
    (!scope || scope.kind === 'owner') &&
    ctx.clientId === 'desktop-renderer' &&
    ctx.windowKey
  ) {
    return rpcCallerOperationKey(caller)
  }
  if (
    caller.kind === 'paired-device' &&
    !caller.agent &&
    caller.deviceId === ctx.pairedDeviceId &&
    scope?.kind === 'runtime-paired' &&
    !scope.browser &&
    ctx.clientKind === 'runtime'
  ) {
    return rpcCallerOperationKey(caller)
  }
  return null
}

// 数据库延迟启动时也在首读验证原主体，失证的设备不能恢复投递。
export function activeProjectPrincipal(runtime: OrcaRuntimeService, principal: string) {
  const check = registries.get(runtime)
  if (principal === 'trusted-local:desktop') {
    return true
  }
  if (!check || deviceRevoked(principal)) {
    return false
  }
  const active = check(principal)
  if (active === false) {
    revokeProjectDevice(principal)
  }
  return active === true
}
