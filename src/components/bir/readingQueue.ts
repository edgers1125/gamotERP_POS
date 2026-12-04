// Wording for the BIR reading op queue (POST /pos/readings — X / Z / reprints; docs/claude/bir-readings.md), shared by
// the BIR readings screen and the Check-in screen. Pure: takes `SyncStatus.readings`.
import type { SyncStatus } from '../../contracts';
import type { LocalReadingRow } from '../../contracts';
import type { BadgeTone } from '../sale/ui';
import { formatTime } from '../shell/format';

export type ReadingQueue = SyncStatus['readings'];

/** One line, e.g. "2 waiting to send (waiting for the server to accept readings — next try 14:05)". */
export function readingQueueSummary(r: ReadingQueue): string {
  if (r.pending === 0) return r.rejected > 0 ? `All sent · ${r.rejected} rejected` : 'All sent';
  const parts = [`${r.pending} waiting to send`];
  if (r.serverNotReady) {
    parts.push(`waiting for the server to accept readings${r.nextTryAt ? ` — next try ${formatTime(r.nextTryAt)}` : ''}`);
  } else if (r.waiting > 0) {
    parts.push(`${r.waiting} after earlier sales are checked in`);
  }
  const head = parts.length > 1 ? `${parts[0]} (${parts.slice(1).join('; ')})` : parts[0]!;
  return r.rejected > 0 ? `${head} · ${r.rejected} rejected` : head;
}

/** The badge for one reading / reprint row. */
export function readingRowBadge(row: Pick<LocalReadingRow, 'status' | 'result'>, serverNotReady: boolean): { label: string; tone: BadgeTone } {
  if (row.status === 'REJECTED') return { label: 'Rejected — see Check-in', tone: 'danger' };
  if (row.status === 'DONE') return (row.result?.exceptions.length ?? 0) > 0 ? { label: 'Sent · flagged', tone: 'warning' } : { label: 'Sent', tone: 'success' };
  return serverNotReady ? { label: 'Unsent — server not ready yet', tone: 'neutral' } : { label: 'Unsent', tone: 'warning' };
}
