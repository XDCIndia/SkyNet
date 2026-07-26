/**
 * Unit tests for components/ui/Toast.tsx and components/ui/ConfirmDialog.tsx (#381).
 * No DOM renderer in this suite, so components are rendered via
 * react-dom/server — enough to verify the markup contract of the native
 * alert()/confirm() replacements.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Toast } from '@/components/ui/Toast';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';

describe('Toast', () => {
  it('renders the message with a dismiss button', () => {
    const html = renderToStaticMarkup(
      createElement(Toast, { message: 'Saved successfully', type: 'success', onClose: () => {} })
    );
    expect(html).toContain('Saved successfully');
    expect(html).toContain('aria-label="Dismiss notification"');
    expect(html).toContain('role="status"');
  });

  it('supports error and info types', () => {
    for (const type of ['error', 'info'] as const) {
      const html = renderToStaticMarkup(
        createElement(Toast, { message: `${type} message`, type, onClose: () => {} })
      );
      expect(html).toContain(`${type} message`);
    }
  });
});

describe('ConfirmDialog', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      createElement(ConfirmDialog, {
        open: false,
        title: 'Delete rule?',
        message: 'This cannot be undone.',
        onConfirm: () => {},
        onCancel: () => {},
      })
    );
    expect(html).toBe('');
  });

  it('renders title, message and actions when open', () => {
    const html = renderToStaticMarkup(
      createElement(ConfirmDialog, {
        open: true,
        title: 'Delete rule?',
        message: 'This cannot be undone.',
        confirmLabel: 'Delete',
        cancelLabel: 'Cancel',
        onConfirm: () => {},
        onCancel: () => {},
      })
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Delete rule?');
    expect(html).toContain('This cannot be undone.');
    expect(html).toContain('>Delete<');
    expect(html).toContain('>Cancel<');
  });
});
