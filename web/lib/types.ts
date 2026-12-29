export type Citation = {
  n: number;
  kind: 'knowledge' | 'web';
  title: string;
  uri: string | null;
  snippet: string;
  score?: number;
  chunkId?: number;
  sourceTitle?: string;
};

export type ToolStep = {
  name: string;
  args: Record<string, any>;
  status: 'running' | 'done';
  ms?: number;
  results?: number;
  /** One-line outcome from the tool itself, e.g. "142 lines", "exit 0". */
  detail?: string;
  ok?: boolean;
  path?: string;
};

export type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations: Citation[];
  steps?: ToolStep[];
  latency_ms?: number | null;
  verification?: Verification | null;
  verifying?: boolean;
  streaming?: boolean;
  error?: string;
};

export type Conversation = {
  id: string;
  title: string;
  pinned: boolean;
  updated_at: string;
  n_messages?: number;
};

export type Source = {
  id: string;
  kind: 'file' | 'web' | 'connector' | 'manual';
  title: string;
  uri: string | null;
  status: 'pending' | 'processing' | 'ready' | 'error';
  error: string | null;
  n_documents: number;
  n_chunks: number;
  meta: Record<string, any>;
  created_at: string;
};

export type Stats = {
  sources: number;
  documents: number;
  chunks: number;
  cached_embeddings: number;
  tokens: number;
  by_kind: { kind: string; n: number }[];
};

export type Mode = 'auto' | 'knowledge' | 'web' | 'off';

export type ClaimVerdict = {
  claim: string;
  cites: number[];
  verdict: 'supported' | 'partial' | 'unsupported';
  reason?: string;
};

export type Verification = {
  checked: number;
  supported: number;
  partial: number;
  unsupported: number;
  problems: ClaimVerdict[];
};
