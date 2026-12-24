// Facade: the socket service lives in ./pty/*. Import from here.
export { ptySocket } from './pty/service';
export type {
  BackupInfo,
  BackupListResponse,
  BackupRestoreResult,
  StatusEventMeta,
} from './pty/protocol';
