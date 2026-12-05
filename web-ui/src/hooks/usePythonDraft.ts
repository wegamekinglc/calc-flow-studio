import { useEffect, useState } from 'react';

import { api, ApiContractError } from '../api/client';

const STARTER_SOURCE = `def calculate(inputs):
    return {"output": output(inputs["input"])}
`;
const storageKey = (projectId: string): string => `calc-flow-studio:python-draft:v1:${projectId}`;

const storedDraft = (projectId: string): string | null => {
  try {
    return window.localStorage.getItem(storageKey(projectId));
  } catch {
    return null;
  }
};

export function usePythonDraft(projectId: string, marketValueExample: boolean, editing: boolean) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [exampleSource, setExampleSource] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const draft = drafts.get(projectId) ?? storedDraft(projectId);
  const defaultSource = marketValueExample ? exampleSource : STARTER_SOURCE;
  const source = draft ?? defaultSource;
  const needsExample = editing && marketValueExample && source === null;

  useEffect(() => {
    if (!needsExample) return;
    const controller = new AbortController();
    void api.marketValuePython(controller.signal).then(({ source }) => {
      if (typeof source !== 'string') throw new ApiContractError('Python example source is invalid');
      if (!controller.signal.aborted) {
        setExampleSource(source);
        setLoadError(null);
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setLoadError(error instanceof Error ? error.message : String(error));
      }
    });
    return () => controller.abort();
  }, [needsExample, attempt]);

  const storeDraft = (id: string, content: string): void => {
    setDrafts((current) => new Map(current).set(id, content));
    try {
      window.localStorage.setItem(storageKey(id), content);
    } catch {
      // Keep the draft available in memory when browser storage is disabled or full.
    }
  };

  return {
    source,
    loadError: needsExample ? loadError : null,
    onChange: (content: string) => storeDraft(projectId, content),
    copyEditedDraft: (id: string) => {
      if (draft !== null && draft !== defaultSource) storeDraft(id, draft);
    },
    discard: () => {
      setDrafts((current) => {
        const remaining = new Map(current);
        remaining.delete(projectId);
        return remaining;
      });
      try {
        window.localStorage.removeItem(storageKey(projectId));
      } catch {
        // The in-memory draft is already removed when browser storage is inaccessible.
      }
    },
    retry: () => {
      setLoadError(null);
      setAttempt((current) => current + 1);
    },
  };
}
