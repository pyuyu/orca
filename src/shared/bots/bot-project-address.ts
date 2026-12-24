export const projectChatPrefix = 'bctx_'
// 保留命名空间用于在数据库无法读取时仍辨别私有地址。
export function projectAddress(value: unknown): boolean {
  return typeof value === 'string' && value.includes(projectChatPrefix)
}

// 显式根在地址中保留前缀。扫描已解析的嵌套信封，不把正文当作地址。
export function projectReferences(value: unknown) {
  const roots = new Set<string>()
  const pending: unknown[] = [value]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string' && projectAddress(item)) {
      for (const match of item.matchAll(/bctx_[a-f0-9-]{36}/g)) {
        roots.add(match[0])
      }
    } else if (item && typeof item === 'object' && !ArrayBuffer.isView(item)) {
      for (const [key, child] of Object.entries(item)) {
        if (!['text', 'body', 'prompt', 'content', 'data', 'objective'].includes(key)) {
          pending.push(child)
        }
      }
    }
  }
  return roots
}
