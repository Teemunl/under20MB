import React from 'react';
import { ChevronDown, Monitor, Moon, Sun } from 'lucide-react';
import type { ColorPalette, HardwareCapabilities, ThemeMode } from '../../shared/types';
import { getShortGpuLabel } from '../utils/format';

interface TopAppBarProps {
  scrolled: boolean;
  capabilities: HardwareCapabilities | null;
  detectingHardware: boolean;
  hwPopoverOpen: boolean;
  onToggleHwPopover: () => void;
  palette: ColorPalette;
  onSelectPalette: (palette: ColorPalette) => void;
  themeMode: ThemeMode;
  resolvedTheme: 'light' | 'dark';
  onCycleTheme: () => void;
}

const PALETTE_OPTIONS: Array<{ id: ColorPalette; label: string; color: string }> = [
  { id: 'blurple', label: 'Blurple Indigo', color: 'var(--swatch-blurple)' },
  { id: 'teal', label: 'Ocean Teal', color: 'var(--swatch-teal)' },
  { id: 'terracotta', label: 'Terracotta Coral', color: 'var(--swatch-terracotta)' },
  { id: 'sage', label: 'Sage Emerald', color: 'var(--swatch-sage)' },
];

export function TopAppBar({
  scrolled,
  capabilities,
  detectingHardware,
  hwPopoverOpen,
  onToggleHwPopover,
  palette,
  onSelectPalette,
  themeMode,
  resolvedTheme,
  onCycleTheme,
}: TopAppBarProps): React.ReactElement {
  const isError = capabilities !== null && !capabilities.ffmpegAvailable;
  const isHwReady = Boolean(capabilities?.ffmpegAvailable && capabilities?.hasHardwareEncoding);
  const pillLabel = detectingHardware ? 'Detecting GPU…' : getShortGpuLabel(capabilities);

  const handlePaletteKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = PALETTE_OPTIONS.findIndex((p) => p.id === palette);
    if (idx < 0) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      const next = PALETTE_OPTIONS[(idx + 1) % PALETTE_OPTIONS.length];
      onSelectPalette(next.id);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = PALETTE_OPTIONS[(idx - 1 + PALETTE_OPTIONS.length) % PALETTE_OPTIONS.length];
      onSelectPalette(prev.id);
    }
  };

  const themeLabel =
    themeMode === 'system' ? 'Auto' : themeMode === 'light' ? 'Light' : 'Dark';
  const themeTooltip = `Theme: ${themeMode} (currently ${resolvedTheme}). Click to cycle Auto / Light / Dark.`;

  return (
    <header className={`top-app-bar${scrolled ? ' is-scrolled' : ''}`}>
      <div className="top-app-bar-inner">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
              <path
                d="M4.5 8.5L9.5 12L4.5 15.5"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M19.5 8.5L14.5 12L19.5 15.5"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity="0.72"
              />
              <circle cx="12" cy="12" r="2" fill="currentColor" />
            </svg>
          </div>
          <h1 className="brand-title">under20MB</h1>
          <span className="version-chip">v2.0</span>
        </div>

        <div className="app-bar-spacer" />

        <div className="app-bar-controls">
          <div className="hw-pill-anchor">
            <button
              type="button"
              className={`hw-status-pill m3-state${isHwReady ? ' is-hw' : ''}${isError ? ' is-error' : ''}${hwPopoverOpen ? ' is-open' : ''}`}
              onClick={onToggleHwPopover}
              aria-expanded={hwPopoverOpen}
              aria-haspopup="dialog"
              aria-controls="hardware-capabilities-dialog"
              title="Inspect detected GPU, FFmpeg hardware codecs, and active encoder rationale"
            >
              <span
                className={`hw-dot${isError ? ' is-error' : isHwReady ? ' is-ready-hw' : capabilities?.ffmpegAvailable ? ' is-ready-cpu' : ''}`}
                aria-hidden="true"
              />
              <span className="hw-pill-label">{pillLabel}</span>
              <ChevronDown
                size={14}
                style={{
                  flexShrink: 0,
                  transform: hwPopoverOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform var(--m3e-motion-spatial-fast-duration) var(--m3e-spring-fast)',
                }}
              />
            </button>
          </div>

          <div
            className="palette-picker"
            role="radiogroup"
            aria-label="Color theme palette"
            onKeyDown={handlePaletteKeyDown}
          >
            {PALETTE_OPTIONS.map((opt) => {
              const selected = palette === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={`Palette: ${opt.label}`}
                  title={opt.label}
                  tabIndex={selected ? 0 : -1}
                  className="palette-swatch-btn"
                  onClick={() => onSelectPalette(opt.id)}
                >
                  <span className="palette-swatch-dot" style={{ backgroundColor: opt.color }} />
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="theme-toggle-btn m3-state"
            onClick={onCycleTheme}
            aria-label={themeTooltip}
            title={themeTooltip}
          >
            <span className="theme-icon-wrap" aria-hidden="true">
              {themeMode === 'system' ? (
                <Monitor size={16} />
              ) : themeMode === 'light' ? (
                <Sun size={16} />
              ) : (
                <Moon size={16} />
              )}
            </span>
            <span className="theme-toggle-label">{themeLabel}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
