import { z } from '@hono/zod-openapi';

export const SwitchRepeatSchema = z.object({
  // Repeat cycles through 3 modes; more clicks are meaningless and a huge
  // value would make the renderer loop forever
  iteration: z.number().int().min(0).max(3),
});
