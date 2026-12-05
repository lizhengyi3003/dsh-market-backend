import {z} from 'zod';

export const agentOptionsSchema = z.object({
  webSearch: z.boolean().default(false),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).default('low'),
  fast: z.boolean().default(false),
});

export type AgentOptions = z.infer<typeof agentOptionsSchema>;

export interface WebSource {
  title: string;
  url: string;
}

export interface NativeSearch {
  id: string;
  query: string;
  sources: WebSource[];
}

export interface ModelObservation {
  serviceTier: string | null;
  searches: NativeSearch[];
  sources: WebSource[];
}

/** Add supported per-answer controls without changing the model or tool permissions. */
export function modelRequestOptions(options: AgentOptions) {
  return {
    reasoning: {effort: options.reasoningEffort},
    service_tier: options.fast ? 'priority' : 'default',
    ...(options.webSearch ? {include: ['web_search_call.action.sources']} : {}),
  };
}
