import type { RunnableConfig } from '@langchain/core/runnables';
import { BaseCheckpointSaver, WRITES_IDX_MAP, compareWritesSortKeys, writesSortKey, type ChannelVersions, type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointTuple, type PendingWrite } from '@langchain/langgraph-checkpoint';
import type { Pool, PoolClient } from 'pg';
import { DomainError } from '../../../packages/core/src/index.ts';
import { transaction } from './store.ts';

export async function migrateAgentCheckpoints(pool: Pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS agent_graph_checkpoints (
    user_id text NOT NULL,thread_id text NOT NULL,namespace text NOT NULL,checkpoint_id text NOT NULL,parent_id text,
    type text NOT NULL,checkpoint bytea NOT NULL,metadata_type text NOT NULL,metadata bytea NOT NULL,
    PRIMARY KEY(user_id,thread_id,namespace,checkpoint_id));
    CREATE TABLE IF NOT EXISTS agent_graph_writes (
    user_id text NOT NULL,thread_id text NOT NULL,namespace text NOT NULL,checkpoint_id text NOT NULL,task_id text NOT NULL,
    idx integer NOT NULL,channel text NOT NULL,type text NOT NULL,value bytea NOT NULL,task_path text NOT NULL,
    PRIMARY KEY(user_id,thread_id,namespace,checkpoint_id,task_id,idx));`);
}
export class PostgresAgentCheckpointer extends BaseCheckpointSaver {
  constructor(readonly pool: Pool, readonly userId: string, readonly threadId: string, private readonly fence?: () => Promise<void>, private readonly binding?: {id:string;token:string}) { super(); }
  private async guard(client: PoolClient) {
    if (!this.binding) return;
    const live=await client.query("SELECT id FROM agent_runs WHERE id=$1 AND user_id=$2 AND owner_token=$3 AND status='running' AND lease_expires_at>clock_timestamp() FOR SHARE",[this.binding.id,this.userId,this.binding.token]);
    if (!live.rowCount) throw new DomainError('RUN_LEASE_LOST','执行已取消、已暂停或失去租约，不能写入检查点',409);
  }
  private namespace(config: RunnableConfig) {
    if (config.configurable?.thread_id !== this.threadId) throw new DomainError('THREAD_MISMATCH', 'Checkpoint thread mismatch', 403);
    const namespace = config.configurable.checkpoint_ns ?? '';
    if (typeof namespace !== 'string' || namespace.length > 2000) throw new DomainError('INVALID_CHECKPOINT', 'Invalid checkpoint namespace');
    return namespace;
  }
  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const namespace = this.namespace(config);
    const id = config.configurable?.checkpoint_id;
    const result = await this.pool.query(`SELECT * FROM agent_graph_checkpoints WHERE user_id=$1 AND thread_id=$2 AND namespace=$3 AND ($4::text IS NULL OR checkpoint_id=$4) ORDER BY checkpoint_id DESC LIMIT 1`, [this.userId, this.threadId, namespace, id ?? null]);
    if (!result.rowCount) return undefined;
    const row = result.rows[0];
    const writes = await this.pool.query('SELECT * FROM agent_graph_writes WHERE user_id=$1 AND thread_id=$2 AND namespace=$3 AND checkpoint_id=$4', [this.userId, this.threadId, namespace, row.checkpoint_id]);
    writes.rows.sort((a, b) => compareWritesSortKeys(writesSortKey(a.task_path, a.task_id, a.idx), writesSortKey(b.task_path, b.task_id, b.idx)));
    const tuple: CheckpointTuple = {
      config: { configurable: { thread_id: this.threadId, checkpoint_ns: namespace, checkpoint_id: row.checkpoint_id } },
      checkpoint: await this.serde.loadsTyped(row.type, row.checkpoint) as Checkpoint,
      metadata: await this.serde.loadsTyped(row.metadata_type, row.metadata) as CheckpointMetadata,
      pendingWrites: await Promise.all(writes.rows.map(async write => [write.task_id, write.channel, await this.serde.loadsTyped(write.type, write.value)] as [string, string, unknown])),
    };
    if (row.parent_id) tuple.parentConfig = { configurable: { thread_id: this.threadId, checkpoint_ns: namespace, checkpoint_id: row.parent_id } };
    return tuple;
  }
  async *list(config: RunnableConfig, options: CheckpointListOptions = {}): AsyncGenerator<CheckpointTuple> {
    const namespace = this.namespace(config);
    const limit = Math.min(Math.max(options.limit ?? 100, 0), 100);
    const rows = await this.pool.query('SELECT checkpoint_id FROM agent_graph_checkpoints WHERE user_id=$1 AND thread_id=$2 AND namespace=$3 AND ($4::text IS NULL OR checkpoint_id<$4) ORDER BY checkpoint_id DESC LIMIT $5', [this.userId, this.threadId, namespace, options.before?.configurable?.checkpoint_id ?? null, limit]);
    for (const row of rows.rows) {
      const tuple = await this.getTuple({ configurable: { thread_id: this.threadId, checkpoint_ns: namespace, checkpoint_id: row.checkpoint_id } });
      if (tuple && (!options.filter || Object.entries(options.filter).every(([key, value]) => tuple.metadata?.[key as keyof CheckpointMetadata] === value))) yield tuple;
    }
  }
  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, _newVersions?: ChannelVersions): Promise<RunnableConfig> {
    const namespace = this.namespace(config);
    await this.fence?.();
    const [[type, bytes], [metadataType, metadataBytes]] = await Promise.all([this.serde.dumpsTyped(checkpoint), this.serde.dumpsTyped(metadata)]);
    if (bytes.byteLength + metadataBytes.byteLength > 8 * 1024 * 1024) throw new DomainError('CHECKPOINT_LIMIT', '任务执行状态超过保存上限');
    await transaction(this.pool,async client=>{
      await this.guard(client);
      await client.query('INSERT INTO agent_graph_checkpoints(user_id,thread_id,namespace,checkpoint_id,parent_id,type,checkpoint,metadata_type,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(user_id,thread_id,namespace,checkpoint_id) DO UPDATE SET type=excluded.type,checkpoint=excluded.checkpoint,metadata_type=excluded.metadata_type,metadata=excluded.metadata', [this.userId, this.threadId, namespace, checkpoint.id, config.configurable?.checkpoint_id ?? null, type, Buffer.from(bytes), metadataType, Buffer.from(metadataBytes)]);
    });
    return { configurable: { thread_id: this.threadId, checkpoint_ns: namespace, checkpoint_id: checkpoint.id } };
  }
  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath = ''): Promise<void> {
    const namespace = this.namespace(config);
    const checkpointId = config.configurable?.checkpoint_id;
    if (!checkpointId) throw new DomainError('INVALID_CHECKPOINT', 'Missing checkpoint ID');
    await this.fence?.();
    const serialized: {channel:string;idx:number;type:string;bytes:Uint8Array}[]=[];
    for (let index = 0; index < writes.length; index++) {
      const [channel, value] = writes[index];
      const idx = WRITES_IDX_MAP[channel] ?? index;
      const [type, bytes] = await this.serde.dumpsTyped(value);
      if (bytes.byteLength > 8 * 1024 * 1024) throw new DomainError('CHECKPOINT_LIMIT', '任务执行状态超过保存上限');
      serialized.push({channel,idx,type,bytes});
    }
    await transaction(this.pool,async client=>{
      await this.guard(client);
      for(const {channel,idx,type,bytes} of serialized) {
        await client.query(`INSERT INTO agent_graph_writes(user_id,thread_id,namespace,checkpoint_id,task_id,idx,channel,type,value,task_path) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(user_id,thread_id,namespace,checkpoint_id,task_id,idx) ${idx < 0 ? 'DO UPDATE SET channel=excluded.channel,type=excluded.type,value=excluded.value,task_path=excluded.task_path' : 'DO NOTHING'}`, [this.userId, this.threadId, namespace, checkpointId, taskId, idx, channel, type, Buffer.from(bytes), taskPath]);
      }
    });
  }
  async deleteThread(threadId: string) {
    if (threadId !== this.threadId) throw new DomainError('THREAD_MISMATCH', 'Checkpoint thread mismatch', 403);
    if (this.binding) await this.fence?.();
    await transaction(this.pool, async client => {
      await this.guard(client);
      await client.query('DELETE FROM agent_graph_writes WHERE user_id=$1 AND thread_id=$2', [this.userId, this.threadId]);
      await client.query('DELETE FROM agent_graph_checkpoints WHERE user_id=$1 AND thread_id=$2', [this.userId, this.threadId]);
    });
  }
}
