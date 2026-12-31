/**
 * Runner-specific types (not related to API/server communication)
 */

import { Metadata } from '@/api/types';
import { ChildProcess } from 'child_process';

/**
 * Session tracking for runner
 */
export interface TrackedSession {
  startedBy: 'runner' | string;
  happySessionId?: string;
  /** HAPI row requested for this process generation before its webhook arrives. */
  requestedHappySessionId?: string;
  happySessionMetadataFromLocalWebhook?: Metadata;
  pid: number;
  childProcess?: ChildProcess;
  /** Transient systemd user scope hosting this session on Linux. */
  systemdScopeUnit?: string;
  /** Linux cgroup v2 relative path recorded while the child was alive. */
  cgroupPath?: string;
  error?: string;
  directoryCreated?: boolean;
  message?: string;
}
