import React from 'react';
import { Check, FolderOpen, Plus, Sparkles, Square, Trash2 } from 'lucide-react';
import type { BatchState, QueueJob } from '../../shared/types';
import { formatBytesCompact, formatEta, isJobFinishedStatus } from '../utils/format';

interface FloatingToolbarProps {
  jobs: QueueJob[];
  batch: BatchState;
  onStartCompression: () => void;
  onCancelAll: () => void;
  onClearDone: () => void;
  onOpenOutputFolder: () => void;
  onBrowseFiles: () => void;
  canOpenOutputFolder: boolean;
}

export function FloatingToolbar({
  jobs,
  batch,
  onStartCompression,
  onCancelAll,
  onClearDone,
  onOpenOutputFolder,
  onBrowseFiles,
  canOpenOutputFolder,
}: FloatingToolbarProps): React.ReactElement | null {
  if (jobs.length === 0) return null;

  const runnableCount = jobs.filter(
    (j) => j.status === 'queued' || j.status === 'cancelled',
  ).length;
  const finishedCount = jobs.filter((j) => isJobFinishedStatus(j.status)).length;
  const allDone = !batch.running && runnableCount === 0 && finishedCount === jobs.length;
  const successCount = batch.completedJobs;

  const renderPrimaryStats = () => {
    if (batch.running) {
      const doneSoFar = batch.completedJobs + batch.warningJobs + batch.errorJobs;
      const eta = formatEta(batch.etaSec);
      return {
        primary: `${doneSoFar} of ${batch.totalJobs} done · ${batch.overallPercent}% overall`,
        secondary: [eta || 'Compressing batch…', `${formatBytesCompact(batch.totalInputBytes)} total`]
          .filter(Boolean)
          .join(' · '),
        highlightSuccess: false,
      };
    }

    if (allDone) {
      if (batch.totalSavedBytes > 0) {
        return {
          primary: `${successCount} compressed · Saved ${formatBytesCompact(batch.totalSavedBytes)} (-${batch.totalSavedPercent}%)`,
          secondary: [
            batch.warningJobs > 0 ? `${batch.warningJobs} warning` : '',
            batch.errorJobs > 0 ? `${batch.errorJobs} failed` : '',
            batch.warningJobs === 0 && batch.errorJobs === 0 ? 'All outputs verified under target' : '',
          ]
            .filter(Boolean)
            .join(' · '),
          highlightSuccess: batch.errorJobs === 0,
        };
      }
      return {
        primary: `${finishedCount} ${finishedCount === 1 ? 'file' : 'files'} processed`,
        secondary:
          batch.errorJobs > 0
            ? `${batch.errorJobs} failed · Retry or inspect log`
            : 'Ready to add more files',
        highlightSuccess: batch.errorJobs === 0 && batch.warningJobs === 0,
      };
    }

    return {
      primary: `${jobs.length} ${jobs.length === 1 ? 'file' : 'files'} · ${formatBytesCompact(batch.totalInputBytes)} total`,
      secondary:
        finishedCount > 0
          ? `${runnableCount} queued · ${finishedCount} finished`
          : 'Ready to compress · Press Ctrl+Enter',
      highlightSuccess: false,
    };
  };

  const stats = renderPrimaryStats();

  return (
    <div className="floating-toolbar-wrap">
      <div className="floating-toolbar" role="region" aria-label="Batch actions">
        <div className="toolbar-stats">
          <span className={`toolbar-stats-primary${stats.highlightSuccess ? ' is-success' : ''}`}>
            {stats.primary}
          </span>
          <span className="toolbar-stats-secondary">{stats.secondary}</span>
        </div>

        <div className="toolbar-actions">
          {finishedCount > 0 && !batch.running && (
            <button
              type="button"
              className="btn-tonal-pill m3-state"
              style={{ height: 40 }}
              onClick={onClearDone}
              title="Remove completed, warning, and failed items from the queue"
            >
              <Trash2 size={14} />
              Clear Done
            </button>
          )}

          {canOpenOutputFolder && (
            <button
              type="button"
              className="icon-btn is-tonal m3-state"
              style={{ width: 40, height: 40 }}
              onClick={onOpenOutputFolder}
              aria-label="Open output folder"
              title="Open Output Folder"
            >
              <FolderOpen size={17} />
            </button>
          )}

          {batch.running ? (
            <button
              type="button"
              className="toolbar-primary-cta is-cancel m3-state"
              onClick={onCancelAll}
            >
              <Square size={15} />
              Cancel
            </button>
          ) : allDone ? (
            <button
              type="button"
              className="toolbar-primary-cta is-done m3-state"
              onClick={onBrowseFiles}
              title="All files finished — click to add more files"
            >
              {batch.errorJobs === 0 ? <Check size={16} strokeWidth={2.75} /> : <Plus size={16} />}
              {batch.errorJobs === 0 ? 'All Done ✓' : 'Add More'}
            </button>
          ) : (
            <button
              type="button"
              className="toolbar-primary-cta m3-state focus-on-primary"
              onClick={onStartCompression}
              disabled={runnableCount === 0}
            >
              <Sparkles size={16} />
              {runnableCount === 1 ? 'Compress File' : 'Compress All'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
