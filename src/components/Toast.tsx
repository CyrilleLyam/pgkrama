import { useApp } from '../state/store';

export function Toast() {
  const message = useApp((s) => s.toast);
  if (!message) return null;
  return (
    <div className="toast" role="status" aria-live="polite">
      {message}
    </div>
  );
}
