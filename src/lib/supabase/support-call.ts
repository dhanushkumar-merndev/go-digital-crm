/**
 * The Super Admin's support workspace. While one is open, the database calls its pages make
 * carry the accepted session and area; every other call (the header, the bell, the platform
 * pages) stays as it is. The server decides what the header allows, never this file.
 */
export type SupportCallContext = {
  sessionId: string;
  area: string;
  functions: ReadonlySet<string>;
};

let current: SupportCallContext | null = null;

export function openSupportCalls(context: SupportCallContext) {
  current = context;
  return () => {
    if (current === context) current = null;
  };
}

export function withSupportCall(
  input: RequestInfo | URL,
  init?: RequestInit,
): RequestInit | undefined {
  if (!current) return init;
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const name = /\/rest\/v1\/rpc\/([a-z0-9_]+)/.exec(url)?.[1];
  if (!name || !current.functions.has(name)) return init;
  const headers = new Headers(init?.headers);
  headers.set('x-support-session', `${current.sessionId}:${current.area}`);
  return { ...init, headers };
}
