import React, { useState } from 'react';
import { FolderPlus, Plus, Upload } from 'lucide-react';

interface DropZoneProps {
  compact: boolean;
  targetMB: number;
  disabled?: boolean;
  onBrowseFiles: () => void;
  onDropFiles: (files: FileList) => void;
}

export const DropZone = React.memo(function DropZone({
  compact,
  targetMB,
  disabled,
  onBrowseFiles,
  onDropFiles,
}: DropZoneProps): React.ReactElement {
  const [dragOver, setDragOver] = useState(false);

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onDropFiles(e.dataTransfer.files);
    }
  };

  if (compact) {
    return (
      <div
        className={`dropzone is-compact${dragOver ? ' is-drag-over' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label="Add more files drop zone"
      >
        <div className="dropzone-compact-left">
          <div className="dropzone-compact-icon" aria-hidden="true">
            <Upload size={18} />
          </div>
          <div className="dropzone-compact-text">
            <span className="dropzone-compact-title">
              {dragOver ? 'Release to add to queue' : 'Drop more files here'}
            </span>
            <span className="dropzone-compact-hint">
              Videos, images, GIFs, audio, or any file · Target &lt; {targetMB} MB
            </span>
          </div>
        </div>
        <button
          type="button"
          className="btn-tonal-pill m3-state"
          onClick={onBrowseFiles}
          disabled={disabled}
        >
          <Plus size={16} />
          Add Files
        </button>
      </div>
    );
  }

  return (
    <div
      className={`dropzone${dragOver ? ' is-drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      aria-label="Drop files to compress"
    >
      <div className="dropzone-badge" aria-hidden="true">
        <FolderPlus size={28} />
      </div>
      <h2 className="dropzone-title">
        {dragOver
          ? 'Release to add to queue'
          : `Drop videos or files to fit under ${targetMB} MB`}
      </h2>
      <p className="dropzone-subtitle">
        MP4, MKV, MOV, WebM, GIF, PNG, JPEG, audio, or any file · Batch compression supported
      </p>
      <div className="dropzone-actions">
        <button
          type="button"
          className="btn-filled-pill m3-state focus-on-primary"
          onClick={onBrowseFiles}
          disabled={disabled}
        >
          <Upload size={17} />
          Browse Files
        </button>
        <span className="dropzone-shortcut">
          or press <kbd className="kbd-hint">Ctrl+O</kbd>
        </span>
      </div>
    </div>
  );
});
