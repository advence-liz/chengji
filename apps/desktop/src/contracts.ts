import type { RuntimeSnapshot } from '../../../packages/agent/src/runtime-config.ts';
import type { AgentDiagnostic } from '../../../packages/agent/src/runtime-diagnostics.ts';
import type { DirectoryBrowse } from '../../../packages/local-files/src/index.ts';
import type { LocalDiscoveryResult } from '../../../packages/agent/src/local-discovery.ts';
export type { LocalDiscoveryResult } from '../../../packages/agent/src/local-discovery.ts';
export type { DirectoryBrowse } from '../../../packages/local-files/src/index.ts';

export const channels = {
  chooseDirectory: 'files:choose-directory', read: 'files:read', propose: 'files:propose',
  accept: 'files:accept', reject: 'files:reject', restore: 'files:restore', generate: 'files:generate', cancel: 'files:cancel',
  browse: 'files:browse', discover: 'files:discover', cancelBrowse: 'files:cancel-browse', revoke: 'files:revoke',
} as const;

export type FileProposal = {
  id: string; path: string; before: string; after: string; diff: string; baseHash: string;
  status: 'pending' | 'applying' | 'accepted' | 'rejected' | 'restored';
};
export type FileRequest = { id: number; method: 'read' | 'propose' | 'accept' | 'reject' | 'restore' | 'generate' | 'discover' | 'cancel' | 'browse' | 'cancelBrowse'; argument: unknown; runtimeSnapshot?:RuntimeSnapshot; requestId?:string };
export type FileWorkerMessage = { kind:'diagnostic'; requestId:string; event:AgentDiagnostic } | FileResponse;
export type FileResponse = { id: number; ok: true; value: string | FileProposal | DirectoryBrowse | LocalDiscoveryResult } | { id: number; ok: false; error: string };
export type DesktopFilesBridge = {
  chooseDirectory(): Promise<{ directory: string } | null>;
  browse(input: { query?: string; content?: boolean }): Promise<DirectoryBrowse>;
  cancelBrowse(): Promise<void>;
  revokeDirectory(): Promise<void>;
  read(path: string): Promise<string>;
  propose(input: { path: string; text: string }): Promise<FileProposal>;
  accept(id: string): Promise<FileProposal | null>;
  reject(id: string): Promise<FileProposal>;
  restore(id: string): Promise<FileProposal | null>;
  generate(input: { path: string; instruction: string }): Promise<FileProposal | null>;
  discover(input: { instruction: string; allowProposals?: boolean }): Promise<LocalDiscoveryResult | null>;
  cancelGeneration(): Promise<void>;
};
