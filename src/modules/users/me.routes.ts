import { Router } from "express";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { authOf, requireAuth } from "../../middlewares/require-auth.ts";
import { toPublicUser } from "../auth/auth.service.ts";

export const meRouter = Router();

/** The logged-in user's own profile. */
meRouter.get("/me", ...requireAuth, async (req, res) => {
  // requireAuth has already turned away blocked and deleted accounts.
  const user = await prisma.user.findUnique({ where: { id: authOf(req).userId } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  res.json(toPublicUser(user));
});
