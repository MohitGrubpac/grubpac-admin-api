import { logHospitalityScoped } from "hospitality/utils/hospitality-logger";

/**
 * Hospitality realtime refresh bus (SSE backend).
 *
 * In-process pub/sub for lightweight invalidation hints. Works for the current
 * single-process deployment. If multiple backend processes are introduced,
 * replace this with PostgreSQL LISTEN/NOTIFY or Redis pub/sub.
 *
 * Events are emitted only after a successful database commit. Payloads contain
 * identifiers and changed field names only — never full rows or sensitive data.
 */

export const HOSPITALITY_EVENT_HEARTBEAT_MS = 25_000;
export const HOSPITALITY_EVENT_MAX_CONNECTION_MS = 30 * 60 * 1000;
export const HOSPITALITY_EVENT_MAX_STREAMS_PER_USER = 10;
export const HOSPITALITY_EVENT_MAX_TOTAL_STREAMS = 5000;

export type HospitalityEventType =
	| "box.created"
	| "box.updated"
	| "box.deleted"
	| "floor.created"
	| "floor.updated"
	| "floor.deleted"
	| "notification.created"
	| "notification.updated";

export interface HospitalityEventInput {
	type: HospitalityEventType;
	client_id: string;
	vertical_id?: string | null;
	entity_id: string;
	changed_fields?: string[];
}

export interface HospitalityEventPayload {
	event_id: string;
	type: HospitalityEventType;
	client_id: string;
	vertical_id: string | null;
	entity_id: string;
	occurred_at: string;
	changed_fields: string[];
}

export interface HospitalityEventSubscriber {
	id: string;
	client_id: string;
	vertical_id: string;
	user_id?: string;
	send: (event: HospitalityEventPayload) => void;
	close?: () => void;
}

export interface HospitalityEventSubscriptionResult {
	ok: boolean;
	reason?: "user_limit" | "total_limit";
	id?: string;
	unsubscribe?: () => void;
}

const subscribers = new Map<string, HospitalityEventSubscriber>();

function newEventId(): string {
	return crypto.randomUUID();
}

function normalizeVerticalId(verticalId?: string | null): string {
	return verticalId ?? "";
}

function countSubscribersForUser(userId: string): number {
	let count = 0;
	for (const subscriber of subscribers.values()) {
		if (subscriber.user_id === userId) {
			count += 1;
		}
	}
	return count;
}

export function subscribeHospitalityEvents(input: {
	client_id: string;
	vertical_id?: string | null;
	user_id?: string;
	send: (event: HospitalityEventPayload) => void;
	close?: () => void;
}): HospitalityEventSubscriptionResult {
	if (subscribers.size >= HOSPITALITY_EVENT_MAX_TOTAL_STREAMS) {
		return { ok: false, reason: "total_limit" };
	}
	if (
		input.user_id &&
		countSubscribersForUser(input.user_id) >= HOSPITALITY_EVENT_MAX_STREAMS_PER_USER
	) {
		return { ok: false, reason: "user_limit" };
	}

	const id = newEventId();
	const subscriber: HospitalityEventSubscriber = {
		id,
		client_id: input.client_id,
		vertical_id: normalizeVerticalId(input.vertical_id),
		user_id: input.user_id,
		send: input.send,
		close: input.close,
	};
	subscribers.set(id, subscriber);

	return {
		ok: true,
		id,
		unsubscribe: () => {
			subscribers.delete(id);
		},
	};
}

export function buildHospitalityEvent(input: HospitalityEventInput): HospitalityEventPayload {
	return {
		event_id: newEventId(),
		type: input.type,
		client_id: input.client_id,
		vertical_id: input.vertical_id ?? null,
		entity_id: input.entity_id,
		occurred_at: new Date().toISOString(),
		changed_fields: input.changed_fields ?? [],
	};
}

/**
 * Publish a lightweight invalidation event scoped to client_id + vertical_id.
 * Never throws: a publish failure must not fail an already committed mutation.
 */
export function publishHospitalityEvent(
	input: HospitalityEventInput,
): HospitalityEventPayload | undefined {
	try {
		const event = buildHospitalityEvent(input);
		const targetVertical = normalizeVerticalId(event.vertical_id);

		for (const [id, subscriber] of subscribers) {
			if (subscriber.client_id !== event.client_id) continue;
			if (subscriber.vertical_id !== targetVertical) continue;

			try {
				subscriber.send(event);
			} catch (error) {
				subscribers.delete(id);
				try {
					subscriber.close?.();
				} catch {
					// ignore close failure
				}
				logHospitalityScoped(
					"warn",
					"hospitality_event_delivery_failed",
					{ client_id: event.client_id },
					{
						event_id: event.event_id,
						event_type: event.type,
						error: error instanceof Error ? error.message : String(error),
					},
				);
			}
		}

		return event;
	} catch (error) {
		logHospitalityScoped(
			"error",
			"hospitality_event_publish_failed",
			{ client_id: input.client_id },
			{
				event_type: input.type,
				error: error instanceof Error ? error.message : String(error),
			},
		);
		return undefined;
	}
}

/** Close all active SSE streams — called during graceful shutdown. */
export function closeAllHospitalityEventStreams(reason = "server_shutdown"): number {
	const active = Array.from(subscribers.values());
	subscribers.clear();
	let closed = 0;

	for (const subscriber of active) {
		try {
			subscriber.close?.();
			closed += 1;
		} catch {
			// ignore close failure
		}
	}

	if (closed > 0) {
		logHospitalityScoped("info", "hospitality_event_streams_closed", {}, { closed, reason });
	}

	return closed;
}

/** Test hooks */
export function getHospitalityEventSubscriberCountForTests(): number {
	return subscribers.size;
}

export function clearHospitalityEventSubscribersForTests(): void {
	subscribers.clear();
}
