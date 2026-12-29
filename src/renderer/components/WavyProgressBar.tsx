import React, { useMemo } from 'react';

interface WavyProgressBarProps {
  percent: number;
  indeterminate?: boolean;
  warning?: boolean;
  paused?: boolean;
  label: string;
}

function buildSineWavePath(totalWidth: number, wavelength: number, amplitude: number): string {
  const cy = 6;
  if (amplitude <= 0.05) {
    return `M 0 ${cy} L ${totalWidth} ${cy}`;
  }
  const half = wavelength / 2;
  const q = wavelength / 4;
  let d = `M 0 ${cy}`;
  let x = 0;
  let up = true;
  while (x < totalWidth) {
    const nextX = x + half;
    const ctrlX = x + q;
    const ctrlY = up ? cy - amplitude : cy + amplitude;
    d += ` Q ${ctrlX} ${ctrlY} ${nextX} ${cy}`;
    x = nextX;
    up = !up;
  }
  return d;
}

export function WavyProgressBar({
  percent,
  indeterminate = false,
  warning = false,
  paused = false,
  label,
}: WavyProgressBarProps): React.ReactElement {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const isFlat = paused || (!indeterminate && clamped >= 99.5);
  const wavelength = indeterminate ? 20 : 40;
  const amplitude = isFlat ? 0 : 3;

  // Wide enough to cover large desktop containers plus extra wavelength for seamless scroll loop
  const pathD = useMemo(
    () => buildSineWavePath(1200, wavelength, amplitude),
    [wavelength, amplitude],
  );

  const isAnimating = !isFlat && !indeterminate;
  const showStopDot = indeterminate || clamped < 98;
  const showInactiveTrack = indeterminate || clamped < 99;

  return (
    <div
      className={`wavy-progress-root${warning ? ' is-warning' : ''}${isAnimating ? ' is-animating' : ''}${indeterminate ? ' is-indeterminate' : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(clamped)}
    >
      {indeterminate ? (
        <>
          <div className="wavy-progress-track">
            {showStopDot && <span className="wavy-progress-stop-dot" aria-hidden="true" />}
          </div>
          <div className="wavy-progress-active-clip" aria-hidden="true">
            <svg className="wavy-progress-svg" width="1200" height="12" viewBox="0 0 1200 12">
              <path className="wavy-progress-path" d={pathD} />
            </svg>
          </div>
        </>
      ) : (
        <>
          {clamped > 0 && (
            <div
              className="wavy-progress-active-clip"
              style={{ width: `${clamped}%` }}
              aria-hidden="true"
            >
              <svg className="wavy-progress-svg" width="1200" height="12" viewBox="0 0 1200 12">
                <path className="wavy-progress-path" d={pathD} />
              </svg>
            </div>
          )}
          {clamped > 0 && showInactiveTrack && <div className="wavy-progress-gap" aria-hidden="true" />}
          {showInactiveTrack && (
            <div className="wavy-progress-track" aria-hidden="true">
              {showStopDot && <span className="wavy-progress-stop-dot" />}
            </div>
          )}
        </>
      )}
    </div>
  );
}
