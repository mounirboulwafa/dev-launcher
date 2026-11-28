import type { AppStatus } from './types';

/**
 * Events that drive an app's lifecycle. Invalid events for the current state
 * are ignored, which is what makes rapid double-clicks harmless.
 */
export type LifecycleEvent =
  | 'START' // user/launcher asked to start and the process was spawned
  | 'HEALTHY' // health URL answered
  | 'UNHEALTHY' // health URL stopped answering / never answered in time
  | 'EXIT' // our process exited without being asked to
  | 'GONE' // an adopted process disappeared
  | 'STOP' // user asked to stop and there is something to kill
  | 'STOPPED' // nothing left alive after a stop
  | 'PORT_CONFLICT' // preferred port is held by a foreign process (fixed policy)
  | 'ADOPT' // found the app already running and took control
  | 'ERROR' // pre-spawn failure (missing cwd, etc.)
  | 'DISMISS'; // clear error/port-in-use back to stopped

const TABLE: Record<AppStatus, Partial<Record<LifecycleEvent, AppStatus>>> = {
  stopped: { START: 'starting', PORT_CONFLICT: 'port-in-use', ADOPT: 'running', ERROR: 'error' },
  'port-in-use': {
    START: 'starting',
    PORT_CONFLICT: 'port-in-use',
    ADOPT: 'running',
    ERROR: 'error',
    DISMISS: 'stopped',
  },
  starting: { HEALTHY: 'running', UNHEALTHY: 'error', EXIT: 'error', STOP: 'stopping', ERROR: 'error' },
  running: { UNHEALTHY: 'error', EXIT: 'error', GONE: 'stopped', STOP: 'stopping' },
  stopping: { EXIT: 'stopped', GONE: 'stopped', STOPPED: 'stopped' },
  error: {
    START: 'starting',
    HEALTHY: 'running',
    STOP: 'stopping',
    EXIT: 'error',
    GONE: 'stopped',
    ADOPT: 'running',
    PORT_CONFLICT: 'port-in-use',
    ERROR: 'error',
    DISMISS: 'stopped',
  },
};

export function nextState(state: AppStatus, event: LifecycleEvent): AppStatus | null {
  return TABLE[state][event] ?? null;
}

export function isActive(state: AppStatus): boolean {
  return state === 'starting' || state === 'running' || state === 'stopping';
}
