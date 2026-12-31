import type { Prisma } from "@/db/types";

/**
 * Shared case-insensitive search helper.
 *
 * Contract:
 * - Free-text search is case-insensitive substring matching (`contains`).
 * - Stored data is never lowercased; matching happens in the database.
 * - Exact filters (ids, status, enums, ownership) remain unchanged.
 * - Blank or whitespace-only queries mean "no search filter".
 *
 * Dialect handling:
 * - PostgreSQL: `{ contains, mode: "insensitive" }` (maps to ILIKE).
 * - MySQL/MariaDB: `{ contains }` only; case-insensitivity depends on the
 *   column collation (expected `_ci`). `mode` is not valid on those engines.
 *
 * This module intentionally avoids importing the Prisma client so it stays
 * dependency-free and cannot create a circular import.
 */
export const DEFAULT_SEARCH_QUERY_MAX_LENGTH = 200;

export function isPostgresDatabaseUrl(url?: string | null): boolean {
	const value = (url ?? process.env.DATABASE_URL ?? "").trim().toLowerCase();
	return value.startsWith("postgresql://") || value.startsWith("postgres://");
}

export function normalizeSearchQuery(
	value?: string | null,
	maxLength: number = DEFAULT_SEARCH_QUERY_MAX_LENGTH,
): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}
	const safeMax = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : DEFAULT_SEARCH_QUERY_MAX_LENGTH;
	return trimmed.slice(0, safeMax);
}

export function insensitiveContains(value: string): Prisma.StringFilter {
	return isPostgresDatabaseUrl()
		? { contains: value, mode: "insensitive" }
		: { contains: value };
}
