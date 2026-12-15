/**
 * Local control socket for the owner's topics of an interactive session.
 *
 * A host that runs omp in a terminal pane (Herdr) cannot use stdio RPC. When
 * topics are enabled, omp opens its own socket at a fresh random path inside
 * an owner-only (0700) directory under `$XDG_RUNTIME_DIR` (else the temp
 * dir), with a random per-launch secret held only in memory: never in a file,
 * an environment variable or a command line. In-process extensions read the
 * endpoint from {@link currentTopicsControl} (exported from the package root,
 * so `pi.pi.currentTopicsControl()`), prompted by a payload-free change signal
 * on the session event bus ({@link TOPICS_CONTROL_CHANNEL}); a host's extension
 * reports it to its host over the host's own API. Every launch, restart and
 * session switch gets a working endpoint. A client must present the secret in its first frame.
 * Frames are newline-delimited JSON, one per line:
 *
 * - client `{"type":"hello","token":"…"}` → `{"type":"hello","protocol":1,"pid":…}`
 * - client `{"id":"1","type":"topics_list"}` (any `topics_*` RPC command) →
 *   `{"id":"1","type":"response","command":"topics_list","success":true,"data":…}`
 * - client `{"type":"subscribe"}` → `topic_update` frames `{"type":"topic_update","change":…}`
 *
 * Privilege: the socket cannot prompt the main session, but `topics_send`
 * runs a topic worker with the agent's full tools, so holding the secret is
 * equivalent to controlling the agent. Every loaded extension can read the
 * endpoint (extensions already run in-process with the agent's full rights),
 * so loading an extension grants this control too; emitting on the event bus
 * cannot change what they read.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { isRpcTopicsCommand, runRpcTopicsCommand, TOPICS_DISABLED, topicsFailure } from "../modes/rpc/rpc-topics";
import type { RpcCommand } from "../modes/rpc/rpc-types";
import type { TopicsHost } from "./host";
import { cfgTopicsEnabled } from "./settings";

/** Wire version announced in the hello reply; a host refuses majors it does not know. */
export const TOPICS_CONTROL_PROTOCOL = 1;
/** Shortest accepted secret; a weak token from a misconfigured host is refused. */
export const MIN_TOKEN_LENGTH = 32;
/** One request larger than this closes the connection. */
export const MAX_REQUEST_BYTES = 1024 * 1024;
/** Unsent reply bytes beyond this close a client that stopped reading. */
const MAX_PENDING_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const MAX_UNAUTHENTICATED_CONNECTIONS = 8;
const LF = 0x0a;

export type ControlFrameEvent =
	| { readonly kind: "line"; readonly line: string }
	| { readonly kind: "invalid-utf8" }
	| { readonly kind: "too-large" };

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

/**
 * Raw-byte newline (`0x0a`) frame decoder for the topics control socket.
 * Enforces `maxBytes` on raw frame bytes before decoding UTF-8 strictly
 * (`fatal: true`), so split multi-byte characters reassemble intact and
 * invalid UTF-8 is rejected instead of replaced with U+FFFD.
 */
export class TopicsControlFramer {
	readonly #maxBytes: number;
	readonly #decoder = new TextDecoder("utf-8", { fatal: true });
	#chunks: Uint8Array[] = [];
	#bytes = 0;
	#overflowed = false;

	constructor(maxBytes: number = MAX_REQUEST_BYTES) {
		this.#maxBytes = maxBytes;
	}

	push(chunk: Uint8Array): ControlFrameEvent[] {
		if (this.#overflowed || chunk.length === 0) return [];
		const events: ControlFrameEvent[] = [];
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf(LF, start);
			const end = newline === -1 ? chunk.length : newline;
			const sliceLen = end - start;
			if (this.#bytes + sliceLen > this.#maxBytes) {
				this.#chunks = [];
				this.#bytes = 0;
				this.#overflowed = true;
				events.push({ kind: "too-large" });
				return events;
			}
			if (newline === -1) {
				if (sliceLen > 0) {
					// Copy out of the incoming socket buffer so later reads cannot alias these bytes.
					this.#chunks.push(new Uint8Array(chunk.subarray(start, end)));
					this.#bytes += sliceLen;
				}
				break;
			}
			let frameBytes: Uint8Array;
			if (this.#chunks.length === 0) {
				frameBytes = chunk.subarray(start, end);
			} else {
				if (sliceLen > 0) {
					this.#chunks.push(chunk.subarray(start, end));
					this.#bytes += sliceLen;
				}
				frameBytes = concatBytes(this.#chunks, this.#bytes);
				this.#chunks = [];
				this.#bytes = 0;
			}
			start = newline + 1;
			if (frameBytes.length === 0) continue;
			let text: string;
			try {
				text = this.#decoder.decode(frameBytes).trim();
			} catch {
				events.push({ kind: "invalid-utf8" });
				continue;
			}
			if (!text) continue;
			events.push({ kind: "line", line: text });
		}
		return events;
	}
}

export interface TopicsControlOptions {
	path: string;
	token: string;
	/** Resolves the session's topics on demand (restores them after a session switch). */
	topics: () => Promise<TopicsHost | undefined>;
	/** Close a connection that has not authenticated within this time. */
	helloTimeoutMs?: number;
}

interface ConnectionState {
	framer: TopicsControlFramer;
	authenticated: boolean;
	unsubscribe?: () => void;
	/** Serializes this connection's commands so replies keep request order. */
	queue: Promise<void>;
	/** Bytes the kernel did not accept yet; flushed on drain. */
	pending: Buffer[];
	pendingBytes: number;
	helloTimer?: NodeJS.Timeout;
	closing: boolean;
	closed: boolean;
}

type ControlSocket = Socket<ConnectionState>;

function constantTimeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Write what the socket accepts now, keep the rest for drain; close a client that stops reading. */
function flush(socket: ControlSocket): void {
	const state = socket.data;
	while (state.pending.length > 0) {
		const chunk = state.pending[0];
		const written = socket.write(chunk);
		if (written < 0) return;
		state.pendingBytes -= written;
		if (written < chunk.length) {
			state.pending[0] = chunk.subarray(written);
			return;
		}
		state.pending.shift();
	}
}

function endConnection(socket: ControlSocket, state: ConnectionState): void {
	if (state.closing || state.closed) return;
	state.closing = true;
	socket.end();
}

function send(socket: ControlSocket, frame: object): void {
	const state = socket.data;
	if (state.closed || state.closing) return;
	const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
	state.pending.push(bytes);
	state.pendingBytes += bytes.length;
	if (state.pendingBytes > MAX_PENDING_OUTPUT_BYTES) {
		logger.warn("topics control: closing a client that stopped reading");
		endConnection(socket, state);
		return;
	}
	flush(socket);
}

/** Whether a server accepts connections on `socketPath`; a dead socket left by a crash refuses them. */
async function socketAnswers(socketPath: string): Promise<boolean> {
	try {
		const probe = await Bun.connect({ unix: socketPath, socket: { data() {} } });
		probe.end();
		return true;
	} catch {
		return false;
	}
}

/**
 * Remove a socket left by a crashed run: only a socket that refuses connections
 * is removed; anything else at the path (a live server, a regular file) is kept
 * and startup fails.
 */
async function clearStaleSocket(socketPath: string): Promise<void> {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(socketPath);
	} catch {
		return;
	}
	if (!stat.isSocket()) throw new Error(`Topics control path exists and is not a socket: ${socketPath}`);
	if (await socketAnswers(socketPath)) throw new Error(`Topics control socket is in use: ${socketPath}`);
	fs.rmSync(socketPath, { force: true });
}

/** Start the control socket; returns a stop function. */
export async function startTopicsControl(options: TopicsControlOptions): Promise<() => void> {
	if (options.token.length < MIN_TOKEN_LENGTH) {
		throw new Error(`Topics control token must be at least ${MIN_TOKEN_LENGTH} characters.`);
	}
	await clearStaleSocket(options.path);
	const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
	let unauthenticated = 0;
	const release = (state: ConnectionState): void => {
		if (state.closed) return;
		state.closed = true;
		clearTimeout(state.helloTimer);
		if (!state.authenticated) unauthenticated--;
		state.unsubscribe?.();
	};
	const server: UnixSocketListener<ConnectionState> = Bun.listen<ConnectionState>({
		unix: options.path,
		socket: {
			open(socket) {
				const state: ConnectionState = {
					framer: new TopicsControlFramer(),
					authenticated: false,
					queue: Promise.resolve(),
					pending: [],
					pendingBytes: 0,
					closing: false,
					closed: false,
				};
				socket.data = state;
				if (unauthenticated >= MAX_UNAUTHENTICATED_CONNECTIONS) {
					state.closed = true;
					state.closing = true;
					socket.end();
					return;
				}
				unauthenticated++;
				state.helloTimer = setTimeout(() => {
					if (!state.authenticated) endConnection(socket, state);
				}, helloTimeoutMs);
			},
			data(socket, chunk) {
				const state = socket.data;
				if (state.closed || state.closing) return;
				for (const event of state.framer.push(chunk)) {
					if (event.kind === "too-large") {
						endConnection(socket, state);
						return;
					}
					if (event.kind === "invalid-utf8") {
						state.queue = state.queue
							.then(() => {
								if (state.closed || state.closing) return;
								send(socket, { type: "error", error: "Frame is not valid UTF-8." });
								if (!state.authenticated) endConnection(socket, state);
							})
							.catch(error => logger.warn("topics control: command failed", { error: String(error) }));
						continue;
					}
					const { line } = event;
					state.queue = state.queue
						.then(() =>
							handleLine(socket, state, line, options, () => {
								unauthenticated--;
								clearTimeout(state.helloTimer);
							}),
						)
						// A handler failure must never stall this connection's later commands.
						.catch(error => logger.warn("topics control: command failed", { error: String(error) }));
				}
			},
			drain(socket) {
				flush(socket);
			},
			close(socket) {
				if (socket.data) release(socket.data);
			},
			error(socket, error) {
				logger.debug("topics control connection error", { error: error.message });
				if (socket.data) release(socket.data);
			},
		},
	});
	// Inside the host's 0700 directory the brief default-mode window is unreachable; tighten anyway.
	try {
		fs.chmodSync(options.path, 0o600);
	} catch (error) {
		// Bound already: never leave a listener behind for a start that failed.
		server.stop(true);
		throw error;
	}
	return () => {
		server.stop(true);
		try {
			fs.rmSync(options.path, { force: true });
		} catch (error) {
			logger.warn("topics control: failed to remove socket", { error: String(error) });
		}
	};
}

async function handleLine(
	socket: ControlSocket,
	state: ConnectionState,
	line: string,
	options: TopicsControlOptions,
	onAuthenticated: () => void,
): Promise<void> {
	if (state.closed || state.closing) return;
	let frame: unknown;
	try {
		frame = JSON.parse(line);
	} catch {
		frame = undefined;
	}
	if (typeof frame !== "object" || frame === null || !("type" in frame) || typeof frame.type !== "string") {
		send(socket, { type: "error", error: "Frame must be a JSON object with a string `type`." });
		if (!state.authenticated) endConnection(socket, state);
		return;
	}
	const id = "id" in frame && typeof frame.id === "string" ? frame.id : undefined;

	if (!state.authenticated) {
		const token = "token" in frame && typeof frame.token === "string" ? frame.token : "";
		if (frame.type !== "hello" || !constantTimeEqual(token, options.token)) {
			send(socket, { type: "error", error: "Unauthorized." });
			endConnection(socket, state);
			return;
		}
		state.authenticated = true;
		onAuthenticated();
		send(socket, { type: "hello", protocol: TOPICS_CONTROL_PROTOCOL, pid: process.pid });
		return;
	}

	// Any failure (resolving the host included) answers this command; the connection keeps working.
	try {
		await runAuthenticated(socket, state, frame.type, id, frame, options);
	} catch (error) {
		send(socket, { id, type: "response", command: frame.type, success: false, ...topicsFailure(error) });
	}
}

async function runAuthenticated(
	socket: ControlSocket,
	state: ConnectionState,
	type: string,
	id: string | undefined,
	frame: object,
	options: TopicsControlOptions,
): Promise<void> {
	const topics = await options.topics();
	if (state.closed || state.closing) return;
	if (!topics) {
		send(socket, {
			id,
			type: "response",
			command: type,
			success: false,
			error: "Topics are disabled.",
			code: TOPICS_DISABLED.code,
		});
		return;
	}
	if (type === "subscribe") {
		state.unsubscribe ??= topics.onChange(change => send(socket, { type: "topic_update", change }));
		send(socket, { id, type: "response", command: "subscribe", success: true });
		return;
	}
	// Narrowed to a `topics_*` command below; runRpcTopicsCommand validates each field.
	const command = frame as RpcCommand;
	if (!isRpcTopicsCommand(command)) {
		send(socket, { id, type: "response", command: type, success: false, error: "Unknown command." });
		return;
	}
	const data = await runRpcTopicsCommand(topics, command);
	send(socket, { id, type: "response", command: command.type, success: true, ...(data ? { data } : {}) });
}

/**
 * Event-bus channel signalling that the endpoint changed (opened or closed).
 * Its payload is only {@link TopicsControlChanged}: any extension can emit on
 * the bus, so the endpoint itself is read from {@link currentTopicsControl}.
 */
export const TOPICS_CONTROL_CHANNEL = "topics:control";
/** Extensions emit this to have the change signal repeated (e.g. after they loaded late). */
export const TOPICS_CONTROL_REQUEST_CHANNEL = "topics:control:request";

/** The only payload omp emits on {@link TOPICS_CONTROL_CHANNEL}. */
export interface TopicsControlChanged {
	changed: true;
}

/** The open endpoint, as {@link currentTopicsControl} returns it. */
export interface TopicsControlEndpoint {
	socketPath: string;
	token: string;
	protocol: number;
	pid: number;
}

/** The event bus surface the change signal is emitted on (the session's extension bus). */
export interface TopicsControlBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

/** Run every step in order, even after one throws; then rethrow the first failure. */
function runEach(steps: ReadonlyArray<() => void>): void {
	let failed = false;
	let first: unknown;
	for (const step of steps) {
		try {
			step();
		} catch (error) {
			if (!failed) first = error;
			failed = true;
		}
	}
	if (failed) throw first;
}

/** Set only by {@link offerTopicsControl}; nothing on the event bus can change it. */
let currentEndpoint: TopicsControlEndpoint | undefined;

/**
 * The control endpoint omp opened, or `undefined` while none is open. Exported
 * from the package root, so an extension reads it through its injected API
 * (`pi.pi.currentTopicsControl()`) when {@link TOPICS_CONTROL_CHANNEL} fires.
 */
export function currentTopicsControl(): TopicsControlEndpoint | undefined {
	return currentEndpoint;
}

/** Name prefix of a control directory; `mkdtemp` appends six random characters. */
const CONTROL_DIR_PREFIX = "omp-topics-";
/** Basename of the socket inside a control directory. */
const CONTROL_SOCKET_NAME = "control.sock";

/**
 * Remove control directories that crashed runs left in `runtimeDir`: our own
 * `omp-topics-*` directories whose `control.sock` refuses connections. One
 * that answers belongs to a live omp and is kept, as is one without a socket
 * (another omp may be between creating it and listening).
 */
async function removeStaleControlDirs(runtimeDir: string): Promise<void> {
	const uid = process.getuid?.();
	if (uid === undefined) return;
	let names: string[];
	try {
		names = fs.readdirSync(runtimeDir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(CONTROL_DIR_PREFIX)) continue;
		const dir = path.join(runtimeDir, name);
		const socketPath = path.join(dir, CONTROL_SOCKET_NAME);
		try {
			const dirStat = fs.lstatSync(dir);
			if (!dirStat.isDirectory() || dirStat.uid !== uid) continue;
			if (!fs.lstatSync(socketPath).isSocket()) continue;
		} catch {
			continue;
		}
		if (await socketAnswers(socketPath)) continue;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** `sizeof(sockaddr_un.sun_path)`, NUL terminator included. */
const SUN_PATH_BYTES = process.platform === "darwin" ? 104 : 108;

/**
 * Open the control socket at a fresh random path with a random secret, after
 * removing what crashed runs left behind ({@link removeStaleControlDirs}). The
 * endpoint is published to {@link currentTopicsControl}; `bus` only hears that
 * it changed: now, on every {@link TOPICS_CONTROL_REQUEST_CHANNEL}, and when
 * stopped. A socket path that cannot fit a Unix socket address is refused
 * before anything is created. Never rejects: every failure is logged and told
 * to the user once (`notify`); topics keep working without host control.
 * Returns a stop function, or undefined when it could not start.
 */
export async function offerTopicsControl(
	bus: TopicsControlBus,
	topics: () => Promise<TopicsHost | undefined>,
	/** `$XDG_RUNTIME_DIR` (user-private, cleared at logout) when set, else the temp dir. */
	runtimeDir: string = process.env.XDG_RUNTIME_DIR || os.tmpdir(),
	/** Shows the user a notice that host control is unavailable, and why. */
	notify?: (message: string) => void,
): Promise<(() => void) | undefined> {
	let reason: string;
	let dir: string | undefined;
	/** Set once the listener is bound: the returned stop, and the rollback of a later failure. */
	let stop: (() => void) | undefined;
	const changed: TopicsControlChanged = { changed: true };
	try {
		// The one host-visible path for the check, the bind, the published endpoint and the cleanup:
		// absolute, and free of symlinks and process-relative aliases (`/proc/self/cwd`).
		const root = fs.realpathSync(runtimeDir);
		const bytes = Buffer.byteLength(path.join(root, `${CONTROL_DIR_PREFIX}XXXXXX`, CONTROL_SOCKET_NAME)) + 1;
		if (process.platform !== "win32" && bytes > SUN_PATH_BYTES) {
			reason = `socket path would be ${bytes} bytes (limit ${SUN_PATH_BYTES}). Set XDG_RUNTIME_DIR or TMPDIR to a shorter directory.`;
		} else {
			await removeStaleControlDirs(root);
			const ownedDir = fs.mkdtempSync(path.join(root, CONTROL_DIR_PREFIX));
			dir = ownedDir;
			fs.chmodSync(ownedDir, 0o700);
			const endpoint: TopicsControlEndpoint = {
				socketPath: path.join(ownedDir, CONTROL_SOCKET_NAME),
				token: crypto.randomBytes(32).toString("base64url"),
				protocol: TOPICS_CONTROL_PROTOCOL,
				pid: process.pid,
			};
			const stopSocket = await startTopicsControl({ path: endpoint.socketPath, token: endpoint.token, topics });
			// Replaced once subscribed; until then `stop` (as rollback) has nothing to unsubscribe.
			let unsubscribe = (): void => {};
			// Every step runs even when an earlier one throws (a bus callback): the first failure is rethrown after.
			stop = () =>
				runEach([
					() => unsubscribe(),
					stopSocket,
					() => {
						if (currentEndpoint === endpoint) currentEndpoint = undefined;
					},
					() => bus.emit(TOPICS_CONTROL_CHANNEL, changed),
					() => fs.rmSync(ownedDir, { recursive: true, force: true }),
				]);
			currentEndpoint = endpoint;
			unsubscribe = bus.on(TOPICS_CONTROL_REQUEST_CHANNEL, () => bus.emit(TOPICS_CONTROL_CHANNEL, changed));
			bus.emit(TOPICS_CONTROL_CHANNEL, changed);
			return stop;
		}
	} catch (error) {
		try {
			// Once bound, the disposer is the directory's one cleanup owner (it stops the listener first).
			if (stop) stop();
			else if (dir) fs.rmSync(dir, { recursive: true, force: true });
		} catch (cleanupError) {
			logger.warn("topics control: cleanup after a failed start failed", { error: String(cleanupError) });
		}
		reason = `${error instanceof Error ? error.message : String(error)}. Topics still work in omp.`;
	}
	const message = `Topics host control unavailable: ${reason}`;
	logger.error(message);
	try {
		notify?.(message);
	} catch (error) {
		logger.warn("topics control: the startup notice could not be shown", { error: String(error) });
	}
	return undefined;
}

/** With `topics.enabled`, offer the control endpoint for `session`'s lifetime (interactive sessions). */
export async function offerSessionTopicsControl(
	session: { getTopicsHost(): Promise<TopicsHost | undefined>; addDisposer(dispose: () => void): void },
	bus: TopicsControlBus,
	settings: Settings,
	/** Shows the user a startup notice (host control unavailable). */
	notify?: (message: string) => void,
): Promise<void> {
	if (!cfgTopicsEnabled.get(settings)) return;
	const stop = await offerTopicsControl(bus, () => session.getTopicsHost(), undefined, notify);
	if (stop) session.addDisposer(stop);
}
