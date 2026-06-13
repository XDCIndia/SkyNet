/**
 * Modal — accessible overlay dialog for confirmations, alerts, and forms.
 *
 * @example
 * // Confirmation
 * <Modal
 *   isOpen={showDelete}
 *   title="Delete node?"
 *   message="This action cannot be undone."
 *   onClose={() => setShowDelete(false)}
 *   onConfirm={handleDelete}
 *   confirmText="Delete"
 *   variant="destructive"
 * />
 *
 * // Alert
 * <Modal
 *   isOpen={showAlert}
 *   title="Save failed"
 *   message="Please try again."
 *   onClose={() => setShowAlert(false)}
 * />
 */

'use client';

import React, { useEffect, useRef } from 'react';
import { Button } from './Button';

export interface ModalProps {
  isOpen: boolean;
  title: string;
  message?: string;
  onClose: () => void;
  onConfirm?: () => void;
  confirmText?: string;
  cancelText?: string;
  variant?: 'primary' | 'destructive';
}

export const Modal: React.FC<ModalProps> = ({
  isOpen,
  title,
  message,
  onClose,
  onConfirm,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  variant = 'primary',
}) => {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        aria-describedby={message ? 'modal-message' : undefined}
        className="w-full max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-6 shadow-[var(--shadow-md)]"
      >
        <h3
          id="modal-title"
          className="text-lg font-semibold text-[var(--text-primary)]"
        >
          {title}
        </h3>
        {message && (
          <p
            id="modal-message"
            className="mt-2 text-sm text-[var(--text-secondary)]"
          >
            {message}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <Button variant="ghost" size="md" onClick={onClose}>
            {cancelText}
          </Button>
          {onConfirm && (
            <Button
              variant={variant}
              size="md"
              onClick={() => {
                onConfirm();
                onClose();
              }}
            >
              {confirmText}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
