import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { APIError } from "@/types/error";
import {
	actionGrubpacRequestBodyValidator,
	getBoxesRequestQueryValidator,
	updateGrubpacRequestBodyValidator,
} from "hospitality/validators/box.validators";
import {
	HOSPITALITY_TEMP_MAX,
	HOSPITALITY_TEMP_MIN,
} from "hospitality/configs/hospitality-box-limits";

const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

let updateCalls = 0;
let actionCalls = 0;
let listCalls = 0;

const app = new Hono();
app.onError((err, c) => {
	if (err instanceof APIError) {
		return c.json({ success: false, code: err.code, error: err.message }, err.code as any);
	}
	return c.json({ success: false, code: 500, error: String(err) }, 500);
});
app.post("/update", updateGrubpacRequestBodyValidator, (c) => {
	updateCalls += 1;
	return c.json({ success: true, data: c.req.valid("json") });
});
app.post("/action", actionGrubpacRequestBodyValidator, (c) => {
	actionCalls += 1;
	return c.json({ success: true, data: c.req.valid("json") });
});
app.get("/list", getBoxesRequestQueryValidator, (c) => {
	listCalls += 1;
	return c.json({ success: true, data: c.req.valid("query") });
});

const jsonHeaders = { "Content-Type": "application/json" };

async function postUpdate(ext_temp: unknown) {
	return app.request("/update", {
		method: "POST",
		headers: jsonHeaders,
		body: JSON.stringify({ id: ULID, ext_temp }),
	});
}

async function postAction(body: Record<string, unknown>) {
	return app.request("/action", {
		method: "POST",
		headers: jsonHeaders,
		body: JSON.stringify({ ids: [ULID], ...body }),
	});
}

describe("Hospitality temperature range constants", () => {
	test("uses -20 to 70 inclusive", () => {
		expect(HOSPITALITY_TEMP_MIN).toBe(-20);
		expect(HOSPITALITY_TEMP_MAX).toBe(70);
	});
});

describe("Hospitality update ext_temp validation", () => {
	test("accepts omitted, in-range, boundary, and numeric-string values", async () => {
		updateCalls = 0;
		for (const value of [undefined, -20, 30, 70, 0, 4.5, 25, "25", "70"]) {
			const body: Record<string, unknown> = { id: ULID };
			if (value !== undefined) body.ext_temp = value;
			const res = await app.request("/update", {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(200);
		}
		expect(updateCalls).toBe(9);
	});

	test("rejects out-of-range and non-numeric values with 400 and no write", async () => {
		updateCalls = 0;
		const invalidValues: unknown[] = [
			-20.1,
			70.1,
			999,
			-999,
			null,
			"",
			"   ",
			"abc",
			true,
			false,
			[],
			{},
		];
		for (const value of invalidValues) {
			const res = await postUpdate(value);
			expect(res.status).toBe(400);
		}
		expect(updateCalls).toBe(0);
	});
});

describe("Hospitality action temperature validation", () => {
	test("accepts zone1, zone2, ext temperatures in range", async () => {
		actionCalls = 0;
		const res = await postAction({ zone1_temp: -20, zone2_temp: 70, ext_temp: 0 });
		expect(res.status).toBe(200);
		const json = (await res.json()) as any;
		expect(json.data.zone1_temp).toBe(-20);
		expect(json.data.zone2_temp).toBe(70);
		expect(json.data.ext_temp).toBe(0);
		expect(actionCalls).toBe(1);
	});

	test("rejects each invalid temperature field with 400 and no handler call", async () => {
		actionCalls = 0;
		const invalidBodies = [
			{ zone1_temp: -20.1 },
			{ zone1_temp: 70.1 },
			{ zone1_temp: null },
			{ zone1_temp: "" },
			{ zone2_temp: -21 },
			{ zone2_temp: 71 },
			{ zone2_temp: " " },
			{ ext_temp: 100 },
			{ ext_temp: -100 },
			{ ext_temp: true },
			{ zone1_temp: 10, zone2_temp: 10, ext_temp: 70.1 },
		];
		for (const body of invalidBodies) {
			const res = await postAction(body);
			expect(res.status).toBe(400);
		}
		expect(actionCalls).toBe(0);
	});
});

describe("Hospitality list temperature filters remain filter inputs", () => {
	test("accepts out-of-range filter bounds without treating them as writes", async () => {
		listCalls = 0;
		const res = await app.request(
			"/list?zone1_min=-50&zone1_max=100&ext_min=-100&ext_max=100",
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as any;
		expect(json.data.zone1_min).toBe(-50);
		expect(json.data.ext_max).toBe(100);
		expect(listCalls).toBe(1);
	});
});
