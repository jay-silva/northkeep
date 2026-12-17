export type ImportSource = 'chatgpt' | 'claude' | 'paste' | 'converse';

export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export interface ImportedMessage {
  role: 'user' | 'assistant';
  text: string;
  created_at: string | null;
}

export interface ImportedConversation {
  id: string;
  title: string;
  source: ImportSource;
  created_at: string | null;
  messages: ImportedMessage[];
}

export interface MemoryCandidate {
  type: 'episodic' | 'semantic' | 'procedural' | 'working' | 'identity';
  content: string;
  confidence: number;
  origin: {
    source: ImportSource;
    conversation_id?: string;
    conversation_title?: string;
  };
}
