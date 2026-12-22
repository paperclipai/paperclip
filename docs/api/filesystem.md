---
title: Filesystem
summary: List the folders of the computer that runs Paperclip
---

The folder browser in the board uses this route to pick a folder for a project, agent or plugin.

## List Folders

```
GET /api/filesystem/directories?path=/home/me&showHidden=false
```

| Query field | Meaning |
| --- | --- |
| `path` | Absolute path of the folder to list. The home folder of the user that runs the server is the default. |
| `showHidden` | `true` includes folders whose name starts with a dot. The default is `false`. |

Response:

```
{
  "path": "/home/me",
  "parent": "/home",
  "home": "/home/me",
  "entries": [{ "name": "project", "path": "/home/me/project" }],
  "truncated": false
}
```

- `path` is the real path. Symlinks are resolved.
- `parent` is `null` at the root of the file system.
- `entries` holds sub-folders only, sorted by name without regard to case. A symlink is listed when its target is a folder. The response holds at most 1,000 entries. `truncated` is `true` when more exist.
- The route never returns files, file contents or file metadata. It never writes.

Access:

- Only instance admins and the local implicit board user can call this route. Agents get `403`. Unauthenticated requests get `401`.
- The route returns `403` with code `host_folders_unavailable` when the instance runs agents only in the platform-managed environment.

Errors:

| Status | `details.code` | Cause |
| --- | --- | --- |
| 404 | `folder_not_found` | The path does not exist. |
| 422 | `not_a_directory` | The path is a file. |
| 422 | `path_not_absolute` | The path is relative. |
| 422 | `invalid_path` | The path is too long or holds a null byte. |
| 403 | `folder_permission_denied` | The server user cannot read the folder. |
| 422 | `folder_unreadable` | The folder cannot be read for another reason. |
