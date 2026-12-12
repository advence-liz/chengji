import { z } from 'zod';
/** One input contract for local tools, both registry metadata and actual model tools. */
export const localBrowseSchema=z.object({query:z.string().trim().max(200).optional(),content:z.boolean().optional()}).strict();
export const localReadSchema=z.object({path:z.string().min(1).max(1024),offset:z.number().int().min(0).max(2_000_000).default(0),limit:z.number().int().min(1).max(8000).default(8000)}).strict();
export const localProposalSchema=z.object({path:z.string().min(1).max(1024),text:z.string().max(2_000_000)}).strict();
export const fileChangesSchema=z.object({after:z.string().max(256_000)}).strict();
