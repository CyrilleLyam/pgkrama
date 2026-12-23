export interface EditorController {
  getText(): string;
  getSelection(): { text: string; from: number } | null;
  getCaret(): number;
  insertText(text: string): void;
  showError(offset: number | null): void;
  focus(): void;
}

const controllers = new Map<string, EditorController>();

export const savedEditorStates = new Map<string, unknown>();
export const hintSinks = new Map<string, (hint: string | null) => void>();

export function forgetEditor(tabId: string): void {
  controllers.delete(tabId);
  savedEditorStates.delete(tabId);
  hintSinks.delete(tabId);
}

export function registerEditor(tabId: string, controller: EditorController): () => void {
  controllers.set(tabId, controller);
  return () => {
    if (controllers.get(tabId) === controller) controllers.delete(tabId);
  };
}

export function editorFor(tabId: string): EditorController | undefined {
  return controllers.get(tabId);
}
