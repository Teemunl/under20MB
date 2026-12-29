import React, { useEffect } from 'react';
import { Check, Cpu, RefreshCw, Sparkles, X, AlertTriangle } from 'lucide-react';
import type {
  AdvancedOptions,
  CompressionProfile,
  EncoderId,
  HardwareCapabilities,
  HwVendor,
} from '../../shared/types';
import {
  computeActiveEncoderPreview,
  formatRamGB,
  getCodecFamilyLabel,
  getEncoderDisplayName,
  getOsLabel,
  getVendorBadge,
  getVendorName,
} from '../utils/format';

interface HardwarePopoverProps {
  open: boolean;
  onClose: () => void;
  capabilities: HardwareCapabilities | null;
  detecting: boolean;
  onRedetect: () => void;
  profile: CompressionProfile;
  advancedOptions: AdvancedOptions;
}

const VENDOR_ENCODER_GROUPS: Array<{ vendor: HwVendor; encoders: EncoderId[] }> = [
  { vendor: 'nvidia', encoders: ['h264_nvenc', 'hevc_nvenc', 'av1_nvenc'] },
  { vendor: 'amd', encoders: ['h264_amf', 'hevc_amf', 'av1_amf'] },
  { vendor: 'intel', encoders: ['h264_qsv', 'hevc_qsv', 'av1_qsv'] },
  { vendor: 'apple', encoders: ['h264_videotoolbox', 'hevc_videotoolbox'] },
  { vendor: 'vaapi', encoders: ['h264_vaapi', 'hevc_vaapi', 'av1_vaapi'] },
  { vendor: 'cpu', encoders: ['libx264', 'libx265', 'libsvtav1', 'libvpx-vp9'] },
];

export function HardwarePopover({
  open,
  onClose,
  capabilities,
  detecting,
  onRedetect,
  profile,
  advancedOptions,
}: HardwarePopoverProps): React.ReactElement | null {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const preview = computeActiveEncoderPreview(capabilities, profile, advancedOptions);

  const visibleGroups = VENDOR_ENCODER_GROUPS.filter((group) => {
    if (group.vendor === 'cpu') return true;
    if (!capabilities) return group.vendor === 'nvidia' || group.vendor === 'amd' || group.vendor === 'intel';
    const anyAvailable = group.encoders.some((id) => capabilities.encoders[id]?.available);
    const anyListed = group.encoders.some((id) => capabilities.encoders[id]?.listed);
    const isPrimary = capabilities.primaryGpuVendor === group.vendor;
    const matchesPlatform =
      (capabilities.os === 'darwin' && group.vendor === 'apple') ||
      (capabilities.os === 'linux' && group.vendor === 'vaapi') ||
      (capabilities.os === 'win32' &&
        (group.vendor === 'nvidia' || group.vendor === 'amd' || group.vendor === 'intel'));
    return anyAvailable || isPrimary || (anyListed && matchesPlatform);
  });

  const ffmpegVersionShort = capabilities?.ffmpegVersion
    ? capabilities.ffmpegVersion.replace(/^ffmpeg\s+version\s+/i, '').split(/\s+/)[0]
    : 'Not detected';

  const detectedDateLabel =
    capabilities?.detectedAt && capabilities.detectedAt !== new Date(0).toISOString()
      ? new Date(capabilities.detectedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

  return (
    <>
      <div className="hw-popover-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        id="hardware-capabilities-dialog"
        role="dialog"
        aria-label="System hardware and encoder capabilities"
        className="hw-popover"
      >
        <div className="hw-popover-header">
          <div>
            <h2 className="hw-popover-title">Hardware &amp; Encoder Detector</h2>
            <p className="hw-popover-subtitle">
              Runtime-verified encoders probed with 1-frame null-muxer tests
            </p>
          </div>
          <button
            type="button"
            className="icon-btn m3-state"
            onClick={onClose}
            aria-label="Close hardware details"
          >
            <X size={18} />
          </button>
        </div>

        {capabilities && !capabilities.ffmpegAvailable && (
          <div className="queue-callout is-error">
            <div className="queue-callout-text">
              <AlertTriangle size={15} />
              <span>FFmpeg was not found on PATH. Install FFmpeg to compress media files.</span>
            </div>
          </div>
        )}

        <div className="hw-section">
          <div className="hw-section-label">System Environment</div>
          <div className="hw-kv-grid">
            <div className="hw-kv-card">
              <span className="hw-kv-key">Platform</span>
              <span className="hw-kv-val" title={capabilities ? `${capabilities.os} ${capabilities.osRelease}` : ''}>
                {capabilities ? getOsLabel(capabilities.os, capabilities.arch) : 'Detecting…'}
              </span>
            </div>
            <div className="hw-kv-card">
              <span className="hw-kv-key">Memory</span>
              <span className="hw-kv-val mono-metric">
                {capabilities ? formatRamGB(capabilities.totalMemBytes) : '—'}
              </span>
            </div>
            <div className="hw-kv-card">
              <span className="hw-kv-key">CPU</span>
              <span className="hw-kv-val" title={capabilities?.cpu.model ?? ''}>
                {capabilities ? `${capabilities.cpu.threads}T · ${capabilities.cpu.model}` : '—'}
              </span>
            </div>
            <div className="hw-kv-card">
              <span className="hw-kv-key">FFmpeg</span>
              <span className="hw-kv-val mono-metric" title={capabilities?.ffmpegVersion ?? ''}>
                {capabilities?.ffmpegAvailable ? ffmpegVersionShort : 'Missing'}
              </span>
            </div>
          </div>
        </div>

        {capabilities && capabilities.gpus.length > 0 && (
          <div className="hw-section">
            <div className="hw-section-label">Detected GPUs</div>
            <div className="hw-gpu-list">
              {capabilities.gpus.map((gpu, idx) => (
                <div key={`${gpu.name}-${idx}`} className="hw-gpu-row">
                  <span className="hw-gpu-name" title={gpu.name}>
                    {gpu.name}
                  </span>
                  <span className="hw-chip-row">
                    {gpu.vendor !== 'unknown' && (
                      <span className="meta-chip">{getVendorBadge(gpu.vendor)}</span>
                    )}
                    {gpu.driverVersion && (
                      <span className="meta-chip" title="GPU driver version">
                        {gpu.driverVersion}
                      </span>
                    )}
                    {gpu.renderNode && <span className="meta-chip">{gpu.renderNode}</span>}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="hw-section">
          <div className="hw-section-label">Verified Codecs</div>
          <div className="hw-codec-families">
            {visibleGroups.map((group) => (
              <div key={group.vendor} className="hw-family-row">
                <span className="hw-family-name">{getVendorName(group.vendor)}</span>
                <div className="hw-chip-row">
                  {group.encoders.map((encId) => {
                    const probe = capabilities?.encoders[encId];
                    const available = Boolean(probe?.available);
                    const familyLabel = probe ? getCodecFamilyLabel(probe.codecFamily) : encId;
                    const title = probe
                      ? `${encId} — ${available ? `Verified${probe.probeMs ? ` (${probe.probeMs} ms)` : ''}` : probe.error ?? (probe.listed ? 'Probe failed' : 'Not built into FFmpeg')}`
                      : encId;
                    return (
                      <span
                        key={encId}
                        className={`hw-codec-chip ${available ? 'is-available' : 'is-unavailable'}`}
                        title={title}
                      >
                        {available && <Check size={11} strokeWidth={3} />}
                        {familyLabel}
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="hw-rationale-card">
          <div className="hw-rationale-top">
            <span className="hw-rationale-title">
              <Sparkles size={14} />
              Why this encoder?
            </span>
            <span className="hw-rationale-encoder">{getEncoderDisplayName(preview.encoder)}</span>
          </div>
          <p className="hw-rationale-body">{preview.reason}</p>
          {preview.compatibilityNote && (
            <p className="hw-rationale-note">Note: {preview.compatibilityNote}</p>
          )}
        </div>

        <div className="hw-popover-footer">
          <span className="hw-cache-meta mono-micro">
            <Cpu size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            {capabilities?.cacheHit ? 'Cached probe' : 'Live probe'}
            {detectedDateLabel ? ` · ${detectedDateLabel}` : ''}
          </span>
          <button
            type="button"
            className="btn-tonal-pill m3-state"
            onClick={onRedetect}
            disabled={detecting}
          >
            <RefreshCw size={14} className={detecting ? 'spin' : ''} />
            {detecting ? 'Probing…' : 'Re-detect hardware'}
          </button>
        </div>
      </section>
    </>
  );
}
