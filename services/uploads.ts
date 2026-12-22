/**
 * Uploads that say how far they have got, can be cancelled, and give up when the line goes dead
 * (Firebase's own default is to keep trying silently for ten minutes).
 */
import { uploadBytesResumable, StorageReference, UploadMetadata } from 'firebase/storage';

/** No bytes accepted for this long means the connection has stalled. */
export const STALL_MS = 45_000;

export class UploadStopped extends Error {
  constructor(public reason: 'cancelled' | 'stalled') {
    super(reason === 'cancelled' ? 'Upload cancelled.' : 'The upload stalled.');
    this.name = 'UploadStopped';
  }
}

interface Batch { signal?: AbortSignal; onProgress?: (share: number) => void; sent: Map<object, number>; total: Map<object, number>; top: number }
let batch: Batch | null = null;

/** Runs `work`; every upload it starts reports to `onProgress` (0 to 1) and stops with `signal`. */
export async function withUploads<T>(opts: { signal?: AbortSignal; onProgress?: (share: number) => void }, work: () => Promise<T>): Promise<T> {
  const mine: Batch = { ...opts, sent: new Map(), total: new Map(), top: 0 };
  batch = mine;
  try { return await work(); } finally { if (batch === mine) batch = null; }
}

export const throwIfStopped = (signal?: AbortSignal) => { if (signal?.aborted) throw new UploadStopped('cancelled'); };

export function putFile(target: StorageReference, blob: Blob, metadata: UploadMetadata): Promise<void> {
  const b = batch;
  throwIfStopped(b?.signal);
  return new Promise<void>((resolve, reject) => {
    const task = uploadBytesResumable(target, blob, metadata);
    const key = {};
    let stopped: UploadStopped | null = null;
    let timer = 0;
    let last = -1;
    const stop = (reason: 'cancelled' | 'stalled') => { stopped = stopped || new UploadStopped(reason); task.cancel(); done(); reject(stopped); };
    const onAbort = () => stop('cancelled');
    const wait = () => { window.clearTimeout(timer); timer = window.setTimeout(() => stop('stalled'), STALL_MS); };
    const done = () => { window.clearTimeout(timer); b?.signal?.removeEventListener('abort', onAbort); };
    const report = (sent: number) => {
      if (!b) return;
      b.sent.set(key, sent); b.total.set(key, blob.size);
      const sum = (m: Map<object, number>) => [...m.values()].reduce((x, y) => x + y, 0);
      // Never runs backwards when another file joins
      b.top = Math.max(b.top, Math.min(1, sum(b.sent) / Math.max(1, sum(b.total))));
      b.onProgress?.(b.top);
    };
    b?.signal?.addEventListener('abort', onAbort);
    wait(); report(0);
    task.on('state_changed',
      (s) => { if (s.bytesTransferred !== last) { last = s.bytesTransferred; wait(); } report(s.bytesTransferred); },
      (e) => { done(); reject(stopped || e); },
      () => { done(); report(blob.size); resolve(); });
  });
}
