// Backup and restore: every entry saved to one file, and brought back from
// one. The server makes, checks and restores the files
// (server/src/backup.ts); the frontend only hands them over.

/** How a backup file's name ends. */
export const BACKUP_FILE_EXTENSION = ".coldbox";
/** The largest backup file a restore accepts, in bytes. */
export const BACKUP_MAX_BYTES = 64 * 1024 * 1024;

/** What restoring a backup file would do. Asking changes nothing. */
export interface RestoreCheckResponse {
  /** ISO 8601 time the backup was made. */
  madeAt: string;
  /**
   * How many entries would come in, each as a new entry that is on or off as
   * it was when the backup was made.
   */
  incoming: number;
  /**
   * How many of them would arrive on, so blocked by their schedules and held
   * by their locks from the moment they arrive.
   */
  on: number;
  /**
   * How many entries in the file cannot be read: the text does not decrypt
   * under the backup's key, or the schedule or lock makes no sense. They
   * would be left out.
   */
  unreadable: number;
  /** IANA time zone the server reads schedules and time ranges in. */
  timeZone: string;
}

/** What a restore did. */
export interface RestoreResponse {
  /** How many entries were added. */
  added: number;
  /** How many of them arrived on. */
  on: number;
  /** How many entries in the file could not be read, and were left out. */
  unreadable: number;
}
