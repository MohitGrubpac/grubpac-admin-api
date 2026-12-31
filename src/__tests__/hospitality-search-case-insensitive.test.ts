import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
	normalizeSearchQuery,
	insensitiveContains,
	isPostgresDatabaseUrl,
} from "@/utils/prisma-search.ts";
import {
	HOSPITALITY_SEARCH_QUERY_MAX,
	buildHospitalityBoxSearchOr,
	hospitalityContainsStringFilter,
	normalizeHospitalitySearchQuery,
} from "@/modules/hospitality/utils/hospitality-search.ts";
import { buildHospitalityFloorSearchWhere } from "@/db/actions/floor.actions.ts";
import { buildHospitalityBoxWhere } from "@/db/actions/hospitality/box.actions.ts";
import { buildListWhere } from "@/db/actions/hospitality-notification.actions.ts";
import { buildFaqQuestionSearchOr } from "@/db/actions/faq.actions.ts";
import { buildFaqCategorySearchOr } from "@/db/actions/faq-category.actions.ts";

const originalDatabaseUrl = process.env.DATABASE_URL;
const POSTGRES_URL = "postgresql://user:pass@localhost:5432/test";

function setDialect(url: string | undefined) {
	if (url === undefined) {
		delete process.env.DATABASE_URL;
	} else {
		process.env.DATABASE_URL = url;
	}
}

describe("Shared Prisma search helper", () => {
	beforeEach(() => setDialect(POSTGRES_URL));
	afterAll(() => setDialect(originalDatabaseUrl));

	test("detects PostgreSQL database URLs", () => {
		expect(isPostgresDatabaseUrl("postgresql://localhost/db")).toBe(true);
		expect(isPostgresDatabaseUrl("postgres://localhost/db")).toBe(true);
		expect(isPostgresDatabaseUrl("mysql://localhost/db")).toBe(false);
		expect(isPostgresDatabaseUrl("mariadb://localhost/db")).toBe(false);
	});

	test("normalizes whitespace, blank values, and caps length", () => {
		expect(normalizeSearchQuery("  lobby  ")).toBe("lobby");
		expect(normalizeSearchQuery("   ")).toBeUndefined();
		expect(normalizeSearchQuery("")).toBeUndefined();
		expect(normalizeSearchQuery(undefined)).toBeUndefined();
		expect(normalizeSearchQuery("abcdef", 3)).toBe("abc");
		expect(normalizeSearchQuery("a".repeat(250), 200)?.length).toBe(200);
	});

	test("returns contains + mode insensitive on PostgreSQL", () => {
		expect(insensitiveContains("Billing")).toEqual({
			contains: "Billing",
			mode: "insensitive",
		});
	});

	test("omits mode on MySQL/MariaDB", () => {
		setDialect("mysql://user:pass@localhost:3306/test");
		const filter = insensitiveContains("Billing") as Record<string, unknown>;
		expect(filter).toEqual({ contains: "Billing" });
		expect("mode" in filter).toBe(false);
	});
});

describe("Hospitality search helper", () => {
	beforeEach(() => setDialect(POSTGRES_URL));
	afterAll(() => setDialect(originalDatabaseUrl));

	test("trims and caps Hospitality queries at 200 chars", () => {
		expect(HOSPITALITY_SEARCH_QUERY_MAX).toBe(200);
		expect(normalizeHospitalitySearchQuery("  Main Lobby  ")).toBe("Main Lobby");
		expect(normalizeHospitalitySearchQuery("   ")).toBeUndefined();
		expect(normalizeHospitalitySearchQuery("x".repeat(240))?.length).toBe(200);
	});

	test("builds case-insensitive contains OR for name, display id, room", () => {
		expect(buildHospitalityBoxSearchOr(" gp-12 ")).toEqual([
			{ name: { contains: "gp-12", mode: "insensitive" } },
			{ box_display_id: { contains: "gp-12", mode: "insensitive" } },
			{
				hospitality_floor_boxes: {
					some: { room: { contains: "gp-12", mode: "insensitive" } },
				},
			},
		]);
		expect(buildHospitalityBoxSearchOr("   ")).toBeUndefined();
		expect(hospitalityContainsStringFilter("device")).toEqual({
			contains: "device",
			mode: "insensitive",
		});
	});

	test("keeps special characters as literal substring values", () => {
		const value = "50%_[]+(C++)";
		expect(hospitalityContainsStringFilter(value)).toEqual({
			contains: value,
			mode: "insensitive",
		});
	});

	test("omits mode on MySQL/MariaDB", () => {
		setDialect("mariadb://user:pass@localhost:3306/test");
		const orClause = buildHospitalityBoxSearchOr("lobby") as any[];
		expect(orClause[0]).toEqual({ name: { contains: "lobby" } });
		expect("mode" in orClause[0].name).toBe(false);
	});
});

describe("Hospitality filter builders — case-insensitive search and tenant isolation", () => {
	beforeEach(() => setDialect(POSTGRES_URL));
	afterAll(() => setDialect(originalDatabaseUrl));

	test("floor list/search keeps client scope and matches name by substring", () => {
		const where = buildHospitalityFloorSearchWhere({
			client_id: "client-A",
			query: " LOBBY ",
			status: "all",
		});
		expect(where).toEqual({
			client_id: "client-A",
			status: undefined,
			name: { contains: "LOBBY", mode: "insensitive" },
		});

		const activeWhere = buildHospitalityFloorSearchWhere({
			client_id: "client-A",
			query: "ain lob",
		});
		expect(activeWhere.client_id).toBe("client-A");
		expect(activeWhere.status).toEqual({ not: "suspended" });
		expect(activeWhere.name).toEqual({ contains: "ain lob", mode: "insensitive" });

		const suspendedWhere = buildHospitalityFloorSearchWhere({
			client_id: "client-A",
			query: "   ",
			status: "suspended",
		});
		expect(suspendedWhere.status).toBe("suspended");
		expect(suspendedWhere.name).toBeUndefined();
	});

	test("box filter keeps client + vertical outside search OR and composes other OR filters", () => {
		const where = buildHospitalityBoxWhere({
			client_id: "client-A",
			vertical_id: "vertical-H",
			query: " settings ",
			status: "active",
			power_status: "offline",
		});

		expect(where.client_id).toBe("client-A");
		expect(where.vertical_id).toBe("vertical-H");
		expect(where.status).toBe("active");
		expect(where.OR).toEqual([
			{ name: { contains: "settings", mode: "insensitive" } },
			{ box_display_id: { contains: "settings", mode: "insensitive" } },
			{
				hospitality_floor_boxes: {
					some: { room: { contains: "settings", mode: "insensitive" } },
				},
			},
		]);
		// Existing power_status OR branch is preserved in AND, not overwritten.
		expect(Array.isArray(where.AND)).toBe(true);
		expect((where.AND as any[]).some((clause) => Array.isArray(clause.OR))).toBe(true);

		const blank = buildHospitalityBoxWhere({
			client_id: "client-A",
			vertical_id: "vertical-H",
			query: "   ",
		});
		expect(blank.client_id).toBe("client-A");
		expect(blank.vertical_id).toBe("vertical-H");
		expect(blank.OR).toBeUndefined();
	});

	test("notification filter keeps client + vertical outside OR and searches four fields", () => {
		const where = buildListWhere({
			client_id: "client-A",
			vertical_id: "vertical-H",
			search: " SETTINGS ",
			is_dismissed: false,
		});

		expect(where.client_id).toBe("client-A");
		expect(where.vertical_id).toBe("vertical-H");
		expect(where.is_dismissed).toBe(false);
		expect(where.OR).toEqual([
			{ title: { contains: "SETTINGS", mode: "insensitive" } },
			{ description: { contains: "SETTINGS", mode: "insensitive" } },
			{ box_name: { contains: "SETTINGS", mode: "insensitive" } },
			{ restaurant_name: { contains: "SETTINGS", mode: "insensitive" } },
		]);

		const blank = buildListWhere({
			client_id: "client-A",
			vertical_id: "vertical-H",
			search: "   ",
		});
		expect(blank.client_id).toBe("client-A");
		expect(blank.vertical_id).toBe("vertical-H");
		expect(blank.OR).toBeUndefined();
		expect(blank.is_dismissed).toBe(false);
	});

	test("FAQ question search is case-insensitive only for Hospitality opt-in", () => {
		expect(buildFaqQuestionSearchOr(" billing ", true)).toEqual([
			{ question: { contains: "billing", mode: "insensitive" } },
			{ answer: { contains: "billing", mode: "insensitive" } },
			{ categories: { some: { category: { name: { contains: "billing", mode: "insensitive" } } } } },
			{
				categories: {
					some: { category: { description: { contains: "billing", mode: "insensitive" } } },
				},
			},
		]);
		expect(buildFaqQuestionSearchOr("   ", true)).toBeUndefined();

		const legacy = buildFaqQuestionSearchOr("billing") as any[];
		expect(legacy).toHaveLength(3);
		expect(legacy[0]).toEqual({ question: { contains: "billing" } });
		expect("mode" in legacy[0].question).toBe(false);
		expect(buildFaqQuestionSearchOr("   ")).toBeUndefined();
	});

	test("FAQ category search is case-insensitive only for Hospitality opt-in", () => {
		expect(buildFaqCategorySearchOr(" Billing ", { insensitiveSearch: true })).toEqual([
			{ name: { contains: "Billing", mode: "insensitive" } },
			{ description: { contains: "Billing", mode: "insensitive" } },
		]);
		expect(
			buildFaqCategorySearchOr("Billing", {
				insensitiveSearch: true,
				includeQuestions: true,
			}),
		).toEqual([
			{ name: { contains: "Billing", mode: "insensitive" } },
			{ description: { contains: "Billing", mode: "insensitive" } },
			{ questions: { some: { question: { question: { contains: "Billing", mode: "insensitive" } } } } },
			{ questions: { some: { question: { answer: { contains: "Billing", mode: "insensitive" } } } } },
		]);
		expect(buildFaqCategorySearchOr("   ", { insensitiveSearch: true })).toBeUndefined();

		const legacy = buildFaqCategorySearchOr("Billing") as any[];
		expect(legacy[0]).toEqual({ name: { contains: "Billing" } });
		expect("mode" in legacy[0].name).toBe(false);
	});

	test("Hospitality source files no longer use prefix startsWith search", async () => {
		for (const path of [
			"src/modules/hospitality/utils/hospitality-search.ts",
			"src/db/actions/floor.actions.ts",
			"src/db/actions/hospitality/box.actions.ts",
			"src/db/actions/hospitality-notification.actions.ts",
		]) {
			const src = await Bun.file(path).text();
			expect(src).not.toContain("hospitalityPrefixStringFilter");
			expect(src).not.toMatch(/startsWith:\s*/);
		}
	});
});
