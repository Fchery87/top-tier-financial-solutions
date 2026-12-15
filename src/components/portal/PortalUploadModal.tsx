'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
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
  const titleId = React.useId();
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

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  // The same per-type rule the server applies; the server still checks the bytes.
  const checkFile = (file: File, fileType: string): string | null => {
    if (!allowedPortalUploadMimeTypes(fileType).has(file.type)) return portalUploadTypeError(fileType);
    if (file.size > PORTAL_UPLOAD_MAX_BYTES) return 'File too large. Maximum size is 10MB.';
    return null;
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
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

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[100dvh] w-full max-w-md overflow-y-auto"
      >
        <Card className="border-border bg-card shadow-2xl">
          <CardHeader>
            <CardTitle id={titleId} className="font-sans">Upload a document</CardTitle>
            <CardDescription>
              Our team reviews every upload. ID and Social Security card images are kept private and are seen only by our team.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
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
              <label
                htmlFor={fileInputId}
                className="mt-1 block cursor-pointer rounded-lg border-2 border-dashed border-border p-6 text-center transition-colors hover:border-secondary/50 focus-within:border-secondary"
              >
                {selectedFile ? (
                  <span className="block">
                    <FileText className="mx-auto mb-2 h-8 w-8 text-secondary" aria-hidden="true" />
                    <span className="block break-all text-sm font-medium">{selectedFile.name}</span>
                    <span className="block text-xs text-muted-foreground">{(selectedFile.size / 1024 / 1024).toFixed(2)} MB</span>
                  </span>
                ) : (
                  <span className="block">
                    <span className="mx-auto mb-2 flex justify-center gap-2 text-muted-foreground" aria-hidden="true">
                      <Upload className="h-7 w-7" />
                      <Camera className="h-7 w-7" />
                    </span>
                    <span className="block text-sm text-muted-foreground">Choose a file, or take a photo on your phone</span>
                    <span className="mt-1 block text-xs text-muted-foreground">Photo or PDF, up to 10MB</span>
                  </span>
                )}
                <input
                  id={fileInputId}
                  type="file"
                  // Camera access goes through the file input; getUserMedia is blocked by Permissions-Policy: camera=().
                  accept="image/*,application/pdf"
                  capture="environment"
                  aria-label="Choose a file or take a photo"
                  onChange={handleFileSelect}
                  className="sr-only"
                />
              </label>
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

            <div className="flex gap-2 pt-2">
              <Button variant="outline" className="flex-1" onClick={close}>Cancel</Button>
              <Button
                className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/90"
                onClick={handleUpload}
                disabled={!selectedFile || uploading}
              >
                {uploading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Upload className="mr-2 h-4 w-4" aria-hidden="true" />}
                Upload
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
