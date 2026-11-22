import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const entrySchema = z.object({
  id: z.string(), category: z.string(), title: z.string(),
  characters: z.number().nonnegative(), tokens: z.number().nonnegative(),
  preview: z.string(),
  loadedSkill: z.object({ name: z.string(), filePath: z.string() }).optional(),
});
// Skill loads that leave no skill text in recorded results: a Claude Code Skill tool call,
// a /skill command typed by the user, or a file read recorded without its content.
export const skillLoadSchema = z.object({
  name: z.string(), filePath: z.string(),
  via: z.enum(['skill-tool', 'command', 'file-read']),
  tokens: z.number().nonnegative().nullable(),
  description: z.string().nullable(),
});
export const breakdownSchema = z.object({
  entries: z.array(entrySchema), notices: z.array(z.string()),
  source: z.string().nullable(), compacted: z.boolean(),
  skillLoads: z.array(skillLoadSchema).optional(),
});
export type Entry = z.infer<typeof entrySchema>;
export type SkillLoad = z.infer<typeof skillLoadSchema>;
export type Breakdown = z.infer<typeof breakdownSchema>;
export const hostContract = defineRpcContract({
  inspect: {
    input: z.object({ sessionId: z.string().uuid(), codexHome: z.string().max(4096) }),
    output: breakdownSchema,
  },
});
export const rpcContract = defineRpcContract({
  inspect: {
    input: z.object({ threadId: z.string().regex(/^thr_[a-zA-Z0-9]+$/), source: z.enum(['shared', 'codex']).default('shared') }),
    output: breakdownSchema.extend({
      provider: z.string(), updatedAt: z.number(),
      skills: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().nullable(), filePath: z.string(), scope: z.string(), pluginId: z.string().nullable() })),
      usage: z.object({ usedTokens: z.number(), modelContextWindow: z.number(), estimated: z.boolean() }).nullable(),
    }),
  },
});
