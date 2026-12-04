# The client's gateway

In the studio, every worker reaches the controller through this gateway, which records who rendered what. On evaluation day, it sits between your workers and every group's controller.

- **Each worker connects to a port of its own** on the gateway, and the gateway relays its bytes to the controller, unchanged, and the controller's bytes back.
- **It never reads them.** It works with any protocol over TCP, as long as workers connect to the address they're given, and to nothing else: see requirement 1 in [`rfc/00-overview.md`](../../rfc/00-overview.md).
- **A worker that arrives before the controller waits at the gateway**, connected. What it sends is delivered once a controller is there.
- **It can break a worker's connection on purpose**, as machines do:

| Command | What the gateway does | What the controller sees |
|---|---|---|
| `crash <port> [seconds]` | Closes the port's connections, and refuses new ones until the end | The connection closes. Then the worker comes back, on a new connection |
| `freeze <port> [seconds]` | Lets nothing through, either way, and leaves the connections open. At the end, lets through everything that waited | Silence, then everything at once, late, on the same connection |
| `cut <port> [seconds]` | Lets nothing through, either way. At the end, closes the worker's side, and leaves the controller's side open and silent | Silence for ever on the old connection. Then the worker, on a new one |

60 seconds by default.

## Try your controller behind it

On one laptop: your controller, the gateway, and a few workers.

1. **Your controller**, in your project's dev container, with its port published to your laptop:

   ```sh
   make controller SCENE=<file> PORT=24600
   ```

2. **The gateway**, in a terminal on your laptop, from this folder, with [Node](https://nodejs.org/) 24 or later:

   ```sh
   node gateway.ts --controller localhost:24600 --ports 24601-24604
   ```

   Or with Docker, without installing Node:

   ```sh
   docker run --rm -it -v "$PWD":/gateway -w /gateway -p 24601-24604:24601-24604 node:24 node gateway.ts --controller host.docker.internal:24600 --ports 24601-24604
   ```

3. **Workers**, each with a port of its own. From a dev container, the laptop is `host.docker.internal`:

   ```sh
   make worker CONTROLLER=host.docker.internal:24601 GROUP=rayban LOGIN=alice
   make worker CONTROLLER=host.docker.internal:24602 GROUP=rayban LOGIN=bob
   ```

4. **Break things**, at the gateway's prompt, during a render: `crash 24601`, `freeze 24602 30`, `cut 24603`. `status` shows every port, and `help` the commands.

`--record <folder>` keeps everything that goes through: `events.ndjson`, one event per line with its time, and the bytes of each connection in `links/`.
