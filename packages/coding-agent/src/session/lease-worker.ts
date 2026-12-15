import { parentPort } from "node:worker_threads";
import { hasFsCode } from "@oh-my-pi/pi-utils/fs-error";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import {
	DAEMON_RESTARTING,
	DAEMON_SHUTTING_DOWN,
	DaemonRejectedError,
	DaemonTransientError,
	probeDaemon,
} from "../daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import type { LeaseReply, LeaseRequest, LeaseWorkerEvent, LeaseWorkerInput } from "./lease-client";
import { type MoveControl, SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "./move-control";

if (!parentPort) throw new Error("Session lease worker requires a parent port");
const host = parentPort;
let replies: MessagePort;
let state: Int32Array;
let daemon: DaemonClient | undefined;
let listener: DaemonTunnel | undefined;
let connecting: Promise<DaemonClient | undefined> | undefined;
let listening: Promise<void> | undefined;
let lost = false;
let closedByHost = false;
let nextProbeAt = 0;

function closeTransport(): void {
	const activeListener = listener;
	const activeDaemon = daemon;
	listener = undefined;
	daemon = undefined;
	connecting = undefined;
	listening = undefined;
	activeListener?.close();
	activeDaemon?.close();
}

// A dead control channel invalidates *all* claims from this connection. The
// host tests the shared flag before each managed append, even mid-event-loop.
function disconnect(error: unknown): void {
	if (lost) return;
	lost = true;
	Atomics.store(state, 1, 1);
	closeTransport();
	if (!closedByHost) {
		host.postMessage({
			type: "lost",
			error: error instanceof Error ? error.message : String(error),
		} satisfies LeaseWorkerEvent);
	}
}

function isTransientProbeError(error: unknown): boolean {
	return error instanceof DaemonTransientError || hasFsCode(error, "ECONNRESET") || hasFsCode(error, "EPIPE");
}

function isTransientConnectedError(error: unknown): boolean {
	if (error instanceof DaemonTransientError) return true;
	if (error instanceof DaemonRejectedError) {
		return error.message === DAEMON_RESTARTING || error.message === DAEMON_SHUTTING_DOWN;
	}
	if (
		hasFsCode(error, "ECONNRESET") ||
		hasFsCode(error, "EPIPE") ||
		hasFsCode(error, "ECONNREFUSED") ||
		hasFsCode(error, "ENOENT")
	) {
		return true;
	}
	if (!(error instanceof Error)) return false;
	const msg = error.message;
	return (
		msg === "Session lease daemon connection was lost" ||
		msg === "Daemon connection closed" ||
		msg === "Daemon connection is unavailable" ||
		msg === "Daemon client closed" ||
		msg === "Daemon client is closed" ||
		msg === DAEMON_SHUTTING_DOWN ||
		msg === DAEMON_RESTARTING ||
		msg.startsWith("Daemon attach connection closed") ||
		msg.includes("closed the connection during the hello") ||
		msg.includes("closed the connection before the welcome")
	);
}

async function ensureDaemon(): Promise<DaemonClient | undefined> {
	if (daemon) return daemon;
	if (connecting) return connecting;
	if (performance.now() < nextProbeAt) return undefined;
	const attempt = (async () => {
		try {
			const probed = await probeDaemon({
				strict: true,
				capability: SESSION_LEASES_CAPABILITY,
				onHandoff: waitMs => Atomics.store(state, 2, waitMs),
			});
			if (lost) {
				probed?.close();
				throw new Error("Session lease daemon connection was lost");
			}
			if (!probed) {
				// A legacy daemon can stay up for hours; don't handshake on every append.
				nextProbeAt = performance.now() + 1_000;
				return undefined;
			}
			daemon = probed;
			return probed;
		} catch (error) {
			if (lost) throw new Error("Session lease daemon connection was lost");
			if (isTransientProbeError(error)) {
				// Daemon is shutting down or restarting; back off briefly without poisoning the bridge.
				nextProbeAt = performance.now() + 250;
				return undefined;
			}
			throw error;
		}
	})().finally(() => {
		if (connecting === attempt) connecting = undefined;
	});
	connecting = attempt;
	return attempt;
}

async function ensureListener(activeDaemon: DaemonClient): Promise<void> {
	if (listener) return;
	if (listening) return listening;
	const attempt = (async () => {
		const channel = await activeDaemon.call<string>(SESSION_LEASES_KIND, "listen", {});
		if (lost) throw new Error("Session lease daemon connection was lost");
		const { unit } = await activeDaemon.open({
			kind: SESSION_LEASES_KIND,
			scope: { kind: "global" },
			key: "room",
		});
		if (lost) throw new Error("Session lease daemon connection was lost");
		const attached = await activeDaemon.attach(unit.id, channel);
		if (lost) {
			attached.close();
			throw new Error("Session lease daemon connection was lost");
		}
		listener = attached;
		const decoder = new JsonLineDecoder();
		listener.start(chunk => {
			try {
				for (const line of decoder.push(chunk)) {
					const { id, control } = JSON.parse(line) as { id: string; control: MoveControl };
					host.postMessage({ type: "control", id, control } satisfies LeaseWorkerEvent);
				}
			} catch (error) {
				disconnect(error);
			}
		}, disconnect);
	})().finally(() => {
		if (listening === attempt) listening = undefined;
	});
	listening = attempt;
	return attempt;
}

async function call(
	request: LeaseRequest,
): Promise<boolean | boolean[] | { pid: number; profile: string } | null | undefined> {
	if (lost) throw new Error("Session lease daemon connection was lost");
	const activeDaemon = await ensureDaemon();
	if (!activeDaemon) return null;
	if (request.method === "claim" && !listener) {
		await ensureListener(activeDaemon);
	}
	const result = await activeDaemon.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
	if (request.method === "release" || request.method === "updateOwner") return undefined;
	if (request.method === "claim" && typeof result === "boolean") return result;
	if (request.method === "owner") {
		if (result === null) return null;
		if (
			typeof result === "object" &&
			result !== null &&
			"pid" in result &&
			typeof result.pid === "number" &&
			"profile" in result &&
			typeof result.profile === "string"
		) {
			return { pid: result.pid, profile: result.profile };
		}
		throw new Error("Invalid daemon session lease owner reply");
	}
	if (
		request.method === "probe" &&
		Array.isArray(result) &&
		result.length === request.params.ids.length &&
		result.every(v => typeof v === "boolean")
	)
		return result;
	throw new Error(`Invalid daemon session lease ${request.method} reply`);
}

async function runCall(message: LeaseRequest): Promise<LeaseReply> {
	try {
		return { result: await call(message) };
	} catch (error) {
		const transient = isTransientConnectedError(error);
		const messageText = error instanceof Error ? error.message : String(error);
		// A refused claim/probe/owner grants nothing; a transport failure or daemon shutdown/restart
		// can leave an unanswered claim live until the connection is closed.
		if (!(error instanceof DaemonRejectedError) || transient || message.method === "release") disconnect(error);
		return transient ? { error: messageText, transient: true } : { error: messageText };
	}
}

async function request(message: LeaseRequest): Promise<void> {
	const reply = await runCall(message);
	if (closedByHost) return;
	replies.postMessage(reply);
	Atomics.add(state, 0, 1);
	Atomics.notify(state, 0);
}

async function asyncRequest(id: string, message: LeaseRequest): Promise<void> {
	const reply = await runCall(message);
	if (closedByHost) return;
	host.postMessage({ type: "asyncReply", id, reply } satisfies LeaseWorkerEvent);
}

function receive(data: unknown): void {
	const message = data as LeaseWorkerInput;
	switch (message.type) {
		case "init":
			replies = message.replies;
			state = message.state;
			process.env[DAEMON_DIR_ENV] = message.dir;
			if (message.tcp) process.env[DAEMON_TCP_ENV] = message.tcp;
			else delete process.env[DAEMON_TCP_ENV];
			Atomics.store(state, 3, 1);
			Atomics.notify(state, 3);
			host.postMessage({ type: "ready" } satisfies LeaseWorkerEvent);
			return;
		case "request":
			void request(message);
			return;
		case "asyncRequest":
			void asyncRequest(message.id, message);
			return;
		case "close":
			closedByHost = true;
			lost = true;
			Atomics.store(state, 1, 1);
			closeTransport();
			host.postMessage({ type: "closed" } satisfies LeaseWorkerEvent);
			return;
		case "ack":
			if (!lost) {
				void daemon?.call(SESSION_LEASES_KIND, "ack", { id: message.id, error: message.error }).catch(error => {
					// A timed-out notification can still finish. Keep the listener for
					// the coordinator's subsequent thaw, even though its old ACK expired.
					if (!(error instanceof DaemonRejectedError)) disconnect(error);
				});
			}
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(receive);
else host.on("message", receive);
