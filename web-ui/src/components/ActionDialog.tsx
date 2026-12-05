import { useEffect, useId, useRef, type ReactNode } from 'react';

export function ActionDialog({ title, onClose, children, actions }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.open = false;
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="data-source-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="data-source-dialog-surface">
        <header className="data-source-dialog-header">
          <h2 id={titleId}>{title}</h2>
          <button className="icon-button" type="button" aria-label="Close dialog" onClick={onClose}>×</button>
        </header>
        <div className="data-source-dialog-body">{children}</div>
        {actions && <footer className="data-source-dialog-actions">{actions}</footer>}
      </div>
    </dialog>
  );
}
