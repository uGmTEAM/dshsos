# dshsos

Lightweight automatic DSH session backup and restore.

- Backups are written to both `%APPDATA%\betterdsh\dshbkup` and `%LOCALAPPDATA%\betterdsh\dshbkup`.
- Each backup is a session-sync compatible zip containing `session.json`, session events, and referenced image attachments (no workspace).
- The newest 15 backups per session are retained.
- A changed session is backed up after a short debounce; all stored sessions are scanned on startup.
- Settings → dshsos shows the backup list, supports manual backup-all, restore as a new session, and overwrite the original session (confirmation and closed-session requirements apply).
