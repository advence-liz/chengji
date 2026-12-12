import { z } from 'zod';

export const triageInputSchema = z.object({ text: z.string().trim().min(1).max(4000) }).strict();
export const triageResultSchema = z.object({
  category: z.enum(['support', 'feedback', 'other']),
  priority: z.enum(['normal', 'urgent']),
  summary: z.string().trim().min(1).max(240),
}).strict();
export type TriageResult = z.infer<typeof triageResultSchema>;
