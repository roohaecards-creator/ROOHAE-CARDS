/**
 * FILE PURPOSE:
 * Centralized, auditable navigation and reload policy for Roohae Cards.
 *
 * MAIN RESPONSIBILITY:
 * Records diagnostic navigation/redirect events (without sensitive tokens or design data)
 * and enforces the rule that editor routes or sessions with unsaved changes are never
 * silently discarded by an automatic full-page reload.
 */

export interface NavigationDiagnosticEvent {
  timestamp: number;
  currentRoute: string;
  targetRoute: string;
  trigger: string;
  source: string;
  reason: string;
  hasUnsavedChanges: boolean;
  blocked: boolean;
}

const MAX_NAV_EVENTS = 40;
const navHistory: NavigationDiagnosticEvent[] = [];

export interface EditorLifecycleDiagnostic {
  timestamp: number;
  sessionId: string;
  event:
    | 'editor_mount'
    | 'editor_unmount'
    | 'project_created'
    | 'save_success'
    | 'save_error'
    | 'auth_expired'
    | 'auth_recovered'
    | 'template_sync';
  route: string;
  navigationType?: string;
  documentId?: string;
  localRevision?: number;
  serverRevision?: number | null;
  hasUnsavedChanges?: boolean;
  correlationId?: string;
}

const lifecycleHistory: EditorLifecycleDiagnostic[] = [];

export function getNavigationDiagnostics(): readonly NavigationDiagnosticEvent[] {
  return navHistory;
}

export function getEditorLifecycleDiagnostics(): readonly EditorLifecycleDiagnostic[] {
  return lifecycleHistory;
}

export function recordEditorLifecycleEvent(
  event: Omit<EditorLifecycleDiagnostic, 'timestamp' | 'navigationType'>,
): EditorLifecycleDiagnostic {
  let navigationType: string | undefined;
  const perf = (globalThis as { performance?: { getEntriesByType?: (t: string) => Array<{ type?: string }> } }).performance;
  if (perf && typeof perf.getEntriesByType === 'function') {
    const entries = perf.getEntriesByType('navigation');
    navigationType = entries[0]?.type;
  }
  const entry: EditorLifecycleDiagnostic = {
    ...event,
    navigationType,
    timestamp: Date.now(),
  };
  lifecycleHistory.push(entry);
  if (lifecycleHistory.length > MAX_NAV_EVENTS) {
    lifecycleHistory.shift();
  }
  return entry;
}

export function recordNavigationEvent(
  event: Omit<NavigationDiagnosticEvent, 'timestamp'>,
): NavigationDiagnosticEvent {
  const entry: NavigationDiagnosticEvent = {
    ...event,
    timestamp: Date.now(),
  };
  navHistory.push(entry);
  if (navHistory.length > MAX_NAV_EVENTS) {
    navHistory.shift();
  }
  return entry;
}

export function isEditorPathname(pathname: string): boolean {
  return (
    pathname.startsWith('/editor/') ||
    pathname.startsWith('/design/') ||
    pathname.startsWith('/admin/editor/')
  );
}

/**
 * Audited full-page navigation helper.
 * Blocks unexpected redirects when the user is on an active editor route or has unsaved changes.
 */
interface BrowserWindowLike {
  location: {
    pathname: string;
    assign: (url: string) => void;
  };
}

export function auditedHardRedirect(
  targetRoute: string,
  options: {
    trigger: string;
    source: string;
    reason: string;
    hasUnsavedChanges?: boolean;
  },
): boolean {
  const win = (globalThis as { window?: BrowserWindowLike }).window;
  if (!win) return false;
  const currentRoute = win.location.pathname;
  const hasUnsaved = Boolean(options.hasUnsavedChanges);
  const blocked = isEditorPathname(currentRoute) || hasUnsaved;

  recordNavigationEvent({
    currentRoute,
    targetRoute,
    trigger: options.trigger,
    source: options.source,
    reason: options.reason,
    hasUnsavedChanges: hasUnsaved,
    blocked,
  });

  if (blocked) {
    return false;
  }

  win.location.assign(targetRoute);
  return true;
}
