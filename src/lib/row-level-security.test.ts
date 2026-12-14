import { afterAll, expect, test } from "@jest/globals";
import { prisma } from "./db.ts";

afterAll(() => prisma.$disconnect());

// Supabase serves every public table to anyone with the project's public key unless row-level
// security is on. Every migration that adds a table must enable it; this catches one that forgot.
test("row-level security is on for every table", async () => {
  const open = await prisma.$queryRaw<{ table: string }[]>`
    SELECT c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity ORDER BY 1`;
  expect(open).toEqual([]);
});
