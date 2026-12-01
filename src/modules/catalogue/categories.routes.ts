import { Router } from "express";
import { prisma } from "../../lib/db.ts";

export const categoriesRouter = Router();

/**
 * Active category groups with their active categories, in display order. Owners fill in each
 * category's `specSchema` when listing. Changes rarely, so browsers and CDNs may cache it briefly.
 */
categoriesRouter.get("/categories", async (_req, res) => {
  const groups = await prisma.categoryGroup.findMany({
    where: { isActive: true },
    orderBy: [{ position: "asc" }, { name: "asc" }],
    select: {
      slug: true,
      name: true,
      categories: {
        where: { isActive: true },
        orderBy: [{ position: "asc" }, { name: "asc" }],
        select: { id: true, slug: true, name: true, specSchema: true, rulesNote: true },
      },
    },
  });

  res.set("Cache-Control", "public, max-age=300");
  res.json({ data: groups.filter((group) => group.categories.length > 0) });
});
