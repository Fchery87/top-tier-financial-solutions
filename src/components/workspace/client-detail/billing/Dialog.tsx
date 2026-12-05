'use client';

import * as React from 'react';
import { Dialog as BaseDialog } from '@/components/ui/Dialog';

/** Thin adapter over the shared Dialog for callers that mount it conditionally. */
export function Dialog({ title, description, onClose, size = 'md', children }: {
  title: string;
  description?: string;
  onClose: () => void;
  size?: 'md' | 'lg';
  children: React.ReactNode;
}) {
  return (
    <BaseDialog open onClose={onClose} title={title} description={description} size={size === 'lg' ? 'lg' : 'sm'} hideCloseButton>
      {children}
    </BaseDialog>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  const id = React.useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      {React.isValidElement<{ id?: string }>(children) ? React.cloneElement(children, { id }) : children}
    </div>
  );
}
