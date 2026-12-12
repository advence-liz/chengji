export type SaveState = 'saved' | 'saving' | 'error';

export class SaveQueue<T, R extends { revision: number }> {
  private pending: T | undefined;
  private running: Promise<R> | undefined;
  private failure: unknown;
  private current: R;

  constructor(initial: R, private write: (draft: T, baseRevision: number) => Promise<R>, private onSaved?: (result: R) => void, private onState?: (state: SaveState, error?: unknown) => void) {
    this.current = initial;
  }

  get pendingDraft() { return this.pending; }
  get latest() { return this.current; }
  get busy() { return this.running !== undefined || this.pending !== undefined; }

  push(draft: T) {
    this.pending = draft;
    if (this.failure) this.onState?.('error', this.failure);
    else this.start();
  }

  async flush(): Promise<R> {
    while (this.running || this.pending !== undefined) {
      if (this.failure) throw this.failure;
      this.start();
      await this.running;
    }
    if (this.failure) throw this.failure;
    return this.current;
  }

  retry() {
    this.failure = undefined;
    return this.flush();
  }

  private start() {
    if (this.running || this.failure || this.pending === undefined) return;
    const running = this.pump();
    this.running = running;
    const settle = () => {
      if (this.running === running) this.running = undefined;
      if (this.pending !== undefined && !this.failure) this.start();
    };
    void running.then(settle, settle);
  }

  private async pump(): Promise<R> {
    this.onState?.('saving');
    while (this.pending !== undefined) {
      const draft = this.pending;
      this.pending = undefined;
      try {
        this.current = await this.write(draft, this.current.revision);
        this.onSaved?.(this.current);
      } catch (error) {
        if (this.pending === undefined) this.pending = draft;
        this.failure = error;
        this.onState?.('error', error);
        throw error;
      }
    }
    this.onState?.('saved');
    return this.current;
  }
}

export function safeAssetUrl(value: unknown): value is string {
  return typeof value === 'string' && /^\/api\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function mediaMimeKind(mime: string): 'image' | 'audio' | null {
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) return 'image';
  if (['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/flac'].includes(mime.split(';')[0] ?? '')) return 'audio';
  return null;
}
