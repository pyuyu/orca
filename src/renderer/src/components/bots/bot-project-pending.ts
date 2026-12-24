import { committedTransaction, indexedDbConnection } from '@/app-shell/storage/indexeddb-connection'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'

let open: ReturnType<typeof indexedDbConnection> | undefined

// 同一选择的并发请求共享待确认键，重启后须由本人决定是否继续。
export async function pendingProjectStart(key: string) {
  const store = 'starts'
  open ??= indexedDbConnection(window.indexedDB, 'orca-bot-project-starts', 1, (db) =>
    db.createObjectStore(store)
  )
  const db = await open()
  const tx = db.transaction(store, 'readwrite')
  const committed = committedTransaction(tx)
  const entries = tx.objectStore(store)
  const read = entries.get(key)
  let id = createNonSecureContextUuid()
  let resumed = false
  read.onsuccess = () => {
    const value: unknown = read.result
    if (
      value &&
      typeof value === 'object' &&
      'id' in value &&
      typeof value.id === 'string' &&
      'at' in value &&
      typeof value.at === 'number' &&
      Date.now() - value.at < 86400000
    ) {
      id = value.id
      resumed = true
      return
    }
    entries.put({ id, at: Date.now() }, key)
  }
  await committed
  // 迟到的旧回复不能清掉另一窗口刚建立的请求。
  const finish = async () => {
    const change = db.transaction(store, 'readwrite')
    const done = committedTransaction(change)
    const rows = change.objectStore(store)
    const row = rows.get(key)
    row.onsuccess = () => {
      const value: unknown = row.result
      if (value && typeof value === 'object' && 'id' in value && value.id === id) {
        rows.delete(key)
      }
    }
    await done
  }
  return { id, resumed, finish }
}
