import { z } from 'zod';

const ID_MESSAGE = 'Id must be a positive whole number.';

export const deadJobsQuerySchema = z.object({ topic: z.string().min(1).max(100).optional() });
export const jobParamsSchema = z.object({
  id: z.coerce
    .number({ error: ID_MESSAGE })
    .int(ID_MESSAGE)
    .positive(ID_MESSAGE)
    .max(Number.MAX_SAFE_INTEGER, ID_MESSAGE),
});

export type DeadJobsQuery = z.infer<typeof deadJobsQuerySchema>;
export type JobParams = z.infer<typeof jobParamsSchema>;
