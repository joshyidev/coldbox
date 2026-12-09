# Backups

A backup is one file that holds every entry, still encrypted, with its schedule and lock, and the encryption key. The activity log is not part of it.

**The file has no passphrase.** Because it carries the key, anyone who has the file can decrypt the entries in it. Keep it somewhere safe.

## Make a backup

On the Settings page, click **Download backup**. The browser saves a file named like `coldbox-backup-2026-12-09-1243.coldbox`. A backup can be made at any time, whatever is blocked or locked, and the activity log records each one.

## Restore a backup

On the Settings page, click **Choose backup file…** and pick a `.coldbox` file. Coldbox says how many entries will come in, and how many of them will arrive on. Click **Restore** to go ahead.

- A restore adds the backup's entries as new entries. The entries already in Coldbox stay as they are, and an entry with the same name as one of them is added beside it.
- Each restored entry keeps its schedule and lock, and arrives on or off as it was when the backup was made. One that arrives on is blocked and locked from that moment, by the same rules as any other entry that is on.
- A Timer lock whose date has already passed arrives as no lock, and its entry arrives off. A Delay lock's wait that was running when the backup was made does not come along.
- An entry that cannot be read is left out, and Coldbox says how many were. That happens when the file was changed by hand, for example to say that an entry was off.
- Restoring is not a way past a schedule or lock that was on when the backup was made. A backup made while an entry was off does bring in a readable copy of it, whatever has been turned on since. The activity log records each restore, and each entry that arrives on.

## When you need one

The key exists only in the volume. If `coldbox.key` is lost, every entry is unreadable, and a backup file is the only way to get them back. If the key file is missing while the database still holds entries, Coldbox refuses to start rather than generate a new key.

To move Coldbox to another computer, or to start again on a new volume, set it up there and restore a backup. Entries that were on come back on, so their locks hold there as they did before.
