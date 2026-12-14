import type { Prisma } from "../../generated/prisma/client.ts";
import { prisma } from "../../lib/db.ts";
import { fromDbDate } from "../../lib/dates.ts";
import { orderByKeys, pageOf, type SortKey, whereAfter } from "../../lib/pagination.ts";
import { isUuid } from "../../lib/validate.ts";
import { bookingNotFound, expireStaleBookings } from "../bookings/bookings.service.ts";
import { mediaUrl } from "../items/items.service.ts";
import type { AdminBookingsQuery, AdminDisputesQuery } from "./admin.schemas.ts";

const NEWEST_FIRST = [
  { field: "createdAt", dir: "desc", type: "date" },
  { field: "id", dir: "desc", type: "uuid" },
] as const satisfies readonly SortKey[];

const partySelect = { id: true, name: true, email: true, phone: true, blockedAt: true } satisfies Prisma.UserSelect;

const adminBookingSelect = {
  id: true,
  code: true,
  status: true,
  startDate: true,
  endDate: true,
  days: true,
  handover: true,
  totalPaise: true,
  depositPaise: true,
  expiresAt: true,
  createdAt: true,
  item: { select: { id: true, slug: true, title: true, area: true, photos: { select: { s3Key: true }, orderBy: { position: "asc" }, take: 1 } } },
  renter: { select: partySelect },
  owner: { select: partySelect },
  dispute: { select: { status: true } },
} satisfies Prisma.BookingSelect;

type AdminBookingRow = Prisma.BookingGetPayload<{ select: typeof adminBookingSelect }>;
type PartyRow = Prisma.UserGetPayload<{ select: typeof partySelect }>;

const toParty = (user: PartyRow) => ({ id: user.id, name: user.name, email: user.email, phone: user.phone, blocked: user.blockedAt !== null });

function toAdminBooking(row: AdminBookingRow) {
  const cover = row.item.photos[0];
  return {
    id: row.id,
    code: row.code,
    status: row.status,
    from: fromDbDate(row.startDate),
    to: fromDbDate(row.endDate),
    days: row.days,
    handover: row.handover,
    totalPaise: row.totalPaise,
    depositPaise: row.depositPaise,
    /** Requested: when the owner's time to answer runs out. Approved: when the renter's time to pay runs out. */
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    item: { id: row.item.id, slug: row.item.slug, title: row.item.title, area: row.item.area, coverPhotoUrl: cover ? mediaUrl(cover.s3Key) : null },
    renter: toParty(row.renter),
    owner: toParty(row.owner),
    disputeStatus: row.dispute?.status ?? null,
  };
}

/** Every booking, newest first, for support: ?status=&q=&limit=&cursor= → { data, nextCursor }. */
export async function listAdminBookings(query: AdminBookingsQuery) {
  // Requests and approvals whose time ran out show as expired, as they do for renters and owners.
  await expireStaleBookings();
  const after = whereAfter<Prisma.BookingWhereInput>(NEWEST_FIRST, query.cursor);
  const where: Prisma.BookingWhereInput = {
    ...(query.status && { status: query.status }),
    ...(query.q && {
      OR: [
        { code: { contains: query.q, mode: "insensitive" } },
        { item: { title: { contains: query.q, mode: "insensitive" } } },
        { renter: { email: { contains: query.q, mode: "insensitive" } } },
        { owner: { email: { contains: query.q, mode: "insensitive" } } },
      ],
    }),
  };
  const rows = await prisma.booking.findMany({
    where: after ? { AND: [where, after] } : where,
    orderBy: orderByKeys(NEWEST_FIRST),
    take: query.limit + 1,
    select: adminBookingSelect,
  });
  const { page, nextCursor } = pageOf(NEWEST_FIRST, rows, query.limit);
  return { data: page.map(toAdminBooking), nextCursor };
}

const adminBookingDetailSelect = {
  ...adminBookingSelect,
  ratePaise: true,
  rentPaise: true,
  serviceFeePaise: true,
  deliveryFeePaise: true,
  commissionPaise: true,
  lateFeePaise: true,
  deliveryAddress: true,
  approvedAt: true,
  paidAt: true,
  pickedUpAt: true,
  returnedAt: true,
  completedAt: true,
  cancelledAt: true,
  cancelledBy: true,
  cancelReason: true,
  dispute: {
    select: { openedBy: true, reason: true, claimPaise: true, status: true, ownerKeepsPaise: true, resolutionNote: true, createdAt: true, resolvedAt: true },
  },
  events: {
    select: { fromStatus: true, toStatus: true, note: true, createdAt: true, actor: { select: { id: true, name: true, role: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  },
  payments: {
    select: { kind: true, amountPaise: true, status: true, note: true, failureReason: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  },
  handoverPhotos: { select: { id: true, stage: true, s3Key: true, takenAt: true, uploadedBy: true }, orderBy: [{ takenAt: "asc" }, { id: "asc" }] },
} satisfies Prisma.BookingSelect;

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** One booking with its money, history and dispute: GET /admin/bookings/:id. */
export async function getAdminBooking(id: string) {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id });
  const row = await prisma.booking.findUnique({ where: { id }, select: adminBookingDetailSelect });
  if (!row) throw bookingNotFound();
  return {
    ...toAdminBooking(row),
    disputeStatus: row.dispute?.status ?? null,
    prices: {
      ratePaise: row.ratePaise,
      rentPaise: row.rentPaise,
      serviceFeePaise: row.serviceFeePaise,
      deliveryFeePaise: row.deliveryFeePaise,
      depositPaise: row.depositPaise,
      lateFeePaise: row.lateFeePaise,
      commissionPaise: row.commissionPaise,
      totalPaise: row.totalPaise,
      payoutPaise: row.rentPaise - row.commissionPaise,
    },
    deliveryAddress: row.deliveryAddress,
    times: {
      approvedAt: iso(row.approvedAt),
      paidAt: iso(row.paidAt),
      pickedUpAt: iso(row.pickedUpAt),
      returnedAt: iso(row.returnedAt),
      completedAt: iso(row.completedAt),
      cancelledAt: iso(row.cancelledAt),
    },
    cancellation: row.cancelledAt
      ? { by: row.cancelledBy === row.renter.id ? "renter" : row.cancelledBy === row.owner.id ? "owner" : "admin_or_system", reason: row.cancelReason }
      : null,
    dispute: row.dispute && {
      ...row.dispute,
      openedBy: row.dispute.openedBy === row.renter.id ? "renter" : "owner",
      createdAt: row.dispute.createdAt.toISOString(),
      resolvedAt: iso(row.dispute.resolvedAt),
    },
    events: row.events.map((event) => ({
      from: event.fromStatus,
      to: event.toStatus,
      note: event.note,
      at: event.createdAt.toISOString(),
      actor: event.actor && { id: event.actor.id, name: event.actor.name, role: event.actor.role },
    })),
    payments: row.payments.map((payment) => ({ ...payment, createdAt: payment.createdAt.toISOString() })),
    /** Pickup and return photos from both sides: the evidence for a dispute. */
    photos: row.handoverPhotos.map((photo) => ({
      id: photo.id,
      stage: photo.stage,
      url: mediaUrl(photo.s3Key),
      takenAt: photo.takenAt.toISOString(),
      by: photo.uploadedBy === row.renter.id ? "renter" : "owner",
    })),
  };
}

const OLDEST_FIRST = [
  { field: "createdAt", dir: "asc", type: "date" },
  { field: "id", dir: "asc", type: "uuid" },
] as const satisfies readonly SortKey[];

const adminDisputeSelect = {
  id: true,
  openedBy: true,
  reason: true,
  claimPaise: true,
  status: true,
  ownerKeepsPaise: true,
  createdAt: true,
  resolvedAt: true,
  booking: { select: { ...adminBookingSelect, lateFeePaise: true } },
} satisfies Prisma.DisputeSelect;

/** Disputes to decide: GET /admin/disputes?status=open|resolved&limit=&cursor= → { data, nextCursor }. */
export async function listAdminDisputes(query: AdminDisputesQuery) {
  const order = query.status === "open" ? OLDEST_FIRST : NEWEST_FIRST;
  const after = whereAfter<Prisma.DisputeWhereInput>(order, query.cursor);
  const where: Prisma.DisputeWhereInput = { status: query.status };
  const rows = await prisma.dispute.findMany({
    where: after ? { AND: [where, after] } : where,
    orderBy: orderByKeys(order),
    take: query.limit + 1,
    select: adminDisputeSelect,
  });
  const { page, nextCursor } = pageOf(order, rows, query.limit);
  return {
    data: page.map((row) => ({
      ...toAdminBooking(row.booking),
      lateFeePaise: row.booking.lateFeePaise,
      dispute: {
        status: row.status,
        openedBy: row.openedBy === row.booking.renter.id ? "renter" : "owner",
        reason: row.reason,
        claimPaise: row.claimPaise,
        ownerKeepsPaise: row.ownerKeepsPaise,
        createdAt: row.createdAt.toISOString(),
        resolvedAt: iso(row.resolvedAt),
      },
    })),
    nextCursor,
  };
}
