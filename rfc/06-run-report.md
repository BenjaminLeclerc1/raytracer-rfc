# 6. Run report

Status: Draft

## Questions this part must answer

- What does the controller print during the render, and at the end?
- What is in a run folder, and how are its files named?
- The report's format, field by field: the render, the workers (who, when they joined and left, and why), every task and every attempt (which worker, when sent, when returned or lost, what became of the result), the failures and what was done, the totals.
- Times: which clock, which unit, which format?

## Specification

A render leaves two traces:

- **lines on standard output**, for a person watching the controller (requirement 6), in section 6.3;
- **a run folder** with `image.png` and `report.json`, for whoever checks the render afterwards (requirement 7), in sections 6.2 and 6.4.

Both say the same things. The lines are short and are written as things happen. The report is complete and is written once, at the end.

### 6.1 Clock, start and end of a run

The controller's clock is the only clock. A worker's clock MUST NOT appear in the lines or in the report.

`started_at` is the moment the controller has read the scene file and accepted it under part 01. It is the only absolute time. Every other time is a whole number of milliseconds since `started_at`, at least 0.

A scene that part 01 refuses is not a run. The controller MUST NOT create a run folder. It MUST print one line `error scene <reason>` and exit with a non-zero status.

A run ends in one of two ways:

- **complete**: every task has a kept attempt (section 6.4.5);
- **stopped**: the controller stops before that. It is stopped by `SIGINT` or `SIGTERM`, or by the 64 MiB check of part 03.

The controller MUST NOT stop on its own because no worker is connected. Workers come and go (requirement 4), and requirement 5 asks the render to finish as long as a worker is there. Waiting is the only way to meet both.

The phases of a run, all in milliseconds:

| Field | From | Until |
|---|---|---|
| `load_ms` | `started_at` | The scene and every OBJ file are in memory, and the controller can accept a worker |
| `render_ms` | The end of loading | The run is complete or stopped |
| `save_ms` | The end of the render | `image.png` is written. `0` when there is no image |
| `duration_ms` | `started_at` | The end of `save_ms`. It MUST equal `load_ms + render_ms + save_ms` |

Writing `report.json` is not timed: the report cannot contain its own duration.

### 6.2 The run folder

For each accepted scene, the controller MUST create a new directory under `runs/` at the root of its project. It MUST NOT write in the scene folder, which is read-only.

The directory name is `started_at` in UTC, as `YYYYMMDDTHHMMSSZ`, for example `runs/20261208T140000Z/`. If that directory already exists, the controller MUST append `-2`, then `-3`, and so on.

| File | When |
|---|---|
| `image.png` | Only when the run is complete |
| `report.json` | Always, including a stopped run |

`image.png` is an 8-bit RGB PNG, without an alpha channel, of the scene's width and height. Its pixels are the bytes of the kept results, as part 02 produced them and part 04 carried them. The controller MUST NOT change a byte, and MUST NOT apply gamma.

A controller SHOULD write each file under a temporary name in the same directory, then rename it, so that nobody reads a half-written file.

### 6.3 Standard output

During the render, the controller MUST show who is connected and how far the render is. At the end, it MUST show a summary (requirement 6). It SHOULD do so with the lines below, in UTF-8, one line per event. It MAY print other lines, as long as they don't start with one of these words.

| Line | When |
|---|---|
| `join <id> <group> <login>` | The controller has sent `welcome` (part 03) |
| `left <id> <reason>` | The worker's connection is closed. `<reason>` is its `left_reason` (section 6.4.3) |
| `progress <kept>/<tasks>` | A task gets its kept attempt. `<kept>` is how many tasks are kept so far, `<tasks>` how many the render has |
| `summary ...` | Three lines, once `report.json` is on disk. The values are those of the report |
| `error scene <reason>` | Part 01 refused the scene. There is no run folder (section 6.1) |

`<id>` is the id the controller sent in `welcome`. The controller chooses it, so it MUST NOT contain a space. `<group>` and `<login>` are written as JSON strings, with their quotes: part 03 allows any non-empty string, so a name may contain a space.

The three `summary` lines:

```text
summary status=<status> duration_ms=<n> load_ms=<n> render_ms=<n> save_ms=<n>
summary workers=<n> tasks=<n> attempts=<n> kept=<n> rejected=<n> failed=<n> lost=<n> late=<n> cancelled=<n>
summary folder=<folder>
```

`<folder>` is the run folder, relative to the project root, with `/` as the separator.

Example: Alice and Bob join, Bob's connection drops, Alice renders both tiles.

```text
join w-0001 "rayban" "alice"
join w-0002 "rayban" "bob"
progress 1/2
left w-0002 disconnect
progress 2/2
left w-0001 done
summary status=success duration_ms=8000 load_ms=400 render_ms=7000 save_ms=600
summary workers=2 tasks=2 attempts=3 kept=2 rejected=0 failed=0 lost=1 late=0 cancelled=0
summary folder=runs/20261208T140000Z
```

### 6.4 The report, `report.json`

`report.json` is one JSON object, in UTF-8, without a byte-order mark. A controller SHOULD indent it with two spaces. The schema is [`06-run-report.schema.json`](06-run-report.schema.json).

A controller MUST write every required field of this section, and MUST NOT write a field this section doesn't define. A reader MUST ignore a field it doesn't know.

The report has five parts, each in the subsections below:

| Field | Answers |
|---|---|
| top level | Did the render work, and how long did it take? |
| `scene` | What was rendered? |
| `workers` | Who took part, and how did each one leave? |
| `tasks` | How was the image cut? |
| `tasks[].attempts` | What happened each time a task was sent? |
| `totals` | The counts, so that nobody has to add them up |

#### 6.4.1 Top level

The run as a whole: whether it worked, and where the time went. In the example, `{ ... }` stands for the objects of the next subsections.

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | string | MUST be `"1.0"` |
| `status` | string | `success` when the run is complete, `failed` when it was stopped (section 6.1) |
| `started_at` | string | UTC, `YYYY-MM-DDTHH:MM:SSZ`, whole seconds. The same instant as the folder name |
| `load_ms`, `render_ms`, `save_ms`, `duration_ms` | integer | The phases of section 6.1 |
| `git_commit` | string | Optional. The full commit of the controller that wrote the report |
| `build` | string | Optional. `debug` or `release` |

A controller SHOULD write `git_commit` and `build` when it knows them, and MAY leave them out.

```json
{
  "schema_version": "1.0",
  "status": "success",
  "started_at": "2026-12-08T14:00:00Z",
  "load_ms": 400,
  "render_ms": 7000,
  "save_ms": 600,
  "duration_ms": 8000,
  "build": "release",
  "scene": { ... },
  "workers": [ ... ],
  "tasks": [ ... ],
  "totals": { ... }
}
```

`status` says only whether the image is complete. What went wrong on the way is in `totals`: a `success` run may have lost workers.

#### 6.4.2 `scene`

Which scene was rendered, so that two reports can be shown to be about the same input.

| Field | Type | Meaning |
|---|---|---|
| `file` | string | The path given to the controller in `SCENE=`, with `/` as the separator |
| `sha256` | string | The SHA-256 of the scene file's raw bytes, as 64 lowercase hex digits |
| `width`, `height` | integer | The image size in pixels, from the scene |
| `files` | array | Each distinct `obj` string the scene names, once. Empty when the scene has no mesh |
| `files[].path` | string | The `obj` string from the scene, character for character, as in part 04's `scene` message |
| `files[].sha256` | string | The SHA-256 of that file's raw bytes |

The controller MUST hash the bytes as read from disk, not a re-serialised JSON. `files` lists what the scene names, even when no worker ever received it.

```json
"scene": {
  "file": "scenes/set-1/set.json",
  "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "width": 128,
  "height": 64,
  "files": [
    { "path": "models/monkey.obj", "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }
  ]
}
```

These hashes are placeholders: `sha256` is the SHA-256 of the three bytes `abc`, and the hash of `monkey.obj` is the SHA-256 of an empty file. A real report hashes the real files.

#### 6.4.3 `workers`

Who took part. One entry per connection the controller sent `welcome` to, in the order of `joined_ms`. A connection refused at `hello` is not a worker and is not listed.

A worker that connects again is a new entry, with a new id, even with the same login: part 03 makes it a new connection. The controller MUST NOT record a network address: every worker arrives through the client's gateway, and requirement 1 forbids relying on it.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The id sent in `welcome`. The same string as in the `join` line |
| `group`, `login` | string | From `hello`, unchanged |
| `joined_ms` | integer | When the controller sent `welcome` |
| `left_ms` | integer | When the connection was closed |
| `left_reason` | string | Why it was closed, below |
| `kept_count` | integer | How many of this worker's attempts are `kept`: its share of the image |

| `left_reason` | The connection was closed because |
|---|---|
| `done` | The run was complete. The controller sent `done` (part 04) and closed it |
| `disconnect` | The worker or the network closed it |
| `timeout` | Part 05 declared the worker lost and the controller closed it |
| `error` | The worker broke the protocol (part 03, rule 2 or 8) and the controller closed it |
| `stopped` | The controller was stopped (section 6.1) |

Before it writes the report, the controller MUST close every connection still open. Each one is recorded as `done` in a complete run, and `stopped` in a stopped one. Every worker therefore has a `left_ms`.

```json
"workers": [
  { "id": "w-0001", "group": "rayban", "login": "alice", "joined_ms": 450, "left_ms": 7410, "left_reason": "done", "kept_count": 2 },
  { "id": "w-0002", "group": "rayban", "login": "bob", "joined_ms": 500, "left_ms": 5000, "left_reason": "disconnect", "kept_count": 0 }
]
```

#### 6.4.4 `tasks`

How the image was cut. One entry per rectangle of the render, sorted by `y`, then by `x`.

| Field | Type | Meaning |
|---|---|---|
| `id`, `x`, `y`, `width`, `height` | | Copied from the `task` message of part 04. Pixel (0, 0) is the top left |
| `attempts` | array | Every time this task was sent, in section 6.4.5. Empty if it was never sent |

`attempts` MAY be empty only in a stopped run: every task of a complete run was sent at least once.

```json
"tasks": [
  { "id": "t-0001", "x": 0, "y": 0, "width": 64, "height": 64, "attempts": [ ... ] },
  { "id": "t-0002", "x": 64, "y": 0, "width": 64, "height": 64, "attempts": [ ... ] }
]
```

#### 6.4.5 `attempts`

What happened each time a task was sent. Part 04 sends the same `id` again when a task goes to another worker, so one task may have several attempts. They are sorted by `sent_ms`.

| Field | Type | Meaning |
|---|---|---|
| `worker_id` | string | The worker the `task` was sent to |
| `sent_ms` | integer | When the controller sent the `task` |
| `ended_ms` | integer | When the controller decided the outcome. At least `sent_ms` |
| `outcome` | string | What became of the attempt, below |
| `last_message_ms` | integer | Only for `lost`: when the last complete message from that worker arrived |

Each attempt has exactly one outcome:

| `outcome` | What happened | `ended_ms` |
|---|---|---|
| `kept` | The first result for this task that passes part 04's format checks and part 07's comparison. Its pixels are in the image | The result arrived |
| `rejected` | A result arrived before the task was kept, and failed those checks. Its pixels are dropped | The result arrived |
| `failed` | The worker answered `task-error` (part 04), for example `busy` | The `task-error` arrived |
| `lost` | The worker's connection closed, or part 05 declared it lost, with no answer for this task | The controller saw the loss |
| `late` | A result arrived after the task was already kept. The controller doesn't check it | The result arrived |
| `cancelled` | The run ended while the attempt was still open: the task was kept by another worker, or the controller was stopped | The run ended |

A task has at most one `kept` attempt. In a complete run, every task has exactly one.

The outcome says what happened to this attempt. What the controller did next is not a separate field: it is the next attempt of the same task. A `lost` attempt followed by another attempt was sent again. A `lost` attempt with no later attempt, in a task that was kept, was covered by another worker already on it.

`last_message_ms` is there for requirement 5. The client can check that the task went out again in time: the next attempt's `sent_ms` minus `last_message_ms`. It MUST be present when `outcome` is `lost`, and absent otherwise.

Bob is lost, and the task is sent again to Alice:

```json
"attempts": [
  { "worker_id": "w-0002", "sent_ms": 650, "ended_ms": 5000, "outcome": "lost", "last_message_ms": 640 },
  { "worker_id": "w-0001", "sent_ms": 5010, "ended_ms": 7400, "outcome": "kept" }
]
```

Bob's last message is his `ready`, at 640. The task goes out again 4370 ms later.

Near the end, a slow task is also sent to Bob. It is the last task of the render. Alice finishes first. Bob is still rendering when the image is complete:

```json
"attempts": [
  { "worker_id": "w-0001", "sent_ms": 600, "ended_ms": 9000, "outcome": "kept" },
  { "worker_id": "w-0002", "sent_ms": 8000, "ended_ms": 9000, "outcome": "cancelled" }
]
```

Had Bob's result arrived at 9500, after the render, the controller would not see it. Had it arrived at 8800, before Alice's, Bob's attempt would be `kept`, the run would end at 8800, and Alice's would be `cancelled`. If other tasks were still running, Alice's result at 9000 would arrive after the task is kept and before the run ends, so it would be `late`. A `late` attempt is one whose result arrives after the task is kept and before the run ends.

#### 6.4.6 `totals`

The counts of the report, so that a reader can see at a glance how the render went. Every value MUST equal what the arrays above contain.

| Field | Meaning |
|---|---|
| `workers` | The number of entries in `workers` |
| `tasks` | The number of entries in `tasks` |
| `attempts` | The number of attempts, over every task |
| `kept`, `rejected`, `failed`, `lost`, `late`, `cancelled` | How many attempts have that outcome. Their sum is `attempts` |

```json
"totals": { "workers": 2, "tasks": 2, "attempts": 3, "kept": 2, "rejected": 0, "failed": 0, "lost": 1, "late": 0, "cancelled": 0 }
```

## Examples

The full report of the run printed in section 6.3. The image is 128 by 64, cut into two tasks. Bob receives the right tile and his connection drops. Alice renders the left tile, then the right one. The run is complete, so `status` is `success`, even though an attempt was lost.

```json
{
  "schema_version": "1.0",
  "status": "success",
  "started_at": "2026-12-08T14:00:00Z",
  "load_ms": 400,
  "render_ms": 7000,
  "save_ms": 600,
  "duration_ms": 8000,
  "scene": {
    "file": "scenes/two-tiles.json",
    "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "width": 128,
    "height": 64,
    "files": []
  },
  "workers": [
    {
      "id": "w-0001",
      "group": "rayban",
      "login": "alice",
      "joined_ms": 450,
      "left_ms": 7410,
      "left_reason": "done",
      "kept_count": 2
    },
    {
      "id": "w-0002",
      "group": "rayban",
      "login": "bob",
      "joined_ms": 500,
      "left_ms": 5000,
      "left_reason": "disconnect",
      "kept_count": 0
    }
  ],
  "tasks": [
    {
      "id": "t-0001",
      "x": 0,
      "y": 0,
      "width": 64,
      "height": 64,
      "attempts": [
        { "worker_id": "w-0001", "sent_ms": 600, "ended_ms": 3000, "outcome": "kept" }
      ]
    },
    {
      "id": "t-0002",
      "x": 64,
      "y": 0,
      "width": 64,
      "height": 64,
      "attempts": [
        { "worker_id": "w-0002", "sent_ms": 650, "ended_ms": 5000, "outcome": "lost", "last_message_ms": 640 },
        { "worker_id": "w-0001", "sent_ms": 5010, "ended_ms": 7400, "outcome": "kept" }
      ]
    }
  ],
  "totals": {
    "workers": 2,
    "tasks": 2,
    "attempts": 3,
    "kept": 2,
    "rejected": 0,
    "failed": 0,
    "lost": 1,
    "late": 0,
    "cancelled": 0
  }
}
```

The times add up: loading ends at 400, the last task is kept at 7400, so `render_ms` is 7000, and the image is written at 8000. Bob's task goes out again 4370 ms after his last message, within the 30 seconds of requirement 5.

The folder is `runs/20261208T140000Z/`, with `image.png` and `report.json`. `scene.sha256` here is the SHA-256 of the three bytes `abc`. A real report hashes the scene file.

## Rationale

**Two outputs.** Requirement 6 asks the controller to show a person what is happening. Requirement 7 asks for a record that can be checked afterwards. The lines are for the first, the report for the second. The line format is a SHOULD because a person reads it. The report is a MUST because a program reads it. Names are printed as JSON strings, so a space in `group` or `login`, which part 03 allows, doesn't break a line.

**One clock.** The studio's machines aren't synchronised, so a worker's time can't be compared with the controller's. Milliseconds since one UTC instant are short, and need no date on every field. `duration_ms` is split into three phases that add up, so that two groups compare the render and not the disk.

**The folder name** is `started_at` without colons, because `:` is not allowed in a Windows file name. Naming it after the scene would make two runs of the same scene overwrite each other.

**When a run fails.** Requirement 5 says the render finishes as long as a worker is there, and requirement 4 says workers come back. A timeout with no worker would end renders that could still finish. So a run fails only when someone stops the controller, or when part 03 forbids it to start. Both can be tested.

**One outcome, no `action`.** An earlier draft had an `action` next to each `outcome`. It could be wrong: a lost attempt with no later attempt was marked `aborted`, even when another worker already had the task and finished it. What the controller did next is already in the report, as the next attempt, so a second field would only repeat it, or contradict it. Flamenco, Blender's render farm manager, also gives a task one status.

**Six outcomes.** Each one is a different case of parts 04 and 05: a good result, a bad result, a refusal, a silence, a result after the fact, and an attempt the run no longer needed. Without `cancelled`, an attempt still open at the end has no outcome. Without `rejected`, a result that fails part 07 would look kept or lost.

**No `partial` status.** An earlier draft had `partial` for a complete image with a failed attempt. A slow task sent twice near the end made a clean run `partial`. Whether the image is complete is one question. What went wrong is another, and `totals` answers it.

**`last_message_ms`.** The 30 seconds of requirement 5 start when the worker goes silent, not when the controller notices it. Without this field, the report can't show the deadline was met.

**A worker is its group and login, never its address.** Every worker reaches the controller through the gateway (requirement 1). A reconnect is a new connection, so it is a new entry.

**SHA-256 of the raw bytes.** Two controllers given the same file record the same hash. A hash of re-parsed JSON would depend on each group's JSON library.

Alternatives considered:

- One JSON object per line instead of one `report.json`. Harder for the client to open, and the `summary` lines already give the short form.
- An ISO 8601 time on every event. Every field would repeat the date, and a second clock would creep in.
- Putting the pixel encoding in this part. Part 02 decides the bytes and part 04 carries them. This part only packs them into `image.png`.
