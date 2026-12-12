import {z} from 'zod';
import {documentNodeSchema, documentNodeTypes, documentSchema} from '../../core/src/index.ts';

const nodeGuide = `Types: ${documentNodeTypes.join('|')}. Lists: bulletList/orderedList > listItem > paragraph/text. Keep media.`;
// Describe subtrees once instead of inlining the same contract at every depth
// in every tool. The core's bounded recursive validator still checks ALL nodes.
const nodeContract = z.object({
  type: z.enum(documentNodeTypes),
  text: z.string().optional(),
  attrs: z.looseObject({}).optional(),
  marks: z.array(z.object({type:z.enum(['bold','italic','strike','code','link']),attrs:z.looseObject({}).optional()}).strict()).optional(),
  content: z.array(z.looseObject({})).optional().describe(nodeGuide),
}).strict();
function validatedBy(schema:typeof documentNodeSchema) {
  return (value:unknown,context:z.RefinementCtx) => {
    const parsed=schema.safeParse(value);
    if(!parsed.success) for(const issue of parsed.error.issues) context.addIssue({code:'custom',message:issue.message,path:issue.path});
  };
}
export const modelDocumentNodeSchema = nodeContract.superRefine(validatedBy(documentNodeSchema));
export const modelDocumentSchema = nodeContract.extend({type:z.literal('doc')}).superRefine(validatedBy(documentSchema));
