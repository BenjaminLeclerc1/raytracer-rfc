/**
 * The client's gateway: a relay between workers and a controller, which can
 * break a worker's connection on purpose.
 *
 * Each worker connects to a port of its own on the gateway. The gateway
 * forwards its bytes to the controller, unchanged, and the controller's bytes
 * back. It never reads the protocol, so it works with any protocol over TCP,
 * as long as workers connect to the address they were given and to nothing
 * else.
 *
 * A worker that connects while no controller is set waits at the gateway: it
 * stays connected, and what it sends is kept and delivered when a controller
 * is set. Changing the controller closes every connection to the old one.
 *
 * Three failures, on one port, for a number of seconds:
 *
 * - crash: closes the port's connections, and refuses new ones until the end.
 *   The controller sees the connection close, as after Ctrl-C.
 * - freeze: lets nothing through, either way, and leaves every connection
 *   open. At the end, lets through everything that waited, late. As Ctrl-Z,
 *   then fg.
 * - cut: lets nothing through, either way. At the end, closes the worker's
 *   side, so that it reconnects, and leaves the controller's side open and
 *   silent until the controller closes it. As a network that goes away.
 *
 * With Node 24 or later, which runs TypeScript as it is:
 *
 *   node gateway.ts --controller localhost:24600 --ports 24601-24604
 *
 * Then start each worker with its own port as the controller's address, and
 * type `freeze 24602` at the prompt. `help` lists the commands.
 *
 * This file is meant to be given to students as it is: it uses nothing but
 * Node, and says nothing about marks.
 */
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export type FailureKind = 'crash' | 'freeze' | 'cut';
export const FAILURE_KINDS: readonly FailureKind[] = ['crash', 'freeze', 'cut'];

/** `up` goes from the worker to the controller, `down` from the controller to the worker. */
export type Direction = 'up' | 'down';
export type Side = 'worker' | 'controller';
export type Address = { host: string; port: number };

/**
 * Everything the gateway does, as it happens. `t` is milliseconds since
 * 1970, from a clock that never goes back while the gateway runs.
 *
 * - accept: a worker connected to the gateway. `link` numbers the connection.
 * - connect: the gateway connected that link to the controller.
 * - connect-failed: the controller refused it. The gateway tries again every second.
 * - data: `n` bytes went through, and are at `at` in the link's file for that direction.
 * - drop: `n` bytes were thrown away, during a cut.
 * - close: one side of a link closed. `by` is `peer` when that side's own
 *   program closed it first, `gateway` when the gateway did, for `reason`.
 */
export type GatewayEvent =
  | { t: number; type: 'controller'; address: string | null }
  | { t: number; type: 'accept'; link: number; port: number; from: string }
  | { t: number; type: 'refuse'; port: number; from: string; reason: string }
  | { t: number; type: 'connect'; link: number; port: number }
  | { t: number; type: 'connect-failed'; link: number; port: number; error: string }
  | { t: number; type: 'data'; link: number; port: number; dir: Direction; at: number; n: number }
  | { t: number; type: 'drop'; link: number; port: number; dir: Direction; n: number }
  | { t: number; type: 'close'; link: number; port: number; side: Side; by: 'peer' | 'gateway'; reason?: string }
  | { t: number; type: 'failure'; port: number; kind: FailureKind; phase: 'start' | 'end'; seconds: number; early?: boolean };

/** Events added by the program that runs the gateway, such as a note. */
export type OtherEvent = { t: number; type: string; [field: string]: unknown };

export type PortStatus = {
  port: number;
  /** Connections waiting for a controller. */
  waiting: number;
  /** Connections to the controller. */
  open: number;
  failure: { kind: FailureKind; until: number } | null;
  /** Bytes sent up and down since the counters were last reset. */
  up: number;
  down: number;
  /** When bytes last went through, or 0. */
  lastData: number;
};

/** Milliseconds since 1970, to a tenth, from a clock that never goes back. */
export const now = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;

/** `host:port`, or a port alone for localhost. */
export function parseAddress(text: string): Address | null {
  const match = text.trim().match(/^(?:(.+):)?(\d{1,5})$/);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { host: (match[1] ?? 'localhost').replace(/^\[(.*)\]$/, '$1'), port };
}

export const formatAddress = ({ host, port }: Address) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

/** `24601-24604,24610` as a list of ports. */
export function parsePorts(text: string): number[] | null {
  const ports: number[] = [];
  for (const part of text.split(',')) {
    const match = part.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return null;
    const [first, last] = [Number(match[1]), Number(match[2] ?? match[1])];
    if (first < 1 || last > 65535 || last < first || last - first > 1000) return null;
    for (let port = first; port <= last; port++) ports.push(port);
  }
  return ports;
}

// --------------------------------------------------------------------- Links

type Phase = 'waiting' | 'connecting' | 'open' | 'zombie' | 'closed';

/** One worker's connection to the gateway, and the gateway's to the controller. */
class Link {
  readonly id: number;
  readonly port: number;
  readonly from: string;
  readonly worker: net.Socket;
  controller: net.Socket | null = null;
  /**
   * waiting: no controller yet. connecting: the gateway is connecting to it.
   * open: bytes go through. zombie: the worker's side was closed by a cut,
   * and the controller's is left open and silent.
   */
  phase: Phase = 'waiting';
  hold: 'freeze' | 'cut' | null = null;
  readonly queued: Record<Direction, Buffer[]> = { up: [], down: [] };
  queuedBytes = 0;
  /** A side's program closed its end, or reset it, while the link was frozen. */
  readonly pending: Record<Side, 'end' | 'reset' | null> = { worker: null, controller: null };
  /** Why the gateway closed a side, if it did. */
  readonly closing: Partial<Record<Side, string>> = {};
  /** The side's program ended or reset the connection before the gateway closed it. */
  readonly peerFirst: Record<Side, boolean> = { worker: false, controller: false };
  readonly closed: Record<Side, boolean> = { worker: false, controller: false };
  failedToConnect = false;
  retry: NodeJS.Timeout | null = null;

  constructor(id: number, port: number, from: string, worker: net.Socket) {
    this.id = id;
    this.port = port;
    this.from = from;
    this.worker = worker;
  }

  socket(side: Side): net.Socket | null {
    return side === 'worker' ? this.worker : this.controller;
  }
}

const other = (side: Side): Side => (side === 'worker' ? 'controller' : 'worker');
const sourceOf = (dir: Direction): Side => (dir === 'up' ? 'worker' : 'controller');

/** What a waiting or frozen link may keep before the gateway stops reading it. */
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

type Failure = { kind: FailureKind; seconds: number; until: number; timer: NodeJS.Timeout };
type Counters = { up: number; down: number; lastData: number };

// ------------------------------------------------------------------ Recorder

/**
 * Keeps everything that goes through, in a folder: `events.ndjson`, one event
 * per line, and `links/<link>-<up|down>.bin`, the bytes of each link in each
 * direction, as they went through. A `data` event says where its bytes are.
 */
export class Recorder {
  readonly dir: string;
  readonly #events: WriteStream;
  readonly #files = new Map<string, { stream: WriteStream; size: number }>();

  /** The folder must not hold a record already. */
  constructor(dir: string) {
    if (existsSync(path.join(dir, 'events.ndjson'))) throw new Error(`${dir} already holds a record`);
    mkdirSync(path.join(dir, 'links'), { recursive: true });
    this.dir = dir;
    this.#events = createWriteStream(path.join(dir, 'events.ndjson'));
  }

  event(event: GatewayEvent | OtherEvent): void {
    this.#events.write(`${JSON.stringify(event)}\n`);
  }

  /** Writes the bytes, and returns where they start in the link's file. */
  data(link: number, dir: Direction, chunk: Buffer): number {
    const key = `${link}-${dir}`;
    let file = this.#files.get(key);
    if (!file) {
      file = { stream: createWriteStream(path.join(this.dir, 'links', `${key}.bin`)), size: 0 };
      this.#files.set(key, file);
    }
    const at = file.size;
    file.stream.write(chunk);
    file.size += chunk.length;
    return at;
  }

  closeLink(link: number): void {
    for (const dir of ['up', 'down'] as const) {
      const key = `${link}-${dir}`;
      this.#files.get(key)?.stream.end();
      this.#files.delete(key);
    }
  }

  async close(): Promise<void> {
    const streams = [this.#events, ...[...this.#files.values()].map((file) => file.stream)];
    this.#files.clear();
    await Promise.all(streams.map((stream) => new Promise((resolve) => stream.end(resolve))));
  }
}

// ------------------------------------------------------------------- Gateway

export class Gateway extends EventEmitter<{ event: [GatewayEvent | OtherEvent] }> {
  readonly #servers = new Map<number, net.Server>();
  readonly #links = new Map<number, Link>();
  readonly #failures = new Map<number, Failure>();
  readonly #counters = new Map<number, Counters>();
  readonly #retryMs: number;
  #controller: Address | null = null;
  #recorder: Recorder | null = null;
  #nextLink = 1;

  constructor({ retryMs = 1000 }: { retryMs?: number } = {}) {
    super();
    this.#retryMs = retryMs;
  }

  get controller(): Address | null {
    return this.#controller;
  }

  get ports(): number[] {
    return [...this.#servers.keys()].sort((a, b) => a - b);
  }

  /** Starts listening for workers on a port, on every interface unless `host` says otherwise. */
  async listen(port: number, host?: string): Promise<void> {
    if (this.#servers.has(port)) return;
    const server = net.createServer({ allowHalfOpen: true }, (socket) => this.#accept(port, socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.#servers.set(port, server);
    this.#counters.set(port, { up: 0, down: 0, lastData: 0 });
  }

  /**
   * Sets the controller that workers are relayed to, or none. Every
   * connection to the old one is closed, and failures end. Workers waiting
   * at the gateway are connected to the new one.
   */
  setController(address: Address | null): void {
    for (const link of this.#links.values()) {
      if (link.phase !== 'waiting') this.#closeLink(link, 'controller changed');
    }
    for (const port of [...this.#failures.keys()]) this.#recover(port, true);
    this.#controller = address;
    this.#emit({ type: 'controller', address: address ? formatAddress(address) : null });
    if (address) {
      for (const link of this.#links.values()) {
        if (link.phase === 'waiting' && !link.hold) this.#connect(link);
      }
    }
  }

  /** Starts a failure on a port. False if the port is unknown or already failing. */
  fail(port: number, kind: FailureKind, seconds: number): boolean {
    if (!this.#servers.has(port) || this.#failures.has(port) || !(seconds > 0)) return false;
    const timer = setTimeout(() => this.#recover(port, false), seconds * 1000);
    this.#failures.set(port, { kind, seconds, until: now() + seconds * 1000, timer });
    this.#emit({ type: 'failure', port, kind, phase: 'start', seconds });

    for (const link of this.#linksOn(port)) {
      if (kind === 'crash') {
        this.#closeLink(link, 'crash');
      } else {
        link.hold = kind;
        link.worker.pause();
        link.controller?.pause();
        if (kind === 'cut') this.#dropQueued(link);
      }
    }
    return true;
  }

  /** Ends every failure at once, as if its time were up. */
  recoverAll(): void {
    for (const port of [...this.#failures.keys()]) this.#recover(port, true);
  }

  status(): PortStatus[] {
    return this.ports.map((port) => {
      const links = this.#linksOn(port);
      const failure = this.#failures.get(port);
      return {
        port,
        waiting: links.filter((link) => link.phase === 'waiting').length,
        open: links.filter((link) => link.phase === 'open' || link.phase === 'connecting').length,
        failure: failure ? { kind: failure.kind, until: failure.until } : null,
        ...this.#counters.get(port)!,
      };
    });
  }

  /** Resolves once every connection to a controller has closed, or after `ms`: so that a record keeps their closes. */
  async settled(ms = 1000): Promise<void> {
    const deadline = Date.now() + ms;
    while ([...this.#links.values()].some((link) => link.phase !== 'waiting') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  resetCounters(): void {
    for (const counters of this.#counters.values()) Object.assign(counters, { up: 0, down: 0, lastData: 0 });
  }

  /** Records from now on into a new folder, or stops recording. */
  async record(dir: string | null): Promise<void> {
    const previous = this.#recorder;
    this.#recorder = dir ? new Recorder(dir) : null;
    await previous?.close();
  }

  /** Adds an event of the caller's to the stream and the record. */
  note(type: string, fields: Record<string, unknown> = {}): void {
    this.#emit({ type, ...fields });
  }

  async close(): Promise<void> {
    for (const port of [...this.#failures.keys()]) clearTimeout(this.#failures.get(port)!.timer);
    this.#failures.clear();
    for (const link of [...this.#links.values()]) this.#closeLink(link, 'gateway stopped');
    await Promise.all([...this.#servers.values()].map((server) => new Promise((resolve) => server.close(resolve))));
    this.#servers.clear();
    await this.record(null);
  }

  // ---------------------------------------------------------------- Inside

  #emit(event: Omit<GatewayEvent, 't'> | Omit<OtherEvent, 't'>): void {
    const stamped = { t: now(), ...event } as GatewayEvent | OtherEvent;
    this.#recorder?.event(stamped);
    this.emit('event', stamped);
  }

  #linksOn(port: number): Link[] {
    return [...this.#links.values()].filter((link) => link.port === port);
  }

  #accept(port: number, worker: net.Socket): void {
    const from = `${worker.remoteAddress ?? '?'}:${worker.remotePort ?? '?'}`;
    const failure = this.#failures.get(port);
    if (failure?.kind === 'crash') {
      worker.on('error', () => {});
      worker.destroy();
      this.#emit({ type: 'refuse', port, from, reason: 'crash' });
      return;
    }

    const link = new Link(this.#nextLink++, port, from, worker);
    this.#links.set(link.id, link);
    worker.setNoDelay(true);
    this.#watch(link, 'worker');
    worker.on('close', () => this.#closed(link, 'worker'));
    this.#emit({ type: 'accept', link: link.id, port, from });

    if (failure) {
      link.hold = failure.kind;
      worker.pause();
    } else if (this.#controller) {
      this.#connect(link);
    }
  }

  /** Listens to one side's socket for its bytes, its end and its close. */
  #watch(link: Link, side: Side): void {
    const socket = link.socket(side)!;
    const dir: Direction = side === 'worker' ? 'up' : 'down';
    socket.on('data', (chunk: Buffer) => this.#received(link, dir, chunk));
    socket.on('end', () => this.#ended(link, side));
    socket.on('error', () => {
      if (!link.closing[side]) link.peerFirst[side] = true;
    });
  }

  #connect(link: Link): void {
    const address = this.#controller!;
    link.phase = 'connecting';
    const controller = net.connect({ host: address.host, port: address.port, allowHalfOpen: true });
    link.controller = controller;
    controller.setNoDelay(true);
    let failed = '';
    controller.on('error', (error: NodeJS.ErrnoException) => {
      failed = error.code ?? error.message;
    });
    controller.once('connect', () => {
      if (link.phase !== 'connecting') return;
      link.phase = 'open';
      this.#watch(link, 'controller');
      controller.removeAllListeners('close');
      controller.on('close', () => this.#closed(link, 'controller'));
      this.#emit({ type: 'connect', link: link.id, port: link.port });
      if (link.hold) {
        controller.pause();
      } else {
        this.#flush(link);
      }
    });
    controller.on('close', () => {
      // Only before it connected: the controller isn't there yet. Wait for it.
      if (link.phase !== 'connecting') return;
      link.controller = null;
      link.phase = 'waiting';
      if (!link.failedToConnect) {
        link.failedToConnect = true;
        this.#emit({ type: 'connect-failed', link: link.id, port: link.port, error: failed || 'closed' });
      }
      link.retry = setTimeout(() => {
        link.retry = null;
        if (link.phase === 'waiting' && !link.hold && this.#controller) this.#connect(link);
      }, this.#retryMs);
    });
  }

  #received(link: Link, dir: Direction, chunk: Buffer): void {
    if (link.hold === 'cut' || link.phase === 'zombie' || link.phase === 'closed') {
      this.#emit({ type: 'drop', link: link.id, port: link.port, dir, n: chunk.length });
    } else if (link.hold === 'freeze' || link.phase !== 'open') {
      link.queued[dir].push(chunk);
      link.queuedBytes += chunk.length;
      if (link.queuedBytes > MAX_QUEUED_BYTES) link.socket(sourceOf(dir))?.pause();
    } else {
      this.#pass(link, dir, chunk);
    }
  }

  #pass(link: Link, dir: Direction, chunk: Buffer): void {
    const from = link.socket(sourceOf(dir))!;
    const to = link.socket(other(sourceOf(dir)))!;
    const at = this.#recorder?.data(link.id, dir, chunk) ?? 0;
    const counters = this.#counters.get(link.port)!;
    counters[dir] += chunk.length;
    counters.lastData = now();
    this.#emit({ type: 'data', link: link.id, port: link.port, dir, at, n: chunk.length });
    if (!to.write(chunk)) {
      from.pause();
      to.once('drain', () => {
        if (link.phase === 'open' && !link.hold) from.resume();
      });
    }
  }

  /** Lets through what waited, then what a side did meanwhile, then reads again. */
  #flush(link: Link): void {
    for (const dir of ['up', 'down'] as const) {
      const chunks = link.queued[dir];
      link.queued[dir] = [];
      for (const chunk of chunks) this.#pass(link, dir, chunk);
    }
    link.queuedBytes = 0;
    for (const side of ['worker', 'controller'] as const) {
      const pending = link.pending[side];
      link.pending[side] = null;
      const target = link.socket(other(side))!;
      if (pending === 'reset') this.#closeSide(link, other(side), `${side} reset`);
      else if (pending === 'end' && !target.writableEnded) target.end();
    }
    for (const side of ['worker', 'controller'] as const) {
      const target = link.socket(other(side));
      if (link.phase === 'open' && !link.closed[side] && !target?.writableNeedDrain) link.socket(side)?.resume();
    }
  }

  #dropQueued(link: Link): void {
    for (const dir of ['up', 'down'] as const) {
      const n = link.queued[dir].reduce((sum, chunk) => sum + chunk.length, 0);
      if (n > 0) this.#emit({ type: 'drop', link: link.id, port: link.port, dir, n });
      link.queued[dir] = [];
    }
    link.queuedBytes = 0;
  }

  /** A side's program sent its last byte. */
  #ended(link: Link, side: Side): void {
    if (!link.closing[side]) link.peerFirst[side] = true;
    if (side === 'worker' && link.phase === 'waiting') {
      // It gave up waiting for a controller: forget it, or the controller would get every attempt at once.
      this.#closeLink(link, 'worker left while waiting');
    } else if (link.hold === 'freeze' || link.phase === 'connecting') {
      // Its end follows its bytes, once the controller is there.
      link.pending[side] ??= 'end';
    } else if (link.hold === 'cut' || link.phase === 'zombie') {
      // Lost, as everything else during a cut.
    } else {
      const target = link.socket(other(side));
      if (target && !target.writableEnded) target.end();
    }
  }

  /** A side's socket is closed for good. */
  #closed(link: Link, side: Side): void {
    if (link.closed[side]) return;
    link.closed[side] = true;
    const by = link.peerFirst[side] || !link.closing[side] ? 'peer' : 'gateway';
    const reason = by === 'gateway' ? link.closing[side] : undefined;
    this.#emit({ type: 'close', link: link.id, port: link.port, side, by, ...(reason ? { reason } : {}) });

    const otherSocket = link.socket(other(side));
    const otherOpen = otherSocket && !link.closed[other(side)];
    if (link.phase === 'waiting' || link.phase === 'connecting') {
      this.#closeLink(link, 'worker left while waiting');
    } else if (link.phase === 'zombie') {
      if (side === 'controller') this.#forget(link);
    } else if (!otherOpen) {
      this.#forget(link);
    } else if (link.hold === 'freeze') {
      // The other side hears of it at the end of the freeze, after what waited.
      if (link.pending[side] !== 'end') link.pending[side] = 'reset';
    } else if (link.hold === 'cut') {
      // Nothing gets through a cut, not even a close: the end of the cut deals with it.
    } else {
      // A clean close, once both sides have ended, leaves the other to close by itself.
      // Anything else closes it.
      const bothEnded = link.peerFirst[other(side)] && otherSocket.writableEnded;
      if (!bothEnded) this.#closeSide(link, other(side), `${side} closed`);
    }
  }

  #closeSide(link: Link, side: Side, reason: string): void {
    const socket = link.socket(side);
    if (!socket || link.closed[side]) return;
    link.closing[side] ??= reason;
    socket.destroy();
  }

  #closeLink(link: Link, reason: string): void {
    if (link.retry) clearTimeout(link.retry);
    const wasConnecting = link.phase === 'connecting';
    link.phase = 'closed';
    for (const side of ['worker', 'controller'] as const) {
      // A connection that never reached the controller is no news to anyone.
      if (side === 'controller' && wasConnecting && link.controller) {
        link.controller.removeAllListeners('close');
        link.controller.on('error', () => {});
        link.controller.destroy();
        link.closed.controller = true;
        continue;
      }
      this.#closeSide(link, side, reason);
    }
    // Sockets destroyed now still report their close: forget the link then.
    if (link.closed.worker && (link.closed.controller || !link.controller)) this.#forget(link);
  }

  #forget(link: Link): void {
    link.phase = 'closed';
    this.#links.delete(link.id);
    this.#recorder?.closeLink(link.id);
  }

  #recover(port: number, early: boolean): void {
    const failure = this.#failures.get(port);
    if (!failure) return;
    clearTimeout(failure.timer);
    this.#failures.delete(port);
    this.#emit({ type: 'failure', port, kind: failure.kind, phase: 'end', seconds: failure.seconds, ...(early ? { early } : {}) });

    for (const link of this.#linksOn(port)) {
      if (link.hold !== failure.kind) continue;
      if (failure.kind === 'freeze') {
        link.hold = null;
        if (link.phase === 'open') this.#flush(link);
        else if (link.phase === 'waiting') {
          link.worker.resume();
          if (this.#controller) this.#connect(link);
        } else link.worker.resume();
      } else if (failure.kind === 'cut') {
        link.hold = null;
        if (link.phase === 'open') {
          // The worker reconnects. The controller hears nothing more on this connection.
          link.phase = 'zombie';
          this.#closeSide(link, 'worker', 'cut');
        } else {
          this.#closeLink(link, 'cut');
        }
      }
    }
  }
}

// ----------------------------------------------------------------------- CLI

function clock(t: number): string {
  return new Date(t).toLocaleTimeString('en-GB', { hour12: false }) + `.${String(Math.floor(t % 1000)).padStart(3, '0')}`;
}

/** One line for each event worth seeing in a terminal, or null. */
export function describe(event: GatewayEvent | OtherEvent): string | null {
  const e = event as GatewayEvent;
  switch (e.type) {
    case 'controller':
      return e.address ? `controller is ${e.address}` : 'no controller: workers wait at the gateway';
    case 'accept':
      return `${e.port}  link ${e.link}: a worker connected from ${e.from}`;
    case 'refuse':
      return `${e.port}  refused a connection: ${e.reason}`;
    case 'connect':
      return `${e.port}  link ${e.link}: connected to the controller`;
    case 'connect-failed':
      return `${e.port}  link ${e.link}: the controller isn't answering (${e.error}). Trying again every second`;
    case 'close':
      return `${e.port}  link ${e.link}: ${e.side} side closed by ${e.by === 'peer' ? `the ${e.side}` : `the gateway (${e.reason})`}`;
    case 'failure':
      return e.phase === 'start'
        ? `${e.port}  ${e.kind.toUpperCase()} for ${e.seconds} s`
        : `${e.port}  end of the ${e.kind}${e.early ? ', early' : ''}`;
    default:
      return null;
  }
}

const HELP = `Commands:
  crash <port> [seconds]     close the port's connections, refuse new ones (60 s by default)
  freeze <port> [seconds]    let nothing through, then everything, late
  cut <port> [seconds]       let nothing through, then close the worker's side
  controller <host:port>     relay to another controller, or "controller none"
  status                     every port: connections, failure, bytes
  quiet / verbose            hide or show connections and closes
  quit`;

export function statusTable(statuses: PortStatus[], label: (port: number) => string = String): string {
  const at = now();
  return statuses
    .map((s) => {
      const state = s.failure
        ? `${s.failure.kind} ${Math.ceil((s.failure.until - at) / 1000)} s`
        : s.open > 0
          ? 'connected'
          : s.waiting > 0
            ? 'waiting'
            : '-';
      const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)} KB`;
      return `${label(s.port).padEnd(24)} ${state.padEnd(14)} up ${kb(s.up).padStart(9)}   down ${kb(s.down).padStart(9)}`;
    })
    .join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      controller: { type: 'string' },
      ports: { type: 'string', default: '24601-24604' },
      host: { type: 'string' },
      record: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(`node gateway.ts --controller <host:port> [--ports 24601-24604] [--host 0.0.0.0] [--record <folder>]\n\n${HELP}`);
    return;
  }
  const ports = parsePorts(values.ports);
  if (!ports) throw new Error(`--ports: expected something like 24601-24604, got "${values.ports}"`);
  const controller = values.controller ? parseAddress(values.controller) : null;
  if (values.controller && !controller) throw new Error(`--controller: expected host:port, got "${values.controller}"`);

  const gateway = new Gateway();
  let verbose = true;
  gateway.on('event', (event) => {
    const line = describe(event);
    const quiet = ['accept', 'connect', 'close'].includes(event.type);
    if (line && (verbose || !quiet)) console.log(`${clock(event.t)}  ${line}`);
  });
  for (const port of ports) await gateway.listen(port, values.host);
  if (values.record) {
    const dir = path.join(values.record, new Date().toISOString().replace(/[:.]/g, '-'));
    await gateway.record(dir);
    console.log(`Recording in ${dir}`);
  }
  gateway.setController(controller);
  console.log(`Listening for workers on ${values.ports}. Type "help" for the commands.`);

  const prompt = createInterface({ input: process.stdin, output: process.stdout, prompt: 'gateway> ' });
  prompt.prompt();
  prompt.on('line', (line) => {
    const [command, ...args] = line.trim().split(/\s+/);
    if (!command) {
      // Nothing to do.
    } else if (FAILURE_KINDS.includes(command as FailureKind)) {
      const port = Number(args[0]);
      const seconds = args[1] ? Number(args[1]) : 60;
      if (!gateway.fail(port, command as FailureKind, seconds)) {
        console.log(`No: ${args[0] ?? 'a port'} isn't one of the gateway's ports, is already failing, or ${args[1]} isn't a number of seconds.`);
      }
    } else if (command === 'controller') {
      const address = args[0] === 'none' ? null : parseAddress(args[0] ?? '');
      if (address === null && args[0] !== 'none') console.log('Expected host:port, or none.');
      else gateway.setController(address);
    } else if (command === 'status') {
      console.log(statusTable(gateway.status()));
    } else if (command === 'quiet' || command === 'verbose') {
      verbose = command === 'verbose';
    } else if (command === 'quit' || command === 'exit') {
      prompt.close();
      return;
    } else {
      console.log(HELP);
    }
    prompt.prompt();
  });
  prompt.on('close', () => {
    void gateway.close().then(() => process.exit(0));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
