import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Cpu,
  FolderOpen,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import {
  ALL_ENCODER_IDS,
  DEFAULT_ADVANCED_OPTIONS,
  TARGET_PRESETS_MB,
  type AdvancedOptions,
  type ArchiveFormat,
  type CompressionProfile,
  type EncoderId,
  type HardwareCapabilities,
  type ImageOutputFormat,
} from '../../shared/types';
import {
  countCustomAdvancedOverrides,
  getEncoderDisplayName,
  getVendorBadge,
} from '../utils/format';
import { isElectronRuntime } from '../api';

interface ControlStripProps {
  targetMB: number;
  profile: CompressionProfile;
  advancedOptions: AdvancedOptions;
  capabilities: HardwareCapabilities | null;
  locked: boolean;
  detectingHardware: boolean;
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  onChangeTargetMB: (mb: number) => void;
  onChangeProfile: (profile: CompressionProfile) => void;
  onChangeAdvanced: (patch: Partial<AdvancedOptions>) => void;
  onResetAdvanced: () => void;
  onPickOutputDir: () => void;
  onRedetectHardware: () => void;
}

const PRESET_META: Record<number, string | undefined> = {
  10: 'Discord Free',
  20: 'Default',
};

const PROFILE_ORDER: CompressionProfile[] = ['discord', 'quality', 'gpu'];
const ARCHIVE_FORMATS: ArchiveFormat[] = ['zip', '7z', 'gzip'];

export function ControlStrip({
  targetMB,
  profile,
  advancedOptions,
  capabilities,
  locked,
  detectingHardware,
  advancedOpen,
  onToggleAdvanced,
  onChangeTargetMB,
  onChangeProfile,
  onChangeAdvanced,
  onResetAdvanced,
  onPickOutputDir,
  onRedetectHardware,
}: ControlStripProps): React.ReactElement {
  const isPreset = (TARGET_PRESETS_MB as readonly number[]).includes(targetMB);
  const [editingCustom, setEditingCustom] = useState(!isPreset);
  const [customDraft, setCustomDraft] = useState(String(targetMB));
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const sizeButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const profileRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setCustomDraft(String(targetMB));
    if ((TARGET_PRESETS_MB as readonly number[]).includes(targetMB)) {
      setEditingCustom(false);
    }
  }, [targetMB]);

  const commitCustomMB = (raw: string) => {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 500) {
      const rounded = Math.round(parsed * 10) / 10;
      onChangeTargetMB(rounded);
      setCustomDraft(String(rounded));
    } else {
      setCustomDraft(String(targetMB));
      if (isPreset) setEditingCustom(false);
    }
  };

  const activateCustom = () => {
    if (locked) return;
    setEditingCustom(true);
    setCustomDraft(String(targetMB));
    requestAnimationFrame(() => {
      customInputRef.current?.focus();
      customInputRef.current?.select();
    });
  };

  const handleSizeGroupKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (locked) return;
    if (document.activeElement === customInputRef.current) return;
    const total = TARGET_PRESETS_MB.length + 1;
    const currentIdx = editingCustom
      ? TARGET_PRESETS_MB.length
      : Math.max(0, (TARGET_PRESETS_MB as readonly number[]).indexOf(targetMB));

    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (currentIdx + 1) % total;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (currentIdx - 1 + total) % total;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = total - 1;
    }

    if (nextIdx === null) return;
    e.preventDefault();
    if (nextIdx < TARGET_PRESETS_MB.length) {
      setEditingCustom(false);
      onChangeTargetMB(TARGET_PRESETS_MB[nextIdx]);
      sizeButtonRefs.current[nextIdx]?.focus();
    } else {
      activateCustom();
    }
  };

  const handleProfileKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (locked) return;
    const currentIdx = PROFILE_ORDER.indexOf(profile);
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (currentIdx + 1) % PROFILE_ORDER.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (currentIdx - 1 + PROFILE_ORDER.length) % PROFILE_ORDER.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = PROFILE_ORDER.length - 1;
    }
    if (nextIdx === null) return;
    e.preventDefault();
    onChangeProfile(PROFILE_ORDER[nextIdx]);
    profileRefs.current[nextIdx]?.focus();
  };

  const customOverrideCount = countCustomAdvancedOverrides(advancedOptions);
  const hasHwGpu = Boolean(capabilities?.hasHardwareEncoding);
  const gpuVendorBadge = hasHwGpu && capabilities
    ? getVendorBadge(capabilities.primaryGpuVendor)
    : 'CPU Fallback';

  const hwEncoders: EncoderId[] = ALL_ENCODER_IDS.filter(
    (id) => capabilities?.encoders[id]?.vendor !== 'cpu' && !id.startsWith('lib'),
  );
  const cpuEncoders: EncoderId[] = ALL_ENCODER_IDS.filter((id) => id.startsWith('lib'));
  const verifiedHwEncoders = hwEncoders.filter((id) => capabilities?.encoders[id]?.available);

  const lockTitle = locked ? 'Cancel current batch to change target settings' : undefined;
  const safetyNote =
    profile === 'gpu'
      ? 'Leaves ~6% safety margin for hardware VBR rate control'
      : 'Leaves ~3.5% safety margin for Discord upload limit';

  return (
    <section
      className={`control-strip${locked ? ' is-locked' : ''}`}
      aria-label="Compression target and profile settings"
    >
      {/* A. Target Size Connected Button Group */}
      <div className="control-lockable" title={lockTitle}>
        <div className="control-header-row" style={{ marginBottom: 8 }}>
          <span className="control-section-title" id="target-size-label">
            Target Size
          </span>
          <span className="control-helper-note">
            {locked ? 'Locked while batch is running' : safetyNote}
          </span>
        </div>

        <div
          className="connected-group"
          role="radiogroup"
          aria-labelledby="target-size-label"
          onKeyDown={handleSizeGroupKeyDown}
        >
          {TARGET_PRESETS_MB.map((mb, idx) => {
            const selected = !editingCustom && targetMB === mb;
            const subtag = PRESET_META[mb];
            return (
              <button
                key={mb}
                ref={(el) => {
                  sizeButtonRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                disabled={locked}
                className="cbg-item m3-state"
                onClick={() => {
                  setEditingCustom(false);
                  onChangeTargetMB(mb);
                }}
              >
                {selected && <Check size={15} strokeWidth={2.75} aria-hidden="true" />}
                <span className="mono-metric-strong">{mb} MB</span>
                {subtag && <span className="cbg-subtag">{subtag}</span>}
              </button>
            );
          })}

          {editingCustom ? (
            <div className="cbg-custom-pill" role="radio" aria-checked="true" aria-label="Custom target size in megabytes">
              <input
                ref={customInputRef}
                type="number"
                min={1}
                max={500}
                step={1}
                disabled={locked}
                className="cbg-custom-input"
                aria-label="Custom target size in MB (1 to 500)"
                value={customDraft}
                onChange={(e) => setCustomDraft(e.target.value)}
                onBlur={() => commitCustomMB(customDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCustomMB(customDraft);
                    customInputRef.current?.blur();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setCustomDraft(String(targetMB));
                    if (isPreset) setEditingCustom(false);
                  }
                }}
              />
              <span className="cbg-custom-suffix">MB</span>
            </div>
          ) : (
            <button
              ref={(el) => {
                sizeButtonRefs.current[TARGET_PRESETS_MB.length] = el;
              }}
              type="button"
              role="radio"
              aria-checked={!isPreset}
              tabIndex={!isPreset ? 0 : -1}
              disabled={locked}
              className="cbg-item m3-state"
              onClick={activateCustom}
            >
              <span>Custom</span>
            </button>
          )}
        </div>
      </div>

      {/* B. Compression Profile Selector */}
      <div className="control-lockable" title={lockTitle}>
        <div className="control-header-row" style={{ marginBottom: 8 }}>
          <span className="control-section-title" id="profile-label">
            Compression Profile
          </span>
          <span className="control-helper-note">
            Auto-selects the best verified encoder &amp; resolution ladder
          </span>
        </div>

        <div
          className="profile-grid"
          role="radiogroup"
          aria-labelledby="profile-label"
          onKeyDown={handleProfileKeyDown}
        >
          <button
            ref={(el) => {
              profileRefs.current[0] = el;
            }}
            type="button"
            role="radio"
            aria-checked={profile === 'discord'}
            tabIndex={profile === 'discord' ? 0 : -1}
            disabled={locked}
            className="profile-card m3-state"
            onClick={() => onChangeProfile('discord')}
          >
            <div className="profile-card-top">
              <span className="profile-card-title">
                <MessageSquare size={15} />
                Discord Embed
              </span>
              <span className="profile-badge">MP4 · H.264</span>
            </div>
            <span className="profile-card-desc">
              Universal inline playback on iOS, Android, Web &amp; Desktop
            </span>
          </button>

          <button
            ref={(el) => {
              profileRefs.current[1] = el;
            }}
            type="button"
            role="radio"
            aria-checked={profile === 'quality'}
            tabIndex={profile === 'quality' ? 0 : -1}
            disabled={locked}
            className="profile-card m3-state"
            onClick={() => onChangeProfile('quality')}
          >
            <div className="profile-card-top">
              <span className="profile-card-title">
                <Sparkles size={15} />
                Max Quality
              </span>
              <span className="profile-badge">AV1 / HEVC</span>
            </div>
            <span className="profile-card-desc">
              2-pass 10-bit AV1/HEVC + Opus for maximum detail per MB
            </span>
            <span className="profile-compat-hint">
              Older mobile clients may prompt download
            </span>
          </button>

          <button
            ref={(el) => {
              profileRefs.current[2] = el;
            }}
            type="button"
            role="radio"
            aria-checked={profile === 'gpu'}
            tabIndex={profile === 'gpu' ? 0 : -1}
            disabled={locked}
            className="profile-card m3-state"
            onClick={() => onChangeProfile('gpu')}
            title={
              hasHwGpu
                ? `Hardware accelerated via ${capabilities?.primaryGpuName ?? gpuVendorBadge}`
                : 'No working GPU encoder verified — uses fast libx264 2-pass CPU fallback'
            }
          >
            <div className="profile-card-top">
              <span className="profile-card-title">
                <Zap size={15} />
                Fast GPU
              </span>
              <span className={`profile-badge${hasHwGpu ? ' is-gpu-active' : ''}`}>
                {gpuVendorBadge}
              </span>
            </div>
            <span className="profile-card-desc">
              {hasHwGpu
                ? `Hardware accelerated on ${capabilities?.primaryGpuName ?? gpuVendorBadge}`
                : 'No GPU encoder detected — falls back to fast CPU x264'}
            </span>
          </button>
        </div>
      </div>

      {/* C. Collapsible Advanced Settings Drawer */}
      <div className="advanced-drawer-wrap">
        <button
          type="button"
          className="advanced-trigger m3-state"
          onClick={onToggleAdvanced}
          aria-expanded={advancedOpen}
          aria-controls="advanced-settings-panel"
        >
          <span className="advanced-trigger-left">
            <SlidersHorizontal size={15} />
            <span>Advanced settings</span>
            {customOverrideCount > 0 && (
              <span className="custom-count-pill">{customOverrideCount} custom</span>
            )}
          </span>
          <ChevronDown
            size={16}
            className={`advanced-chevron${advancedOpen ? ' is-open' : ''}`}
          />
        </button>

        <div
          id="advanced-settings-panel"
          className={`advanced-collapse${advancedOpen ? ' is-open' : ''}`}
          aria-hidden={!advancedOpen}
        >
          <div className="advanced-collapse-inner">
            <div className="advanced-grid">
              {/* Manual Encoder Override */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-encoder">
                  Video Encoder Override
                </label>
                <select
                  id="adv-encoder"
                  className="m3-select"
                  disabled={locked || !advancedOpen}
                  value={advancedOptions.codecOverride}
                  onChange={(e) =>
                    onChangeAdvanced({
                      codecOverride: e.target.value as AdvancedOptions['codecOverride'],
                    })
                  }
                >
                  <option value="auto">Auto (recommended for profile)</option>
                  <optgroup label="Codec Family">
                    <option value="h264">Auto H.264</option>
                    <option value="hevc">Auto HEVC / H.265</option>
                    <option value="av1">Auto AV1</option>
                    <option value="vp9">Auto VP9 (WebM)</option>
                  </optgroup>
                  {verifiedHwEncoders.length > 0 && (
                    <optgroup label="Verified GPU Encoders">
                      {verifiedHwEncoders.map((id) => (
                        <option key={id} value={id}>
                          {getEncoderDisplayName(id)} ({id})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Software CPU Encoders">
                    {cpuEncoders.map((id) => {
                      const available = capabilities ? capabilities.encoders[id]?.available : true;
                      return (
                        <option key={id} value={id} disabled={capabilities !== null && !available}>
                          {getEncoderDisplayName(id)} ({id}){capabilities !== null && !available ? ' — unavailable' : ''}
                        </option>
                      );
                    })}
                  </optgroup>
                </select>
              </div>

              {/* Max Resolution Cap */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-max-height">
                  Max Resolution Cap
                </label>
                <select
                  id="adv-max-height"
                  className="m3-select"
                  disabled={locked || !advancedOpen}
                  value={advancedOptions.maxHeight === null ? 'auto' : String(advancedOptions.maxHeight)}
                  onChange={(e) =>
                    onChangeAdvanced({
                      maxHeight: e.target.value === 'auto' ? null : Number(e.target.value),
                    })
                  }
                >
                  <option value="auto">Auto (smart BPPF ladder)</option>
                  <option value="2160">2160p (4K cap)</option>
                  <option value="1080">1080p (Full HD)</option>
                  <option value="720">720p (HD)</option>
                  <option value="540">540p</option>
                  <option value="480">480p (SD)</option>
                  <option value="360">360p (Compact)</option>
                </select>
              </div>

              {/* FPS Cap */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-max-fps">
                  Frame Rate Cap
                </label>
                <select
                  id="adv-max-fps"
                  className="m3-select"
                  disabled={locked || !advancedOpen}
                  value={advancedOptions.maxFps === null ? 'auto' : String(advancedOptions.maxFps)}
                  onChange={(e) =>
                    onChangeAdvanced({
                      maxFps: e.target.value === 'auto' ? null : Number(e.target.value),
                    })
                  }
                >
                  <option value="auto">Auto (smart FPS ladder)</option>
                  <option value="60">60 fps</option>
                  <option value="30">30 fps</option>
                  <option value="24">24 fps</option>
                </select>
              </div>

              {/* Audio Bitrate Cap */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-audio-kbps">
                  Audio Bitrate Cap
                </label>
                <select
                  id="adv-audio-kbps"
                  className="m3-select"
                  disabled={locked || !advancedOpen}
                  value={advancedOptions.maxAudioKbps === null ? 'auto' : String(advancedOptions.maxAudioKbps)}
                  onChange={(e) =>
                    onChangeAdvanced({
                      maxAudioKbps: e.target.value === 'auto' ? null : Number(e.target.value),
                    })
                  }
                >
                  <option value="auto">Auto (adaptive tier)</option>
                  <option value="128">128 kbps</option>
                  <option value="96">96 kbps</option>
                  <option value="64">64 kbps</option>
                  <option value="48">48 kbps</option>
                  <option value="0">Mute / Strip Audio</option>
                </select>
              </div>

              {/* Image Output Format */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-img-fmt">
                  Image Output Format
                </label>
                <select
                  id="adv-img-fmt"
                  className="m3-select"
                  disabled={locked || !advancedOpen}
                  value={advancedOptions.imageFormat}
                  onChange={(e) =>
                    onChangeAdvanced({ imageFormat: e.target.value as ImageOutputFormat })
                  }
                >
                  <option value="auto">Auto (WebP with alpha)</option>
                  <option value="webp">WebP (.webp)</option>
                  <option value="jpeg">JPEG (.jpg)</option>
                  <option value="png">PNG (.png)</option>
                  <option value="jxl">JPEG XL (.jxl)</option>
                </select>
              </div>

              {/* Archive Format */}
              <div className="field-group">
                <span className="field-label" id="adv-archive-label">
                  Archive Format (non-media)
                </span>
                <div
                  className="mini-connected-group"
                  role="radiogroup"
                  aria-labelledby="adv-archive-label"
                >
                  {ARCHIVE_FORMATS.map((fmt) => {
                    const selected = advancedOptions.archiveFormat === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={locked || !advancedOpen}
                        className="mini-cbg-btn m3-state"
                        onClick={() => onChangeAdvanced({ archiveFormat: fmt })}
                      >
                        {fmt.toUpperCase()}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Output Suffix */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-suffix">
                  Output Filename Suffix
                </label>
                <input
                  id="adv-suffix"
                  type="text"
                  className="m3-input mono-metric"
                  disabled={locked || !advancedOpen}
                  placeholder={`_under${targetMB}mb`}
                  value={advancedOptions.outputSuffix}
                  onChange={(e) => onChangeAdvanced({ outputSuffix: e.target.value })}
                />
              </div>

              {/* Output Folder */}
              <div className="field-group">
                <label className="field-label" htmlFor="adv-outdir">
                  Output Folder
                </label>
                <div className="output-dir-row">
                  {isElectronRuntime() ? (
                    <>
                      <div
                        className="output-dir-pill"
                        title={advancedOptions.outputDir ?? 'Same as source folder'}
                      >
                        <FolderOpen size={14} style={{ flexShrink: 0, opacity: 0.75 }} />
                        <span className="output-dir-path">
                          {advancedOptions.outputDir ?? 'Same as source folder'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn-tonal-pill m3-state"
                        disabled={locked || !advancedOpen}
                        onClick={onPickOutputDir}
                      >
                        Browse
                      </button>
                      {advancedOptions.outputDir && (
                        <button
                          type="button"
                          className="icon-btn m3-state"
                          disabled={locked || !advancedOpen}
                          onClick={() => onChangeAdvanced({ outputDir: null })}
                          aria-label="Reset to same as source folder"
                          title="Reset to same as source folder"
                        >
                          <X size={16} />
                        </button>
                      )}
                    </>
                  ) : (
                    <input
                      id="adv-outdir"
                      type="text"
                      className="m3-input"
                      style={{ flex: 1 }}
                      disabled={locked || !advancedOpen}
                      placeholder="Same as source folder"
                      value={advancedOptions.outputDir ?? ''}
                      onChange={(e) =>
                        onChangeAdvanced({
                          outputDir: e.target.value.trim() ? e.target.value : null,
                        })
                      }
                    />
                  )}
                </div>
              </div>

              {/* Expressive Switches */}
              <div className="switch-grid">
                <div className="switch-card">
                  <div className="switch-copy">
                    <span className="switch-title" id="sw-meta-label">
                      Strip Metadata
                    </span>
                    <span className="switch-desc">Saves bytes &amp; privacy</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={advancedOptions.stripMetadata}
                    aria-labelledby="sw-meta-label"
                    disabled={locked || !advancedOpen}
                    className="m3-switch"
                    onClick={() =>
                      onChangeAdvanced({ stripMetadata: !advancedOptions.stripMetadata })
                    }
                  >
                    <span className="m3-switch-thumb" aria-hidden="true">
                      {advancedOptions.stripMetadata && <Check size={14} strokeWidth={3} />}
                    </span>
                  </button>
                </div>

                <div className="switch-card">
                  <div className="switch-copy">
                    <span className="switch-title" id="sw-apple-label">
                      Strict Apple / iOS
                    </span>
                    <span className="switch-desc">Force H.264 + AAC MP4</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={advancedOptions.strictAppleCompat}
                    aria-labelledby="sw-apple-label"
                    disabled={locked || !advancedOpen}
                    className="m3-switch"
                    onClick={() =>
                      onChangeAdvanced({
                        strictAppleCompat: !advancedOptions.strictAppleCompat,
                      })
                    }
                  >
                    <span className="m3-switch-thumb" aria-hidden="true">
                      {advancedOptions.strictAppleCompat && <Check size={14} strokeWidth={3} />}
                    </span>
                  </button>
                </div>

                <div className="switch-card">
                  <div className="switch-copy">
                    <span className="switch-title" id="sw-skip-label">
                      Skip If Under Limit
                    </span>
                    <span className="switch-desc">Keep already-small files</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={advancedOptions.allowSkipIfUnderLimit}
                    aria-labelledby="sw-skip-label"
                    disabled={locked || !advancedOpen}
                    className="m3-switch"
                    onClick={() =>
                      onChangeAdvanced({
                        allowSkipIfUnderLimit: !advancedOptions.allowSkipIfUnderLimit,
                      })
                    }
                  >
                    <span className="m3-switch-thumb" aria-hidden="true">
                      {advancedOptions.allowSkipIfUnderLimit && <Check size={14} strokeWidth={3} />}
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div className="advanced-footer">
              <button
                type="button"
                className="btn-tonal-pill m3-state"
                disabled={detectingHardware || !advancedOpen}
                onClick={onRedetectHardware}
              >
                {detectingHardware ? (
                  <RefreshCw size={14} className="spin" />
                ) : (
                  <Cpu size={14} />
                )}
                {detectingHardware ? 'Probing hardware…' : 'Re-detect hardware'}
              </button>

              <button
                type="button"
                className="btn-text-pill m3-state"
                disabled={locked || customOverrideCount === 0 || !advancedOpen}
                onClick={onResetAdvanced}
                title={
                  customOverrideCount === 0
                    ? 'All advanced settings are at default values'
                    : `Reset ${customOverrideCount} customized setting(s) to defaults`
                }
              >
                <RotateCcw size={14} />
                Reset defaults
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export { DEFAULT_ADVANCED_OPTIONS };
