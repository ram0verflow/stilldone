// The subset of A2A 1.0 that Jira uses for remote agents.
// See docs/reference/atlassian-remote-agents-in-jira.md.

export type TaskState =
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_AUTH_REQUIRED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_FAILED';

export const TERMINAL: ReadonlySet<TaskState> = new Set([
  'TASK_STATE_REJECTED', 'TASK_STATE_COMPLETED', 'TASK_STATE_CANCELED', 'TASK_STATE_FAILED',
]);

export type Part = { text: string } | { data: Record<string, unknown> };

export interface A2AMessage {
  role: 'ROLE_USER' | 'ROLE_AGENT';
  parts: Part[];
  messageId: string;
  contextId?: string;
  taskId?: string;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: TaskState; message: A2AMessage; timestamp: string };
}

/** The data part Jira sends on assignment, @mention, workflow and automation. */
export interface InvocationData {
  userAccountId?: string;
  agentAccountId?: string;
  invocationType?: 'ISSUE_ASSIGNMENT' | 'ISSUE_COMMENT_MENTION' | 'ISSUE_WORKFLOW_ASSIGNMENT' | 'ISSUE_MANUAL_TRIGGER' | 'AUTOMATION';
  issue?: { id: string; fields: { key: string; summary?: string; description?: string } };
  comment?: { id: string; body?: string };
  automation?: { prompt?: string };
}

export interface RpcRequest {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export const RpcErrors = {
  parse: { code: -32700, message: 'Parse error' },
  invalidRequest: { code: -32600, message: 'Invalid request' },
  methodNotFound: { code: -32601, message: 'Method not found' },
  invalidParams: { code: -32602, message: 'Invalid params' },
  internal: { code: -32603, message: 'Internal error' },
  taskNotFound: { code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' },
  taskNotCancelable: { code: -32002, message: 'Task cannot be canceled', reason: 'TASK_NOT_CANCELABLE' },
  unsupported: { code: -32004, message: 'Unsupported operation', reason: 'UNSUPPORTED_OPERATION' },
} as const;

export function textOf(m: A2AMessage): string {
  return m.parts.flatMap((p) => ('text' in p ? [p.text] : [])).join('\n');
}

export function dataOf(m: A2AMessage): InvocationData | undefined {
  for (const p of m.parts) if ('data' in p) return p.data as InvocationData;
  return undefined;
}
