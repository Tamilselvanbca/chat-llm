export type BrowserWorkspaceOutcome = {
  content: string;
  detail?: string;
  ok?: boolean;
  path?: string;
};

type PendingRequest = {
  workspaceId: string;
  resolve: (outcome: BrowserWorkspaceOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

const runtime = globalThis as typeof globalThis & {
  __tamilBrowserWorkspaceRequests?: Map<string, PendingRequest>;
};
const pending =
  runtime.__tamilBrowserWorkspaceRequests ??
  (runtime.__tamilBrowserWorkspaceRequests = new Map<string, PendingRequest>());

export function requestBrowserWorkspace(
  send: (event: unknown) => void,
  workspaceId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<BrowserWorkspaceOutcome> {
  const requestId = crypto.randomUUID();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      resolve({
        content: 'The browser workspace did not respond in time. Try again.',
        detail: 'browser workspace timed out',
        ok: false,
      });
    }, 600_000);

    pending.set(requestId, { workspaceId, resolve, timer });
    send({ type: 'workspaceRequest', requestId, workspaceId, name, args });
  });
}

export function resolveBrowserWorkspaceRequest(
  requestId: string,
  workspaceId: string,
  outcome: BrowserWorkspaceOutcome,
): boolean {
  const request = pending.get(requestId);
  if (!request || request.workspaceId !== workspaceId) return false;

  clearTimeout(request.timer);
  pending.delete(requestId);
  request.resolve(outcome);
  return true;
}
