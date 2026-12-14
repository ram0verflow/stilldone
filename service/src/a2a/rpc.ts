import type { Caller, StillDoneAgent } from '../agent/agent.js';
import { RpcErrors, type A2AMessage, type RpcRequest } from './types.js';

type RpcError = { code: number; message: string; reason?: string };

function err(id: RpcRequest['id'], e: RpcError, meta?: Record<string, string>) {
  const error: Record<string, unknown> = { code: e.code, message: e.message };
  if (e.reason) {
    error.data = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: e.reason, domain: 'a2a-protocol.org', metadata: meta ?? {} }];
  }
  return { jsonrpc: '2.0' as const, id, error };
}

function ok(id: RpcRequest['id'], result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}

function isMessage(m: unknown): m is A2AMessage {
  const x = m as A2AMessage;
  return !!x && Array.isArray(x.parts) && typeof x.messageId === 'string';
}

/** Handles one JSON-RPC request body from Jira. Never throws. */
export async function handleRpc(raw: string, caller: Caller, agent: StillDoneAgent): Promise<unknown> {
  let req: RpcRequest;
  try {
    req = JSON.parse(raw) as RpcRequest;
  } catch {
    return err(null, RpcErrors.parse);
  }
  if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') return err(req?.id ?? null, RpcErrors.invalidRequest);
  const id = req.id ?? null;
  const params = req.params ?? {};
  try {
    switch (req.method) {
      case 'SendMessage': {
        const message = params.message;
        if (!isMessage(message)) return err(id, RpcErrors.invalidParams);
        const task = await agent.sendMessage(message, caller);
        return ok(id, { task });
      }
      case 'GetTask': {
        const taskId = String(params.id ?? '');
        const task = agent.getTask(taskId, caller);
        return task ? ok(id, task) : err(id, RpcErrors.taskNotFound, { taskId });
      }
      case 'CancelTask': {
        const taskId = String(params.id ?? '');
        const r = agent.cancelTask(taskId, caller);
        if (r === 'not_found') return err(id, RpcErrors.taskNotFound, { taskId });
        if (r === 'not_cancelable') return err(id, RpcErrors.taskNotCancelable, { taskId });
        return ok(id, r);
      }
      case 'SubscribeToTask':
      case 'SendStreamingMessage':
        // Streaming is not declared in the manifest, so Jira should not call these.
        return err(id, RpcErrors.unsupported);
      default:
        return err(id, RpcErrors.methodNotFound);
    }
  } catch (e) {
    console.error('rpc failed', req.method, e);
    return err(id, RpcErrors.internal);
  }
}
