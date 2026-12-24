import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'

// 内部凭据与接收结果同一笔写入，绝不随连接器响应返回。
export const TurnProof = lazyZodSchema(() =>
  z.object({
    recipient: z.string().min(1),
    root: z.string().min(1),
    entries: z
      .array(
        z.object({
          automationId: z.string().min(1),
          botId: z.string().min(1),
          triggerId: z.string().min(1),
          key: z.string().min(1),
          source: z.string().min(1).nullable(),
          sourceRoot: z.string().min(1).nullable()
        })
      )
      .min(1)
  })
)
export type TurnProof = z.infer<typeof TurnProof>
