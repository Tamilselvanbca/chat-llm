'use client';

import { useCallback, useRef, useState } from 'react';
import { FolderOpen, FolderPlus, X } from 'lucide-react';
import {
  runBrowserWorkspaceTool,
  type BrowserWorkspaceHandle,
  type FileProposal,
} from '@/lib/browserWorkspace';

type WorkspaceRequest = {
  requestId: string;
  workspaceId: string;
  name: string;
  args: Record<string, any>;
};

type PickerWindow = Window & {
  showDirectoryPicker?: (options: {
    mode: 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
};

export function useBrowserWorkspace() {
  const [root, setRoot] = useState<BrowserWorkspaceHandle | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [name, setName] = useState('');
  const [proposals, setProposals] = useState<(FileProposal & { id: string })[]>([]);
  const [notice, setNotice] = useState('');
  const rootRef = useRef<BrowserWorkspaceHandle | null>(null);
  const workspaceIdRef = useRef<string>();
  const approvalRef = useRef(new Map<string, (approved: boolean) => void>());

  const connect = useCallback(async () => {
    const picker = (window as PickerWindow).showDirectoryPicker;
    if (!picker) {
      setNotice('Folder access requires a browser that supports the File System Access API, such as Chrome or Edge.');
      return;
    }
    try {
      const selected = await picker({ mode: 'readwrite' });
      const id = crypto.randomUUID();
      rootRef.current = selected;
      workspaceIdRef.current = id;
      setRoot(selected);
      setWorkspaceId(id);
      setName(selected.name);
      setNotice('');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const cancelPending = useCallback(() => {
    for (const resolve of approvalRef.current.values()) resolve(false);
    approvalRef.current.clear();
    setProposals([]);
  }, []);

  const disconnect = useCallback(() => {
    cancelPending();
    rootRef.current = null;
    workspaceIdRef.current = undefined;
    setRoot(null);
    setWorkspaceId(undefined);
    setName('');
  }, [cancelPending]);

  const runTool = useCallback(async (request: WorkspaceRequest) => {
    const currentRoot = rootRef.current;
    if (
      !currentRoot ||
      workspaceIdRef.current !== request.workspaceId
    ) {
      return {
        content: 'The browser workspace is no longer connected. Reconnect it and try again.',
        detail: 'workspace disconnected',
        ok: false,
      };
    }

    return runBrowserWorkspaceTool(
      currentRoot,
      request.name,
      request.args,
      (nextProposal) =>
        new Promise<boolean>((resolve) => {
          const id = crypto.randomUUID();
          approvalRef.current.set(id, resolve);
          setProposals((current) => [...current, { ...nextProposal, id }]);
        }),
    );
  }, []);

  const decide = useCallback((id: string, approved: boolean) => {
    const resolve = approvalRef.current.get(id);
    approvalRef.current.delete(id);
    setProposals((current) => current.filter((item) => item.id !== id));
    resolve?.(approved);
  }, []);

  return {
    root,
    workspaceId,
    name,
    notice,
    proposal: proposals[0] ?? null,
    connect,
    disconnect,
    cancelPending,
    runTool,
    decide,
  };
}

export function WorkspaceAccess({
  workspace,
}: {
  workspace: ReturnType<typeof useBrowserWorkspace>;
}) {
  return (
    <>
      <div className="flex items-center gap-1">
        {workspace.root ? (
          <>
            <span
              className="inline-flex max-w-40 items-center gap-1 truncate rounded-lg bg-accent/10 px-2 py-1.5 text-xs text-accent"
              title={`Browser workspace: ${workspace.name}`}
            >
              <FolderOpen size={13} />
              <span className="truncate">{workspace.name}</span>
            </span>
            <button
              onClick={workspace.disconnect}
              title="Disconnect workspace"
              aria-label="Disconnect workspace"
              className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
            >
              <X size={14} />
            </button>
          </>
        ) : (
          <button
            onClick={() => void workspace.connect()}
            title="Select a local project folder for coding"
            className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:text-fg"
          >
            <FolderPlus size={13} />
            Connect folder
          </button>
        )}
      </div>

      {workspace.notice && (
        <div
          role="status"
          className="absolute right-4 top-14 z-30 max-w-sm rounded-lg border border-border bg-surface p-3 text-xs text-muted shadow-lg"
        >
          {workspace.notice}
        </div>
      )}

      {workspace.proposal && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
          role="presentation"
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="workspace-change-title"
            className="flex max-h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-bg shadow-2xl"
          >
            <header className="border-b border-border px-4 py-3">
              <h2 id="workspace-change-title" className="text-sm font-semibold">
                Review proposed change
              </h2>
              <p className="mt-1 truncate text-xs text-muted">
                {workspace.proposal.path} · {workspace.proposal.why}
              </p>
            </header>
            <div className="grid min-h-0 flex-1 gap-px overflow-auto bg-border md:grid-cols-2">
              <div className="min-w-0 bg-surface">
                <h3 className="sticky top-0 border-b border-border bg-surface px-3 py-2 text-xs font-medium text-muted">
                  Before
                </h3>
                <pre className="overflow-auto p-3 text-xs leading-relaxed">
                  <code>{workspace.proposal.before || '(new file)'}</code>
                </pre>
              </div>
              <div className="min-w-0 bg-surface">
                <h3 className="sticky top-0 border-b border-border bg-surface px-3 py-2 text-xs font-medium text-muted">
                  Proposed
                </h3>
                <pre className="overflow-auto p-3 text-xs leading-relaxed">
                  <code>{workspace.proposal.after}</code>
                </pre>
              </div>
            </div>
            <footer className="flex justify-end gap-2 border-t border-border p-3">
              <button
                onClick={() => workspace.decide(workspace.proposal!.id, false)}
                className="rounded-lg border border-border px-3 py-2 text-xs text-muted hover:text-fg"
              >
                Decline
              </button>
              <button
                onClick={() => workspace.decide(workspace.proposal!.id, true)}
                className="rounded-lg bg-accent px-3 py-2 text-xs font-medium text-white"
              >
                Apply change
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}
