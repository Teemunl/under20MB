import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  File as FileIcon,
  FileAudio,
  Film,
  FolderOpen,
  HelpCircle,
  Image as ImageIcon,
  RotateCw,
  Square,
  X,
} from 'lucide-react';
import type { FileCategory, QueueJob } from '../../shared/types';
import {
  formatBitrate,
  formatBytes,
  formatEta,
  formatSpeed,
  getEncoderDisplayName,
  getFileExtension,
  isJobActiveStatus,
} from '../utils/format';
import { getJobDownloadUrl, isElectronRuntime } from '../api';
import { WavyProgressBar } from './WavyProgressBar';

interface QueueCardProps {
  job: QueueJob;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onRetryAt480p: (id: string) => void;
  onRemove: (id: string) => void;
  onOpenFile: (filePath: string) => void;
  onRevealInFolder: (filePath: string) => void;
}

function CategoryIcon({ category }: { category: FileCategory }): React.ReactElement {
  switch (category) {
    case 'video':
      return <Film size={22} />;
    case 'image':
      return <ImageIcon size={22} />;
    case 'audio':
      return <FileAudio size={22} />;
    case 'archive':
      return <Archive size={22} />;
    default:
      return <FileIcon size={22} />;
  }
}

export function QueueCard({
  job,
  onCancel,
  onRetry,
  onRetryAt480p,
  onRemove,
  onOpenFile,
  onRevealInFolder,
}: QueueCardProps): React.ReactElement {
  const [whyOpen, setWhyOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);

  const active = isJobActiveStatus(job.status);
  const ext = getFileExtension(job.fileName);
  const percent = Math.max(0, Math.min(100, Math.round(job.progress?.percent ?? 0)));

  const isVideo = job.category === 'video';
  const encoderId =
    job.encoderUsed ?? (isVideo ? job.plan?.encoderSelection.videoEncoder : undefined);
  const encoderReason =
    job.encoderReason ?? (isVideo ? job.plan?.encoderSelection.reason : undefined);
  const compatNote =
    job.compatibilityNote ?? (isVideo ? job.plan?.encoderSelection.compatibilityNote : undefined);

  const targetLabel = `${job.targetMB} MB`;
  const outputPath = job.outputPath;
  const electron = isElectronRuntime();

  // Resolution / FPS / bitrate meta chips
  const metaPills: string[] = [];
  if (job.media?.width && job.media?.height) {
    if (
      job.plan?.width &&
      job.plan?.height &&
      (job.plan.width !== job.media.width || job.plan.height !== job.media.height)
    ) {
      metaPills.push(`${job.media.width}×${job.media.height} → ${job.plan.width}×${job.plan.height}`);
    } else {
      metaPills.push(`${job.media.width}×${job.media.height}`);
    }
  }
  const fpsVal = job.plan?.fps ?? job.media?.fps;
  if (fpsVal && fpsVal > 0) {
    metaPills.push(`${Math.round(fpsVal)} fps`);
  }
  if (encoderId) {
    metaPills.push(getEncoderDisplayName(encoderId));
  }
  if (job.plan?.videoKbps && job.plan.videoKbps > 0) {
    metaPills.push(formatBitrate(job.plan.videoKbps));
  }
  if (job.plan?.audioKbps && job.plan.audioKbps > 0) {
    metaPills.push(`Audio ${Math.round(job.plan.audioKbps)}k`);
  }

  // Pass / Phase label
  const passLabel = (() => {
    if (job.progress?.phaseLabel) return job.progress.phaseLabel;
    if (job.status === 'probing') return 'Analyzing stream…';
    if (job.status === 'retrying') {
      return `Retry ${job.progress?.attempt ?? job.attempt}`;
    }
    if (job.progress?.pass && job.progress?.totalPasses && job.progress.totalPasses > 1) {
      return `Pass ${job.progress.pass}/${job.progress.totalPasses}`;
    }
    return 'Compressing';
  })();

  const speedText = formatSpeed(job.progress?.speed);
  const etaText = formatEta(job.progress?.etaSec);

  const renderStatusPill = () => {
    switch (job.status) {
      case 'queued':
        return <span className="status-pill is-queued">Queued</span>;
      case 'probing':
        return <span className="status-pill is-active">Analyzing…</span>;
      case 'compressing':
        return (
          <span className="status-pill is-active">
            {passLabel} · {percent}%
          </span>
        );
      case 'retrying':
        return (
          <span className="status-pill is-warning">
            {passLabel} · {percent}%
          </span>
        );
      case 'completed':
        return (
          <span className="status-pill is-success">
            <Check size={13} strokeWidth={3} />
            Under {targetLabel}
          </span>
        );
      case 'skipped':
        return (
          <span className="status-pill is-success">
            <Check size={13} strokeWidth={3} />
            Already &lt;{targetLabel}
          </span>
        );
      case 'warning':
        return (
          <span className="status-pill is-warning">
            <AlertTriangle size={13} />
            {job.outputSizeBytes ? `${formatBytes(job.outputSizeBytes)} · Over limit` : 'Warning'}
          </span>
        );
      case 'error':
        return (
          <span className="status-pill is-error">
            <AlertCircle size={13} />
            Failed
          </span>
        );
      case 'cancelled':
        return <span className="status-pill is-queued">Cancelled</span>;
    }
  };

  const cardStateClass = active
    ? ' is-active'
    : job.status === 'completed' || job.status === 'skipped'
      ? ' is-completed'
      : job.status === 'warning'
        ? ' is-warning'
        : job.status === 'error'
          ? ' is-error'
          : '';

  const savedPercent =
    job.savedPercent != null
      ? Math.round(job.savedPercent)
      : job.outputSizeBytes != null && job.originalSizeBytes > 0
        ? Math.round(((job.originalSizeBytes - job.outputSizeBytes) / job.originalSizeBytes) * 100)
        : null;

  return (
    <article className={`queue-card${cardStateClass}`} aria-label={`File ${job.fileName}`}>
      <div className="queue-card-main">
        {/* Left Media Slot */}
        <div className={`queue-media-slot cat-${job.category}`} aria-hidden="true">
          {job.thumbnailDataUrl ? (
            <img className="queue-thumb-img" src={job.thumbnailDataUrl} alt="" />
          ) : (
            <CategoryIcon category={job.category} />
          )}
          <span className="queue-ext-badge">{ext}</span>
        </div>

        {/* Center Info */}
        <div className="queue-card-body">
          <div className="queue-row-title">
            <span className="queue-filename" title={job.inputPath}>
              {job.fileName}
            </span>
            {renderStatusPill()}
          </div>

          <div className="queue-row-sizes mono-metric">
            <span>{formatBytes(job.originalSizeBytes)}</span>
            <span className="size-arrow" aria-hidden="true">
              →
            </span>
            {job.outputSizeBytes != null ? (
              <>
                <span
                  className={
                    job.status === 'warning'
                      ? 'mono-metric-strong size-out-warn'
                      : 'mono-metric-strong size-out-verified'
                  }
                >
                  {formatBytes(job.outputSizeBytes)}
                </span>
                {savedPercent != null && savedPercent > 0 && (
                  <span className="saved-pill">-{savedPercent}%</span>
                )}
              </>
            ) : active && job.progress?.currentOutBytes ? (
              <span>{formatBytes(job.progress.currentOutBytes)} so far</span>
            ) : (
              <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                Target &lt; {targetLabel}
              </span>
            )}
          </div>

          {(metaPills.length > 0 || encoderReason) && (
            <div className="queue-row-meta">
              {metaPills.map((pill, idx) => (
                <span key={`${pill}-${idx}`} className="meta-chip">
                  {pill}
                </span>
              ))}
              {encoderReason && (
                <button
                  type="button"
                  className="why-chip m3-state"
                  aria-expanded={whyOpen}
                  onClick={() => setWhyOpen((prev) => !prev)}
                  title={encoderReason}
                >
                  <HelpCircle size={12} />
                  Why?
                </button>
              )}
            </div>
          )}

          {whyOpen && encoderReason && (
            <div className="why-inline-box">
              <span>{encoderReason}</span>
              {compatNote && <span className="why-compat-note">Note: {compatNote}</span>}
            </div>
          )}
        </div>

        {/* Right Quick Actions */}
        <div className="queue-card-actions">
          {active ? (
            <button
              type="button"
              className="icon-btn is-tonal is-danger m3-state"
              onClick={() => onCancel(job.id)}
              aria-label={`Cancel ${job.fileName}`}
              title="Cancel compression"
            >
              <Square size={15} />
            </button>
          ) : (
            <>
              {(job.status === 'completed' || job.status === 'skipped' || job.status === 'warning') &&
                outputPath && (
                  <>
                    {electron ? (
                      <button
                        type="button"
                        className="icon-btn is-tonal m3-state"
                        onClick={() => onOpenFile(outputPath)}
                        aria-label={`Open ${job.fileName}`}
                        title="Open compressed file"
                      >
                        <ExternalLink size={16} />
                      </button>
                    ) : (
                      <a
                        className="icon-btn is-tonal m3-state"
                        href={getJobDownloadUrl(job.id)}
                        download
                        aria-label={`Download ${job.fileName}`}
                        title="Download compressed file"
                      >
                        <Download size={16} />
                      </a>
                    )}
                    <button
                      type="button"
                      className="icon-btn m3-state"
                      onClick={() => onRevealInFolder(outputPath)}
                      aria-label={`Show ${job.fileName} in folder`}
                      title="Show in Folder"
                    >
                      <FolderOpen size={16} />
                    </button>
                  </>
                )}

              {(job.status === 'error' || job.status === 'warning' || job.status === 'cancelled') && (
                <button
                  type="button"
                  className="icon-btn is-tonal m3-state"
                  onClick={() => onRetry(job.id)}
                  aria-label={`Retry ${job.fileName}`}
                  title="Retry compression"
                >
                  <RotateCw size={15} />
                </button>
              )}

              <button
                type="button"
                className="icon-btn is-danger m3-state"
                onClick={() => onRemove(job.id)}
                aria-label={`Remove ${job.fileName} from queue`}
                title="Remove from queue"
              >
                <X size={16} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Warning Callout */}
      {job.status === 'warning' && job.warningMessage && (
        <div className="queue-callout is-warning">
          <div className="queue-callout-row">
            <span className="queue-callout-text">
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>{job.warningMessage}</span>
            </span>
            {job.category === 'video' && (
              <button
                type="button"
                className="queue-callout-btn m3-state"
                onClick={() => onRetryAt480p(job.id)}
              >
                <RotateCw size={12} />
                Retry at 480p
              </button>
            )}
          </div>
        </div>
      )}

      {/* Error Callout + Collapsible FFmpeg stderr */}
      {job.status === 'error' && (
        <div className="queue-callout is-error">
          <div className="queue-callout-row">
            <span className="queue-callout-text">
              <AlertCircle size={14} style={{ flexShrink: 0 }} />
              <span>{job.errorMessage ?? 'Compression failed due to an unexpected error.'}</span>
            </span>
            {job.ffmpegStderr && (
              <button
                type="button"
                className="queue-callout-btn m3-state"
                aria-expanded={logOpen}
                onClick={() => setLogOpen((prev) => !prev)}
              >
                <span>{logOpen ? 'Hide log' : 'View log'}</span>
                <ChevronDown
                  size={13}
                  style={{
                    transform: logOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                    transition: 'transform 180ms ease',
                  }}
                />
              </button>
            )}
          </div>
          {logOpen && job.ffmpegStderr && (
            <pre className="stderr-snippet">{job.ffmpegStderr}</pre>
          )}
        </div>
      )}

      {/* Active M3E Wavy Progress Footer */}
      {active && (
        <div className="progress-footer">
          <WavyProgressBar
            percent={percent}
            indeterminate={Boolean(job.progress?.indeterminate || job.status === 'probing')}
            warning={job.status === 'retrying'}
            label={`Compression progress for ${job.fileName}: ${passLabel}`}
          />
          <div className="progress-meta-row mono-micro">
            <span>
              {passLabel}
              {!job.progress?.indeterminate && job.status !== 'probing' ? ` · ${percent}%` : ''}
            </span>
            <span>
              {[speedText ? `${speedText} speed` : '', etaText].filter(Boolean).join(' · ') || 'Working…'}
            </span>
          </div>
        </div>
      )}
    </article>
  );
}
