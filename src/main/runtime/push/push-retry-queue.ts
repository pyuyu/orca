import { deviceRevoked, onDeviceRevoked } from '../agent-session/launch/thread-directory-generation'
import { PrivateNotificationIds } from './notifications/mobile-notification-replay'
import type { MobileNotificationEvent } from './notifications/runtime-mobile-notification-controller'
import type { PushTarget } from './push-target-registry'

// 只持有仍获授权的设备快照。撤权后定时器只保留一个失效键。
export class PushRetryQueue {
  private readonly hidden = new PrivateNotificationIds()
  private readonly pending = new Map<
    symbol,
    {
      event: MobileNotificationEvent
      targets: readonly PushTarget[]
      run: (targets: readonly PushTarget[]) => void
    }
  >()
  private unsubscribe?: () => void
  // 取消最后一个接收者的重试时同时丢弃 payload。
  start() {
    this.unsubscribe ??= onDeviceRevoked((id) => {
      for (const [key, item] of this.pending) {
        item.targets = item.targets.filter((t) => t.deviceId !== id)
        if (!item.targets.length) {
          this.take(key)
        }
      }
    })
  }
  // 停止时解除全部定时器引用。
  stop() {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const key of this.pending.keys()) {
      this.take(key, true)
    }
  }
  // 问题重试可能只带通知 ID。
  excludes(event: MobileNotificationEvent) {
    if (!this.hidden.excludes(event)) {
      return false
    }
    for (const [key, item] of this.pending) {
      if (this.hidden.excludes(item.event)) {
        this.take(key, true)
      }
    }
    return true
  }
  // 保持原始受众，不能在重试期间加入新设备。
  add(
    event: MobileNotificationEvent,
    targets: readonly PushTarget[],
    run: (targets: readonly PushTarget[]) => void
  ) {
    const key = Symbol()
    this.pending.set(key, {
      event,
      targets: targets.filter((t) => !deviceRevoked(t.deviceId)),
      run
    })
    if (this.excludes(event) || !this.pending.get(key)?.targets.length) {
      this.take(key, true)
    }
    return () => this.take(key)
  }
  // 单次消费。
  private take(key: symbol, cancel = false) {
    const item = this.pending.get(key)
    this.pending.delete(key)
    if (item) {
      item.run(cancel ? [] : item.targets)
    }
  }
}
