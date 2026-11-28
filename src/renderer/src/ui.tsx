import { useEffect, type ReactNode } from 'react';
import type { Command, Response } from '../../core/protocol';
import { Icon } from './icons';

export type Run = (cmd: Command) => Promise<Response>;

export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-label={title}>
        <div className="modal-head">
          <strong>{title}</strong>
          <div className="spacer" />
          <button className="btn icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <Icon name="close" size={12} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <div className="field-control">
        {children}
        {hint && <div className="field-hint">{hint}</div>}
      </div>
    </label>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return (
    <label className="toggle-row">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export function CopyButton({ text, run, label = 'Copy' }: { text: string; run: Run; label?: string }) {
  return (
    <button className="btn small" onClick={() => run({ type: 'copyText', text })}>
      {label}
    </button>
  );
}

export function formatUsage(u: { cpu: number; memMb: number } | undefined): string | null {
  if (!u) return null;
  const mem = u.memMb >= 1024 ? `${(u.memMb / 1024).toFixed(1)} GB` : `${Math.round(u.memMb)} MB`;
  return `${u.cpu.toFixed(u.cpu < 10 ? 1 : 0)}% CPU · ${mem}`;
}
