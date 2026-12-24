import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const BotProjectTarget = lazyZodSchema(() => {
  const id = z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes('\0'))
  return z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('project'), projectId: id }),
    z.strictObject({
      kind: z.literal('workspace'),
      workspaceId: id,
      instanceId: id.optional(),
      projectId: id.optional()
    })
  ])
})
export type BotProjectTarget = z.infer<typeof BotProjectTarget>
