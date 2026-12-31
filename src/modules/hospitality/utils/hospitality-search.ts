import type { Prisma } from "@/db/types";
import {
	insensitiveContains,
	normalizeSearchQuery,
} from "@/utils/prisma-search";

/**
 * Hospitality search — case-insensitive substring strategy.
 *
 * Uses the shared Prisma search helper `{ contains, mode: "insensitive" }` on
 * PostgreSQL so `name`, `box_display_id`, and assigned `room` match lowercase,
 * uppercase, mixed-case, and mid-string queries:
 * - "settings" matches "Grubpac Settings"
 * - "gp-12" matches "GP-1234"
 * - "ception" matches "Reception"
 *
 * **Limits**
 * - Queries are trimmed and capped at {@link HOSPITALITY_SEARCH_QUERY_MAX} chars.
 * - MySQL/MariaDB omits `mode` and relies on case-insensitive column collation.
 */
export const HOSPITALITY_SEARCH_QUERY_MAX = 200;

export function normalizeHospitalitySearchQuery(query?: string): string | undefined {
	return normalizeSearchQuery(query, HOSPITALITY_SEARCH_QUERY_MAX);
}

/** Case-insensitive `{ contains }` filter for a single string column. */
export function hospitalityContainsStringFilter(
	query?: string,
): Prisma.StringFilter | undefined {
	const normalized = normalizeHospitalitySearchQuery(query);
	return normalized ? insensitiveContains(normalized) : undefined;
}

/** OR clause for hospitality GrubPac list/search (name, display id, assigned room). */
export function buildHospitalityBoxSearchOr(
	query?: string,
): Prisma.boxWhereInput["OR"] | undefined {
	const filter = hospitalityContainsStringFilter(query);
	if (!filter) {
		return undefined;
	}

	return [
		{ name: filter },
		{ box_display_id: filter },
		{ hospitality_floor_boxes: { some: { room: filter } } },
	];
}
