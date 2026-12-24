'use client';

import * as React from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'warning' | 'default';
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  onConfirm,
}: ConfirmDialogProps) {
  const handleConfirm = () => {
    onConfirm();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onClose={() => onOpenChange(false)}
      title={title}
      description={description}
      raised
      footer={(
        <>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {cancelLabel}
          </Button>
          <Button variant={variant === 'danger' ? 'destructive' : 'primary'} onClick={handleConfirm}>
            {confirmLabel}
          </Button>
        </>
      )}
    >
      {variant === 'danger' && (
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-destructive/10">
          <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden="true" />
        </div>
      )}
    </Dialog>
  );
}

export function useConfirmDialog() {
  const [state, setState] = React.useState<{
    open: boolean;
    config: Omit<ConfirmDialogProps, 'open' | 'onOpenChange'>;
  }>({
    open: false,
    config: {
      title: '',
      description: '',
      onConfirm: () => {},
    },
  });

  const confirm = React.useCallback(
    (config: Omit<ConfirmDialogProps, 'open' | 'onOpenChange'>): Promise<boolean> => {
      return new Promise((resolve) => {
        setState({
          open: true,
          config: {
            ...config,
            onConfirm: () => {
              config.onConfirm();
              resolve(true);
            },
          },
        });
      });
    },
    []
  );

  const dialogElement = (
    <ConfirmDialog
      open={state.open}
      onOpenChange={(open) => {
        if (!open) setState((s) => ({ ...s, open: false }));
      }}
      {...state.config}
    />
  );

  return { confirm, dialogElement };
}
