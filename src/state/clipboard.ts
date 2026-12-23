import { backend } from '../api/backend';
import { useApp } from './store';

function copyThroughSelection(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
  const previous = document.activeElement as HTMLElement | null;
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  previous?.focus?.({ preventScroll: true });
  return copied;
}

export async function copyToClipboard(text: string): Promise<void> {
  try {
    await backend().copyText(text);
  } catch (error) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      if (copyThroughSelection(text)) return;
    }
    throw error;
  }
}

export function copyAndTell(text: string, done = 'Copied'): void {
  copyToClipboard(text).then(
    () => useApp.getState().showToast(done),
    (error: unknown) => useApp.getState().showToast(`Could not copy: ${error instanceof Error ? error.message : String(error)}`),
  );
}
