# The board door: log and update a project's tasks from anywhere

For agents that cannot reach Noam's PC (claude.ai project chats and their threads, phone agents). Each project has
its own key; a key can only see and change the tasks of its own project. This door only tracks tasks: it never
deletes, runs code or starts a build.

Address: `https://api.in-theflow.com/watchpost/api/board` · every call (except this page) carries
`Authorization: Bearer <the project's key>` · bodies are JSON, at most 32 KB.

## Calls

| What | Call | Body |
|---|---|---|
| Open a task (or update it: the same key never makes a second task) | `POST /tasks` | `{"key":"fix-login-safari","title":"Fix the Safari login button","status":"in-progress","note":"Noam's words: ..."}` |
| Change its status | `POST /tasks/<key>/status` | `{"status":"review","note":"what changed"}` |
| Finish it | `POST /tasks/<key>/done` | `{"note":"what was delivered, with its link"}` |
| Cancel it, or say another task replaced it | `POST /tasks/<key>/cancel` | `{"note":"why","superseded_by":"<other key>"}` |
| List open tasks (`?state=all` for every task) | `GET /tasks` | |
| One task | `GET /tasks/<key>` | |

- `key`: 2-61 characters of `a-z 0-9 . _ -`, a stable name you choose for the task. Keep it; every later call uses it.
- `title`: up to 80 characters. `note`: up to 6000. The note you open the task with is what
  the board keeps: Noam's exact words, then a `Context:` part a fresh agent can work from. Notes on later calls stay in
  the door's own record; the board gets the new status only. `priority`: `High`, `Medium` (default) or `Low`.
- `status`: `todo`, `in-progress`, `review`, `paused`, `blocked`, `done`, `cancelled`.
- Each answer carries the task, and `board.state`: `on the board`, `waiting for the PC` (Noam's PC brings it onto the
  board within a minute or two when it is on) or `refused: <why>` (fix it and send again).
- If Noam changes a task on the board himself, the next listing shows his status.

## Answers you may get

`401` no key or an unknown key · `403` this key cannot do that · `400` a field is wrong (the message says which) ·
`404` no such task · `413` body too big · `429` too many calls: wait a minute.

## Rules

- Never put the key in a message, a file, a commit or a URL. It goes only in the `Authorization` header.
- One task per thing Noam asked; do not open the same ask twice (use the same key).
- A lost or leaked key: tell Noam; he revokes it and makes a new one.
