import type { AgentDiagnostic } from "../../../packages/agent/src/runtime-diagnostics.ts";
import type { HTTPMethods } from "fastify";
import type { IncomingHttpHeaders } from "node:http";
import { openLocalRuntime } from "./runtime.ts";
import { installApiWorker } from "./api-worker-runtime.ts";

export type ApiRequest = { kind: 'request'; id: number; method: HTTPMethods; url: string; headers: IncomingHttpHeaders; body?: Uint8Array; stream?: boolean };
export type ApiResponse = { kind: 'response'; id: number; status: number; headers: Record<string, string>; body: Uint8Array };
export type ApiStreamStart = { kind: 'stream-start'; id: number; status: number; headers: Record<string, string>; ownsExecution: boolean; executionDone: boolean };
export type ApiStreamChunk = { kind: 'stream-chunk'; id: number; sequence: number; body: Uint8Array };
export type ApiStreamEnd = { kind: 'stream-end'; id: number };
export type ApiStreamError = { kind: 'stream-error'; id: number };
export type ApiStreamOperationEnd = { kind: 'stream-operation-end'; id: number };
export type ApiStreamPull = { kind: 'stream-pull'; id: number; sequence: number };
export type ApiStreamCancel = { kind: 'stream-cancel'; id: number };
export type ApiWorkerMessage = ApiResponse | ApiStreamStart | ApiStreamChunk | ApiStreamEnd | ApiStreamError | ApiStreamOperationEnd | { kind: 'ready' };
export type ApiParentMessage = ApiRequest | ApiStreamPull | ApiStreamCancel | { kind: 'initialize' } | { kind: 'cancel'; id: number } | { kind: 'configure'; id: number; key: string | null } | { kind: 'diagnostic'; id: number; requestId: string; event: AgentDiagnostic } | { kind: 'close' };

installApiWorker(openLocalRuntime);
