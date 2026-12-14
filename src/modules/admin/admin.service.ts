import type { Prisma } from "../../generated/prisma/client.ts";
import { runInBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { sendEmail } from "../../lib/mailer.ts";
import { orderByKeys, pageOf, type SortKey, whereAfter } from "../../lib/pagination.ts";
import { isUuid } from "../../lib/validate.ts";
import { itemNotFound } from "../items/items.service.ts";
import { listingBaseSelect, STRIKE_LIMIT, toListingBase } from "../items/owner-items.service.ts";
import type { AdminItemsQuery, AdminReportsQuery, AdminUsersQuery } from "./admin.schemas.ts";
import { itemApprovedMessage, itemRejectedMessage } from "./emails.ts";

const userNotFound = () => new HttpError(404, "NOT_FOUND", "User not found.");

const adminItemSelect = {
  ...listingBaseSelect,
  owner: {
    select: {
      id: true,
      email: true,
      name: true,
      phone: true,
      area: true,
      kycStatus: true,
      strikes: true,
      blockedAt: true,
      deletedAt: true,
    },
  },
  _count: { select: { reports: true } },
} satisfies Prisma.ItemSelect;

type AdminItemRow = Prisma.ItemGetPayload<{ select: typeof adminItemSelect }>;

function toAdminItem(item: AdminItemRow) {
  return {
    ...toListingBase(item),
    reportCount: item._count.reports,
    owner: {
      id: item.owner.id,
      email: item.owner.email,
      name: item.owner.name,
      phone: item.owner.phone,
      area: item.owner.area,
      kycStatus: item.owner.kycStatus,
      strikes: item.owner.strikes,
      blocked: item.owner.blockedAt !== null,
      deleted: item.owner.deletedAt !== null,
    },
  };
}

async function lockActiveItem<T extends Prisma.ItemSelect>(tx: Prisma.TransactionClient, id: string, select: T) {
  await tx.$queryRaw`SELECT 1 FROM items WHERE id = ${id}::uuid FOR UPDATE`;
  const item = await tx.item.findFirst({ where: { id, deletedAt: null }, select });
  if (!item) throw itemNotFound();
  return item;
}

async function lockActiveUser<T extends Prisma.UserSelect>(tx: Prisma.TransactionClient, id: string, select: T) {
  await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${id}::uuid FOR UPDATE`;
  const user = await tx.user.findFirst({ where: { id, deletedAt: null }, select });
  if (!user) throw userNotFound();
  return user;
}

/** The moderation queue is oldest first. */
const QUEUE_ORDER = [
  { field: "createdAt", dir: "asc", type: "date" },
  { field: "id", dir: "asc", type: "uuid" },
] as const satisfies readonly SortKey[];
const NEWEST_FIRST = [
  { field: "createdAt", dir: "desc", type: "date" },
  { field: "id", dir: "desc", type: "uuid" },
] as const satisfies readonly SortKey[];

export async function listAdminItems(query: AdminItemsQuery) {
  const after = whereAfter<Prisma.ItemWhereInput>(QUEUE_ORDER, query.cursor);
  const rows = await prisma.item.findMany({
    where: { status: query.status, deletedAt: null, ...(after && { AND: [after] }) },
    orderBy: orderByKeys(QUEUE_ORDER),
    take: query.limit + 1,
    select: { ...adminItemSelect, createdAt: true },
  });

  const { page, nextCursor } = pageOf(QUEUE_ORDER, rows, query.limit);
  return { data: page.map(toAdminItem), nextCursor };
}

export async function approveItem(id: string) {
  if (!isUuid(id)) throw itemNotFound();
  const updated = await prisma.$transaction(async (tx) => {
    const item = await lockActiveItem(tx, id, {
      status: true,
      owner: { select: { blockedAt: true, deletedAt: true, strikes: true } },
    });
    if (item.status !== "pending_review" && item.status !== "rejected") {
      throw new HttpError(409, "INVALID_TRANSITION", "Only a pending or rejected listing can be approved.");
    }
    if (item.owner.blockedAt || item.owner.deletedAt) {
      throw new HttpError(409, "INVALID_TRANSITION", "Cannot approve a listing whose owner is blocked or deleted.");
    }
    if (item.owner.strikes >= STRIKE_LIMIT) {
      throw new HttpError(409, "OWNER_SUSPENDED", `This owner has ${STRIKE_LIMIT} strikes, so their listings stay off the site.`);
    }
    return tx.item.update({
      where: { id },
      data: { status: "live", rejectionReason: null },
      select: adminItemSelect,
    });
  });

  runInBackground("item approved email", () =>
    sendEmail(itemApprovedMessage(updated.owner.email, updated.title, updated.slug)),
  );
  return toAdminItem(updated);
}

export async function rejectItem(id: string, reason: string) {
  if (!isUuid(id)) throw itemNotFound();
  const updated = await prisma.$transaction(async (tx) => {
    const item = await lockActiveItem(tx, id, { status: true });
    if (item.status !== "pending_review" && item.status !== "live" && item.status !== "paused") {
      throw new HttpError(409, "INVALID_TRANSITION", "This listing cannot be rejected from its current status.");
    }
    return tx.item.update({
      where: { id },
      data: { status: "rejected", rejectionReason: reason },
      select: adminItemSelect,
    });
  });

  runInBackground("item rejected email", () =>
    sendEmail(itemRejectedMessage(updated.owner.email, updated.title, reason)),
  );
  return toAdminItem(updated);
}

export async function blockUser(targetUserId: string, adminUserId: string) {
  if (!isUuid(targetUserId)) throw userNotFound();
  if (targetUserId === adminUserId) {
    throw new HttpError(409, "CANNOT_BLOCK_SELF", "You can't block your own account.");
  }

  return prisma.$transaction(async (tx) => {
    const user = await lockActiveUser(tx, targetUserId, { id: true, blockedAt: true, role: true });
    // One admin can't lock out another: demote the account first (outside the API).
    if (user.role === "admin") throw new HttpError(409, "CANNOT_BLOCK_ADMIN", "Admin accounts can't be blocked.");

    const now = user.blockedAt ?? new Date();
    const cancelAt = new Date();
    const saved = await tx.user.update({ where: { id: user.id }, data: { blockedAt: now }, select: { id: true, blockedAt: true } });
    const paused = await tx.item.updateMany({ where: { ownerId: user.id, status: "live", deletedAt: null }, data: { status: "paused" } });
    const openRequests = await tx.booking.findMany({
      where: { status: "requested", OR: [{ renterId: user.id }, { ownerId: user.id }] },
      select: { id: true },
    });
    if (openRequests.length > 0) {
      const ids = openRequests.map((booking) => booking.id);
      const reason = "Account blocked by admin";
      await tx.booking.updateMany({
        where: { id: { in: ids } },
        data: { status: "cancelled", cancelledAt: cancelAt, cancelledBy: adminUserId, cancelReason: reason },
      });
      await tx.bookingEvent.createMany({
        data: ids.map((bookingId) => ({
          bookingId,
          actorId: adminUserId,
          fromStatus: "requested",
          toStatus: "cancelled",
          note: reason,
        })),
      });
    }
    await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: cancelAt } });

    return {
      id: saved.id,
      blocked: true,
      blockedAt: saved.blockedAt?.toISOString() ?? now.toISOString(),
      pausedItems: paused.count,
      cancelledBookings: openRequests.length,
    };
  });
}

export async function unblockUser(targetUserId: string) {
  if (!isUuid(targetUserId)) throw userNotFound();
  return prisma.$transaction(async (tx) => {
    const user = await lockActiveUser(tx, targetUserId, { id: true });

    const saved = await tx.user.update({
      where: { id: user.id },
      data: { blockedAt: null },
      select: { id: true, blockedAt: true },
    });
    return { id: saved.id, blocked: false, blockedAt: null };
  });
}

// ── Reports ──────────────────────────────────────────────────────────────────

const reportSelect = {
  id: true,
  reason: true,
  details: true,
  createdAt: true,
  reporter: { select: { id: true, email: true, name: true, blockedAt: true } },
  item: { select: { id: true, slug: true, title: true, status: true, deletedAt: true, ownerId: true } },
} satisfies Prisma.ItemReportSelect;

type ReportRow = Prisma.ItemReportGetPayload<{ select: typeof reportSelect }>;

function toAdminReport(row: ReportRow) {
  return {
    id: row.id,
    reason: row.reason,
    details: row.details,
    createdAt: row.createdAt.toISOString(),
    reporter: { id: row.reporter.id, email: row.reporter.email, name: row.reporter.name, blocked: row.reporter.blockedAt !== null },
    item: {
      id: row.item.id,
      slug: row.item.slug,
      title: row.item.title,
      status: row.item.status,
      ownerId: row.item.ownerId,
      deleted: row.item.deletedAt !== null,
    },
  };
}

async function pageOfReports(where: Prisma.ItemReportWhereInput, query: AdminReportsQuery) {
  const after = whereAfter<Prisma.ItemReportWhereInput>(NEWEST_FIRST, query.cursor);
  const rows = await prisma.itemReport.findMany({
    where: { ...where, ...(query.reason && { reason: query.reason }), ...(after && { AND: [after] }) },
    orderBy: orderByKeys(NEWEST_FIRST),
    take: query.limit + 1,
    select: { ...reportSelect, createdAt: true },
  });
  const { page, nextCursor } = pageOf(NEWEST_FIRST, rows, query.limit);
  return { data: page.map(toAdminReport), nextCursor };
}

/** GET /admin/reports: every report, newest first, with its listing and reporter. */
export function listAdminReports(query: AdminReportsQuery) {
  return pageOfReports({}, query);
}

/** GET /admin/items/:id/reports: the reports on one listing (deleted listings included). */
export async function listItemReports(itemId: string, query: AdminReportsQuery) {
  if (!isUuid(itemId)) throw itemNotFound();
  const item = await prisma.item.findUnique({ where: { id: itemId }, select: { id: true } });
  if (!item) throw itemNotFound();
  return pageOfReports({ itemId }, query);
}

// ── Users ────────────────────────────────────────────────────────────────────

const adminUserSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  area: true,
  kycStatus: true,
  strikes: true,
  emailVerifiedAt: true,
  phoneVerifiedAt: true,
  googleSub: true,
  blockedAt: true,
  createdAt: true,
  _count: { select: { items: { where: { deletedAt: null } }, itemReports: true } },
} satisfies Prisma.UserSelect;

type AdminUserRow = Prisma.UserGetPayload<{ select: typeof adminUserSelect }>;

function toAdminUser(user: AdminUserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    role: user.role,
    area: user.area,
    kycStatus: user.kycStatus,
    strikes: user.strikes,
    emailVerified: user.emailVerifiedAt !== null,
    phoneVerified: user.phoneVerifiedAt !== null,
    googleConnected: user.googleSub !== null,
    blocked: user.blockedAt !== null,
    blockedAt: user.blockedAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    listingCount: user._count.items,
    reportsMade: user._count.itemReports,
  };
}

/**
 * GET /admin/users: newest accounts first; `q` matches part of the email, name or phone (any case).
 * Deleted accounts are left out.
 */
export async function listAdminUsers(query: AdminUsersQuery) {
  const after = whereAfter<Prisma.UserWhereInput>(NEWEST_FIRST, query.cursor);
  const where: Prisma.UserWhereInput = {
    deletedAt: null,
    ...(query.status === "blocked" && { blockedAt: { not: null } }),
    ...(query.status === "active" && { blockedAt: null }),
    ...(query.role && { role: query.role }),
    ...(query.q && {
      OR: [
        { email: { contains: query.q, mode: "insensitive" } },
        { name: { contains: query.q, mode: "insensitive" } },
        { phone: { contains: query.q.replace(/[\s-]/g, "") } },
      ],
    }),
  };
  const rows = await prisma.user.findMany({
    where: after ? { AND: [where, after] } : where,
    orderBy: orderByKeys(NEWEST_FIRST),
    take: query.limit + 1,
    select: { ...adminUserSelect, createdAt: true },
  });
  const { page, nextCursor } = pageOf(NEWEST_FIRST, rows, query.limit);
  return { data: page.map(toAdminUser), nextCursor };
}
