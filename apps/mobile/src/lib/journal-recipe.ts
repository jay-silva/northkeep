
export const CONVERSATIONS_SCOPE = 'conversations';

export const JOURNAL_SEED_MEMORY = {
  content: 'This scope holds automatic chat summaries from my AI apps.',
  type: 'semantic',
  scope: CONVERSATIONS_SCOPE,
} as const;

export const JOURNAL_PATTERN_SCHEDULED_TASK =
  'Review my conversations from today. For each substantive one, write a two or three ' +
  'sentence summary. Store each summary in NorthKeep using memory_remember with type ' +
  '"episodic" and scope "conversations". Skip small talk and anything already stored.';

export const JOURNAL_PATTERN_STANDING_INSTRUCTION =
  'Store this in NorthKeep as a procedural memory in scope "conversations": At the end of ' +
  'each substantive conversation, write a concise summary of it to NorthKeep as one episodic ' +
  'memory in scope "conversations". Do this when the conversation is winding down, or ' +
  'whenever I say "log this".';

export const JOURNAL_HONESTY_NOTE =
  'these summaries live in a shared scope, so they sit on the connector encrypted at rest ' +
  'until they sync into your vault. After a Sync you can unshare the scope any time; the ' +
  'server copies delete and your vault keeps everything.';

export function hasConversationsScope(entries: ReadonlyArray<{ scope: string }>): boolean {
  return entries.some((e) => e.scope === CONVERSATIONS_SCOPE);
}
