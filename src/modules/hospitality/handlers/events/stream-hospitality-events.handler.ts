import { createHandlers } from "@/utils/hono-factory.ts";
import { hospitalityAuthGuard } from "@/middlewares/auth";
import { APIError } from "@/types/error";
import {
	HOSPITALITY_EVENT_HEARTBEAT_MS,
	HOSPITALITY_EVENT_MAX_CONNECTION_MS,
	subscribeHospitalityEvents,
	type HospitalityEventPayload,
} from "hospitality/utils/hospitality-events";
import { logHospitality } from "hospitality/utils/hospitality-logger";

const encoder = new TextEncoder();

/** Close a stream when the client falls far behind instead of buffering forever. */
const MAX_BUFFERED_CHUNKS = 32;

function serializeEvent(event: HospitalityEventPayload): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

function serializeHeartbeat(): string {
	return `event: heartbeat\ndata: ${JSON.stringify({ occurred_at: new Date().toISOString() })}\n\n`;
}

export interface HospitalityEventStreamArgs {
	client_id: string;
	vertical_id?: string | null;
	user_id?: string;
	signal?: AbortSignal;
}

/**
 * Build an authenticated SSE response scoped to client_id + vertical_id.
 * Exported separately from the route handler so stream lifecycle can be tested
 * without database or auth mocks.
 */
export function createHospitalityEventStreamResponse(
	args: HospitalityEventStreamArgs,
): Response {
	const { client_id, vertical_id, user_id, signal } = args;

	let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let maxLifetimeTimer: ReturnType<typeof setTimeout> | undefined;
	let unsubscribe: (() => void) | undefined;
	let closed = false;

	const onAbort = () => cleanup();

	function cleanup(): void {
		if (closed) return;
		closed = true;
		if (heartbeatTimer) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = undefined;
		}
		if (maxLifetimeTimer) {
			clearTimeout(maxLifetimeTimer);
			maxLifetimeTimer = undefined;
		}
		try {
			unsubscribe?.();
		} finally {
			unsubscribe = undefined;
		}
		try {
			controllerRef?.close();
		} catch {
			// already closed/cancelled
		}
		signal?.removeEventListener?.("abort", onAbort);
	}

	const write = (chunk: string): void => {
		if (closed || !controllerRef) return;
		try {
			controllerRef.enqueue(encoder.encode(chunk));
			if (
				controllerRef.desiredSize !== null &&
				controllerRef.desiredSize < -MAX_BUFFERED_CHUNKS
			) {
				cleanup();
			}
		} catch {
			cleanup();
		}
	};

	const subscription = subscribeHospitalityEvents({
		client_id,
		vertical_id,
		user_id,
		send: (event) => write(serializeEvent(event)),
		close: () => cleanup(),
	});

	if (!subscription.ok) {
		throw new APIError(
			"Too many active event streams. Close another tab and try again.",
			undefined,
			undefined,
			429,
		);
	}
	unsubscribe = subscription.unsubscribe;

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controllerRef = controller;
			write(
				`event: ready\ndata: ${JSON.stringify({
					heartbeat_interval_ms: HOSPITALITY_EVENT_HEARTBEAT_MS,
					max_connection_ms: HOSPITALITY_EVENT_MAX_CONNECTION_MS,
				})}\n\n`,
			);

			heartbeatTimer = setInterval(() => {
				write(serializeHeartbeat());
			}, HOSPITALITY_EVENT_HEARTBEAT_MS);
			(heartbeatTimer as { unref?: () => void }).unref?.();

			maxLifetimeTimer = setTimeout(() => {
				write(
					`event: reconnect\ndata: ${JSON.stringify({
						reason: "max_connection_lifetime",
					})}\n\n`,
				);
				cleanup();
			}, HOSPITALITY_EVENT_MAX_CONNECTION_MS);
			(maxLifetimeTimer as { unref?: () => void }).unref?.();

			if (signal?.aborted) {
				cleanup();
			} else {
				signal?.addEventListener?.("abort", onAbort, { once: true });
			}
		},
		cancel() {
			cleanup();
		},
	});

	return new Response(stream, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-store, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		},
	});
}

export const streamHospitalityEventsHandler = createHandlers(
	hospitalityAuthGuard(),
	async (context) => {
		const { client_id, vertical_id, user_id } = context.var;

		const response = createHospitalityEventStreamResponse({
			client_id,
			vertical_id,
			user_id,
			signal: context.req.raw.signal,
		});

		logHospitality(context, "info", "hospitality_event_stream_opened", {
			user_id,
		});

		return response;
	},
);
