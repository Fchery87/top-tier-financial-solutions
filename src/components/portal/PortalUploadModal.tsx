'use client';

import * as React from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { FileText, Upload, Loader2, Camera } from 'lucide-react';
import {
  allowedPortalUploadMimeTypes,
  PORTAL_UPLOAD_MAX_BYTES,
  PORTAL_UPLOAD_OPTIONS,
  portalUploadTypeError,
  type PortalUploadType,
} from '@/lib/client-documents/portal-upload-types';

interface PortalUploadModalProps {
  open: boolean;
  onClose: () => void;
  onUploadComplete: () => void;
}

const DEFAULT_TYPE: PortalUploadType = 'id_document';

export default function PortalUploadModal({ open, onClose, onUploadComplete }: PortalUploadModalProps) {
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);
  const [uploadFileType, setUploadFileType] = React.useState<PortalUploadType>(DEFAULT_TYPE);
  const [uploadNotes, setUploadNotes] = React.useState('');
  const [uploading, setUploading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const photoInputId = React.useId();
  const fileInputId = React.useId();
  const typeId = React.useId();
  const notesId = React.useId();

  const reset = React.useCallback(() => {
    setSelectedFile(null);
    setUploadNotes('');
    setUploadFileType(DEFAULT_TYPE);
    setError(null);
  }, []);

  const close = React.useCallback(() => {
    onClose();
    reset();
  }, [onClose, reset]);

  // The same per-type rule the server applies; the server still checks the bytes.
  const checkFile = (file: File, fileType: string): string | null => {
    if (!allowedPortalUploadMimeTypes(fileType).has(file.type)) return portalUploadTypeError(fileType);
    if (file.size > PORTAL_UPLOAD_MAX_BYTES) return 'File too large. Maximum size is 10MB.';
    return null;
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    // Reset so picking the same file again (after a rejection or a clear) still fires onChange.
    input.value = '';
    if (!file) return;
    const problem = checkFile(file, uploadFileType);
    setError(problem);
    setSelectedFile(problem ? null : file);
  };

  const handleTypeChange = (value: PortalUploadType) => {
    setUploadFileType(value);
    if (selectedFile) {
      const problem = checkFile(selectedFile, value);
      setError(problem);
      if (problem) setSelectedFile(null);
    }
  };

  const handleUpload = async () => {
    if (!selectedFile) return;
    setUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('file_type', uploadFileType);
      formData.append('notes', uploadNotes);

      const response = await fetch('/api/portal/documents/upload', { method: 'POST', body: formData });
      if (response.ok) {
        reset();
        onClose();
        onUploadComplete();
        return;
      }
      const body = await response.json().catch(() => ({}));
      setError(typeof body.error === 'string' ? body.error : 'Upload failed. Please try again.');
    } catch {
      setError('Upload failed. Please check your connection and try again.');
    } finally {
      setUploading(false);
    }
  };

  // "Choose a file" accepts exactly what the selected document type allows; the photo input is images only.
  const fileAccept = [...allowedPortalUploadMimeTypes(uploadFileType)].join(',');
  const pickerClass = 'flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed border-border p-4 text-center text-sm font-medium transition-colors hover:border-secondary/50 focus-within:border-secondary focus-within:ring-2 focus-within:ring-ring';

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Upload a document"
      description="Our team reviews every upload. ID and Social Security card images are kept private and are seen only by our team."
      footer={(
        <>
          <Button variant="outline" onClick={close}>Cancel</Button>
          <Button
            className="bg-secondary text-secondary-foreground hover:bg-secondary/90"
            onClick={handleUpload}
            disabled={!selectedFile || uploading}
          >
            {uploading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Upload className="mr-2 h-4 w-4" aria-hidden="true" />}
            Upload
          </Button>
        </>
      )}
    >
      <div>
        <label htmlFor={typeId} className="text-sm font-medium">Document type</label>
        <select
          id={typeId}
          value={uploadFileType}
          onChange={(event) => handleTypeChange(event.target.value as PortalUploadType)}
          className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
        >
          {PORTAL_UPLOAD_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>

      <div>
        <span className="text-sm font-medium">File</span>
        <div className="mt-1 grid grid-cols-2 gap-2">
          <label htmlFor={photoInputId} className={pickerClass}>
            <Camera className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
            Take a photo
            <input
              id={photoInputId}
              type="file"
              // Camera access goes through the file input; getUserMedia is blocked by Permissions-Policy: camera=().
              accept="image/*"
              capture="environment"
              onChange={handleFileSelect}
              className="sr-only"
            />
          </label>
          <label htmlFor={fileInputId} className={pickerClass}>
            <Upload className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
            Choose a file
            <input
              id={fileInputId}
              type="file"
              // No capture here, so a phone offers its gallery and files (PDFs) as well as the camera.
              accept={fileAccept}
              onChange={handleFileSelect}
              className="sr-only"
            />
          </label>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Photo or PDF, up to 10MB</p>
        {selectedFile && (
          <p className="mt-2 flex items-center gap-2 text-sm" aria-live="polite">
            <FileText className="h-5 w-5 shrink-0 text-secondary" aria-hidden="true" />
            <span className="break-all font-medium">{selectedFile.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{(selectedFile.size / 1024 / 1024).toFixed(2)} MB</span>
          </p>
        )}
      </div>

      <div>
        <label htmlFor={notesId} className="text-sm font-medium">Notes (optional)</label>
        <textarea
          id={notesId}
          value={uploadNotes}
          onChange={(event) => setUploadNotes(event.target.value)}
          maxLength={5000}
          placeholder="Add any notes about this document..."
          className="mt-1 min-h-[60px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        />
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </Dialog>
  );
}
