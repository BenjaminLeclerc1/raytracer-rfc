# 6. Run report

Status: Draft

## Questions this part must answer

- What does the controller print during the render, and at the end?
- What is in a run folder, and how are its files named?
- The report's format, field by field: the render, the workers (who, when they joined and left, and why), every task and every attempt (which worker, when sent, when returned or lost, what became of the result), the failures and what was done, the totals.
- Times: which clock, which unit, which format?

## Specification

The controller's clock is the only clock. A worker's clock MUST NOT appear in the report or in the lines below. `started_at` is the absolute time. Every other time is a whole number of milliseconds since `started_at`, and it MUST be at least 0.

`started_at` is the moment the controller has opened the scene file and accepted it under part 01. A file that part 01 refuses MUST NOT create a run folder. The controller MUST print one line `error scene <reason>` and exit with a non-zero status.

### 6.1 What the controller prints

Lines go to standard output, in UTF-8, one record per line. `group` and `login` are the strings from the worker's `hello` (part 03). They MUST NOT contain a space or a newline.

During the render the controller MUST print:

- `join <worker_id> <group> <login>` when it accepts a worker;
- `left <worker_id> <reason>` when that worker leaves, with the same `reason` as `left_reason` below;
- `progress <kept>/<tasks>` each time it keeps a result. `<kept>` is how many tasks already have a kept attempt. `<tasks>` is how many tasks this render has.

After both files of section 6.2 are on disk, or after `report.json` is on disk when there is no image, the controller MUST print these three lines:

```text
summary status=<status> duration_ms=<duration_ms> load_ms=<load_ms> render_ms=<render_ms> save_ms=<save_ms>
summary workers=<workers> tasks=<tasks> kept=<kept> lost=<lost> ignored_late=<ignored_late> failed=<failed>
summary folder=<folder>
```

The numbers are the totals of section 6.4. `<folder>` is the run folder, relative to the project root, with `/` as the separator.

### 6.2 The run folder

For each accepted scene the controller MUST create a new directory under `runs/` at the root of its project. The scene folder is read-only, so the run MUST NOT be written there.

The directory name is `started_at` in UTC, packed as `YYYYMMDDTHHMMSSZ`. The colon of an ISO 8601 name is not allowed in a Windows file name. If that directory already exists, the controller MUST append `-2`, then `-3`, and so on.

A finished run contains:

| File | When |
|---|---|
| `image.png` | The status is `success` or `partial` |
| `report.json` | Always, including a failed run |

`image.png` is an 8-bit RGB PNG, without an alpha channel, of the scene's width and height. Its pixels are the kept results, already converted to bytes by part 02. The controller MUST NOT apply gamma, and MUST NOT change a byte while packing the rectangles. A failed run MUST NOT write `image.png`.

`report.json` is one JSON object, UTF-8, without a byte-order mark. A controller SHOULD write it with two-space indentation. A controller SHOULD write each file under a temporary name in the same directory and rename it into place, so a reader never sees a half-written file.

### 6.3 Times

| Field | Meaning |
|---|---|
| `started_at` | UTC, `YYYY-MM-DDTHH:MM:SSZ`, whole seconds. The same instant as the folder name. |
| `load_ms` | From `started_at` until the scene and its OBJ bytes are in memory and the controller can hand out a task. |
| `render_ms` | From the end of loading until the last task is kept, or until the controller gives up. |
| `save_ms` | The time spent writing `image.png`. `0` when there is no image. |
| `duration_ms` | `load_ms + render_ms + save_ms`. It ends when `image.png` has been written, or when the controller gives up. |

### 6.4 The report

`schema_version` MUST be `"1.0"`. A controller MUST emit only the fields this section defines. A consumer MUST ignore a field it does not know. The schema is [`06-run-report.schema.json`](06-run-report.schema.json).

`status` is:

| Status | Meaning |
|---|---|
| `success` | Every task has exactly one attempt, and that attempt is `kept`. `image.png` exists. |
| `partial` | Every task has exactly one `kept` attempt, and at least one other attempt is not `kept`. `image.png` exists. |
| `failed` | At least one task has no `kept` attempt. `image.png` does not exist. |

`scene.file` is the path given to the controller, with `/` as the separator. `scene.sha256` is the SHA-256 of that file's raw bytes, as 64 lowercase hex digits. The controller MUST NOT hash a re-serialised JSON. `scene.width` and `scene.height` are the image size in pixels, taken from the scene.

`scene.files` lists every OBJ the controller sent, one object per file: `path` is the `obj` string from the scene, character for character, and `sha256` is the SHA-256 of those raw bytes. A scene with no mesh has an empty array.

Each worker is one row. A worker that connects again is a new row, even with the same login. The controller MUST NOT record an address: workers are reached through the client's gateway, and requirement 1 forbids relying on a worker's address.

| Field | Meaning |
|---|---|
| `id` | Unique in this report. The same string as in the printed `join` line. |
| `group`, `login` | From `hello`. |
| `joined_ms` | When the controller accepted the worker. |
| `left_ms` | When the worker left. |
| `left_reason` | `done` after this render ended normally for that worker. `disconnect` when the connection closed without a decision to drop it. `timeout` when part 05 declares the worker lost because nothing arrived. `error` when the controller closes the connection after a protocol `error`. |
| `kept_count` | How many of this worker's attempts have outcome `kept`. |

The controller MUST send `done` and record `left_reason` `done` for every worker still connected when the image is complete, and it MUST do this before it writes the report. A worker already recorded as `disconnect`, `timeout` or `error` stays as it was.

`tasks` is every rectangle of this render, ordered by `y`, then by `x`. `id`, `x`, `y`, `width` and `height` are copied from the `task` message (part 04). `x` and `y` are the column and the row of the top-left pixel. Pixel `(0, 0)` is the top left.

Each attempt is one sending of that rectangle. Attempts are ordered by `sent_ms`. Part 05 reuses the task id for a second worker, so two attempts share one `id` and are two objects in `attempts`.

| Field | Meaning |
|---|---|
| `worker_id` | The worker this attempt was sent to. |
| `sent_ms` | When the controller sent the `task`. |
| `ended_ms` | When the outcome was decided. It MUST be at least `sent_ms`. |
| `outcome` | `kept`, `ignored_late`, `lost` or `failed`. |
| `action` | What the controller did, as in the table below. |

| Outcome | What happened | `action` |
|---|---|---|
| `kept` | The first result that matched the task. Its pixels are in the image. | `used` |
| `ignored_late` | A result for this task that arrived after one was already kept. | `ignored` |
| `lost` | The worker went away with no result. | `reassigned` if a later attempt exists, otherwise `aborted` |
| `failed` | The worker sent `task-error` and no pixels. | `reassigned` if a later attempt exists, otherwise `aborted` |

A task MUST have at most one `kept` attempt. On `success` or `partial`, it MUST have exactly one.

`totals` counts the rows:

| Field | Meaning |
|---|---|
| `workers` | The number of worker rows. |
| `tasks` | The number of tasks. |
| `attempts` | The number of attempts. |
| `kept`, `ignored_late`, `lost`, `failed` | How many attempts have that outcome. |

Two fields are optional. A controller SHOULD include them when it knows them, and MAY omit them:

| Field | Meaning |
|---|---|
| `git_commit` | The full commit of the controller that produced the report. |
| `build` | `debug` or `release`. |

### 6.5 Example

A one-tile render. Alice's result is kept. Bob was given the same tile and answered late, so his result is ignored. The image exists, and the status is `partial`.

```json
{
  "schema_version": "1.0",
  "status": "partial",
  "started_at": "2026-12-08T14:00:00Z",
  "duration_ms": 12000,
  "load_ms": 400,
  "render_ms": 11000,
  "save_ms": 600,
  "scene": {
    "file": "scenes/one.json",
    "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "width": 64,
    "height": 64,
    "files": []
  },
  "workers": [
    {
      "id": "w-0001",
      "group": "rayban",
      "login": "alice",
      "joined_ms": 100,
      "left_ms": 11900,
      "left_reason": "done",
      "kept_count": 1
    },
    {
      "id": "w-0002",
      "group": "rayban",
      "login": "bob",
      "joined_ms": 200,
      "left_ms": 11900,
      "left_reason": "done",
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
        {
          "worker_id": "w-0001",
          "sent_ms": 500,
          "ended_ms": 4000,
          "outcome": "kept",
          "action": "used"
        },
        {
          "worker_id": "w-0002",
          "sent_ms": 4500,
          "ended_ms": 7000,
          "outcome": "ignored_late",
          "action": "ignored"
        }
      ]
    }
  ],
  "totals": {
    "workers": 2,
    "tasks": 1,
    "attempts": 2,
    "kept": 1,
    "ignored_late": 1,
    "lost": 0,
    "failed": 0
  }
}
```

The folder is `runs/20261208T140000Z/`. It contains `image.png` and `report.json`.

The printed lines include:

```text
join w-0001 rayban alice
join w-0002 rayban bob
progress 1/1
left w-0001 done
left w-0002 done
summary status=partial duration_ms=12000 load_ms=400 render_ms=11000 save_ms=600
summary workers=2 tasks=1 kept=1 lost=0 ignored_late=1 failed=0
summary folder=runs/20261208T140000Z
```

`scene.sha256` in the example is the SHA-256 of the three bytes `abc`. A real report hashes the scene file.

## Rationale

The client asks for two different things: a picture of the render while it runs (requirement 6) and a file that can be compared afterwards (requirement 7). The three printed lines are the picture. `report.json` is the file. Printing the whole JSON as well would say the same thing twice.

The folder name is the UTC time of `started_at` without colons. An ISO 8601 name such as `2026-12-08T14:00:00Z` is not a legal Windows directory name. A counter suffix covers two renders that start in the same second.

All times use the controller's clock, as milliseconds since one UTC instant. A timestamp taken on a worker's laptop would not be comparable: the studio's machines are not synchronised. Splitting `duration_ms` into `load_ms`, `render_ms` and `save_ms`, and requiring that they sum, means two groups compare the render and not the disk.

A worker is its group and its login. Recording an address would be wrong: requirement 1 says the controller never relies on a worker's address, and in the studio every worker arrives through the gateway. A reconnect is a new row because part 05 treats a returning worker as a new worker. `kept_count` is how the work was shared, without making a reader add up the attempts.

An attempt, not a task, is what succeeded or failed. The same task id is sent again after a loss, so the report cannot keep a single outcome per id. `action` says what was done, which requirement 6 asks for at the end of the run. The four outcomes match the cases part 05 already has: the first matching result is kept, a late one is ignored, a silent worker is lost, a `task-error` is a failure.

`success` and `partial` both have a complete image. The split is there so a clean run and a run that recovered from a failure are not counted as the same. `failed` still writes `report.json`, so a run that dies with no worker left leaves a record. `git_commit` and `build` are optional because a controller may not know them, and the client's build does not download anything to find out.

SHA-256 of the raw file bytes, rather than a hash of a re-parsed JSON, means two controllers that were given the same file record the same hash.

Alternatives considered:

- One JSON object per line, instead of a single `report.json`. Harder for the client to open, and the printed summary already gives a short form.
- Timestamps in ISO 8601 on every event. Every field would repeat the date, and two clocks would creep in.
- Naming the folder with the scene's name. Two runs of the same scene would overwrite each other.
- Putting the pixels' encoding in this part. Part 02 already decides the bytes, and part 04 already carries them. This part only packs the kept bytes into `image.png`.
