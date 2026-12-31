import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
	HOSPITALITY_EVENT_HEARTBEAT_MS,
	HOSPITALITY_EVENT_MAX_CONNECTION_MS,
	HOSPITALITY_EVENT_MAX_STREAMS_PER_USER,
	clearHospitalityEventSubscribersForTests,
	closeAllHospitalityEventStreams,
	getHospitalityEventSubscriberCountForTests,
	publishHospitalityEvent,
	subscribeHospitalityEvents,
} from "@/modules/hospitality/utils/hospitality-events";
import { createHospitalityEventStreamResponse } from "hospitality/handlers/events/stream-hospitality-events.handler";
import { hospitalityRouter } from "@/modules/hospitality";

function buildApp() {
	const app = new Hono();
	app.route("/api/v1/hospitality", hospitalityRouter);
	return app;
}

function routePaths(): string[] {
	return buildApp().routes.map((r) => `${r.method} ${r.path}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutValue: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(timeoutValue), ms);
	});
	return Promise.race([promise, timeout]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

async function nextChunk(reader: any, timeoutMs = 1000): Promise<string | null> {
	const result = await withTimeout(
		reader.read().then((r: any) => (r.done ? "__done__" : new TextDecoder().decode(r.value))),
		timeoutMs,
		"__timeout__",
	);
	if (result === "__timeout__" || result === "__done__") return null;
	return result;
}

describe("Hospitality realtime event bus", () => {
	beforeEach(() => clearHospitalityEventSubscribersForTests());

	test("event contract and heartbeat constants are bounded", () => {
		expect(HOSPITALITY_EVENT_HEARTBEAT_MS).toBeGreaterThan(0);
		expect(HOSPITALITY_EVENT_HEARTBEAT_MS).toBeLessThan(120_000);
		expect(HOSPITALITY_EVENT_MAX_CONNECTION_MS).toBeGreaterThan(
			HOSPITALITY_EVENT_HEARTBEAT_MS,
		);
	});

	test("delivers events only to matching client_id and vertical_id", () => {
		const receivedA: any[] = [];
		const receivedB: any[] = [];
		const receivedOtherVertical: any[] = [];

		subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			user_id: "user-1",
			send: (e) => receivedA.push(e),
		});
		subscribeHospitalityEvents({
			client_id: "client-B",
			vertical_id: "vertical-H",
			user_id: "user-2",
			send: (e) => receivedB.push(e),
		});
		subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-OTHER",
			user_id: "user-3",
			send: (e) => receivedOtherVertical.push(e),
		});

		const published = publishHospitalityEvent({
			type: "box.updated",
			client_id: "client-A",
			vertical_id: "vertical-H",
			entity_id: "box-1",
			changed_fields: ["power_status"],
		});

		expect(published).toBeDefined();
		expect(published!.event_id).toBeTruthy();
		expect(published!.type).toBe("box.updated");
		expect(published!.entity_id).toBe("box-1");
		expect(published!.changed_fields).toEqual(["power_status"]);
		expect(Number.isNaN(Date.parse(published!.occurred_at))).toBe(false);
		expect(receivedA).toEqual([published!]);
		expect(receivedB).toEqual([]);
		expect(receivedOtherVertical).toEqual([]);
	});

	test("unsubscribe and closeAll remove subscribers", () => {
		const received: any[] = [];
		const sub = subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			send: (e) => received.push(e),
		});
		expect(getHospitalityEventSubscriberCountForTests()).toBe(1);
		sub.unsubscribe!();
		expect(getHospitalityEventSubscriberCountForTests()).toBe(0);
		publishHospitalityEvent({
			type: "box.deleted",
			client_id: "client-A",
			vertical_id: "vertical-H",
			entity_id: "box-1",
		});
		expect(received).toEqual([]);

		let closedCount = 0;
		subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			send: () => {},
			close: () => {
				closedCount += 1;
			},
		});
		expect(closeAllHospitalityEventStreams()).toBe(1);
		expect(closedCount).toBe(1);
		expect(getHospitalityEventSubscriberCountForTests()).toBe(0);
	});

	test("failed delivery is isolated and does not throw to publisher", () => {
		subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			send: () => {
				throw new Error("stream broken");
			},
		});
		const received: any[] = [];
		subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			send: (e) => received.push(e),
		});

		expect(() =>
			publishHospitalityEvent({
				type: "floor.updated",
				client_id: "client-A",
				vertical_id: "vertical-H",
				entity_id: "floor-1",
				changed_fields: ["name"],
			}),
		).not.toThrow();
		expect(received).toHaveLength(1);
		expect(getHospitalityEventSubscriberCountForTests()).toBe(1);
	});

	test("enforces per-user stream cap", () => {
		for (let i = 0; i < HOSPITALITY_EVENT_MAX_STREAMS_PER_USER; i++) {
			const result = subscribeHospitalityEvents({
				client_id: "client-A",
				vertical_id: "vertical-H",
				user_id: "user-1",
				send: () => {},
			});
			expect(result.ok).toBe(true);
		}
		const blocked = subscribeHospitalityEvents({
			client_id: "client-A",
			vertical_id: "vertical-H",
			user_id: "user-1",
			send: () => {},
		});
		expect(blocked.ok).toBe(false);
		expect(blocked.reason).toBe("user_limit");
	});
});

describe("Hospitality SSE route", () => {
	beforeEach(() => clearHospitalityEventSubscribersForTests());

	test("registers GET /events and rejects unauthenticated stream with 401", async () => {
		expect(routePaths()).toContain("GET /api/v1/hospitality/events");
		const res = await buildApp().request("/api/v1/hospitality/events", {
			method: "GET",
		});
		expect(res.status).toBe(401);
	});

	test("stream sends ready, scoped events, and cleans up on disconnect", async () => {
		const controller = new AbortController();
		const res = createHospitalityEventStreamResponse({
			client_id: "client-A",
			vertical_id: "vertical-H",
			user_id: "user-A",
			signal: controller.signal,
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/event-stream");
		expect(res.headers.get("Cache-Control")).toContain("no-cache");
		expect(res.headers.get("X-Accel-Buffering")).toBe("no");

		const reader = res.body!.getReader();
		const ready = await nextChunk(reader);
		expect(ready).toContain("event: ready");
		expect(getHospitalityEventSubscriberCountForTests()).toBe(1);

		publishHospitalityEvent({
			type: "box.updated",
			client_id: "client-A",
			vertical_id: "vertical-H",
			entity_id: "box-1",
			changed_fields: ["ioniser_status"],
		});
		const chunk = await nextChunk(reader);
		expect(chunk).toContain('"type":"box.updated"');
		expect(chunk).toContain('"entity_id":"box-1"');

		await reader.cancel();
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(getHospitalityEventSubscriberCountForTests()).toBe(0);
	});

	test("two tabs for the same user both receive events", async () => {
		const args = { client_id: "client-A", vertical_id: "vertical-H", user_id: "user-A" };
		const res1 = createHospitalityEventStreamResponse(args);
		const res2 = createHospitalityEventStreamResponse(args);
		const reader1 = res1.body!.getReader();
		const reader2 = res2.body!.getReader();
		await nextChunk(reader1);
		await nextChunk(reader2);
		expect(getHospitalityEventSubscriberCountForTests()).toBe(2);

		publishHospitalityEvent({
			type: "floor.created",
			client_id: "client-A",
			vertical_id: "vertical-H",
			entity_id: "floor-1",
			changed_fields: ["name"],
		});

		expect(await nextChunk(reader1)).toContain('"type":"floor.created"');
		expect(await nextChunk(reader2)).toContain('"type":"floor.created"');

		await reader1.cancel();
		await reader2.cancel();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(getHospitalityEventSubscriberCountForTests()).toBe(0);
	});

	test("mutation handlers publish only after awaited database writes", async () => {
		const checks: Array<[string, string]> = [
			["src/modules/hospitality/handlers/box/update-grubpac.handler.ts", "await prisma.box.update"],
			["src/modules/hospitality/handlers/box/action-grubpac.handler.ts", "await actionHospitalityBoxes"],
			["src/modules/hospitality/handlers/box/suspend-grubpac.handler.ts", "await toggleSuspendHospitalityBoxes"],
			["src/modules/hospitality/handlers/box/delete-grubpac.handler.ts", "await deleteHospitalityBoxes"],
			["src/modules/hospitality/handlers/floor/create-floor.handler.ts", "await createFloor"],
		];
		for (const [path, awaited] of checks) {
			const src = await Bun.file(path).text();
			const awaitIndex = src.indexOf(awaited);
			const publishIndex = src.indexOf("publishHospitalityEvent(");
			expect(awaitIndex).toBeGreaterThan(-1);
			expect(publishIndex).toBeGreaterThan(awaitIndex);
		}
	});
});
