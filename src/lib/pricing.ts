/**
 * All rental price maths, as pure functions (ADR 0003 in the web repo). Mirrors the web app's
 * src/lib/pricing.ts, but in paise. The server's quote is the one charged; the web copy is for display.
 */
import type { Handover } from "../generated/prisma/enums.ts";

/** Charged to the renter on top of the rent (PRD). */
export const SERVICE_FEE_RATE = 0.1;

/** Per-day rates in paise for 1–2, 3–6 and 7+ days. */
export type PriceTiers = { oneDay: number; threePlus: number; sevenPlus: number };

export type Quote = {
  days: number;
  ratePaise: number;
  rentPaise: number;
  serviceFeePaise: number;
  deliveryFeePaise: number;
  depositPaise: number;
  totalPaise: number;
};

/** The per-day rate for a rental of `days` days. */
export function dayRate(prices: PriceTiers, days: number): number {
  if (days >= 7) return prices.sevenPlus;
  if (days >= 3) return prices.threePlus;
  return prices.oneDay;
}

/** Days, tier rate and rent: what search results show for chosen dates. */
export function rentFor(prices: PriceTiers, days: number) {
  const ratePaise = dayRate(prices, days);
  return { days, ratePaise, rentPaise: ratePaise * days };
}

/** The full price for a rental. `deliveryFeePaise` is the item's fee (null = pickup only). */
export function quote(
  item: { prices: PriceTiers; depositPaise: number; deliveryFeePaise: number | null },
  days: number,
  handover: Handover,
): Quote {
  const { ratePaise, rentPaise } = rentFor(item.prices, days);
  const serviceFeePaise = Math.round(rentPaise * SERVICE_FEE_RATE);
  const deliveryFeePaise = handover === "delivery" ? (item.deliveryFeePaise ?? 0) : 0;
  return {
    days,
    ratePaise,
    rentPaise,
    serviceFeePaise,
    deliveryFeePaise,
    depositPaise: item.depositPaise,
    totalPaise: rentPaise + serviceFeePaise + deliveryFeePaise + item.depositPaise,
  };
}

/** Kept from the owner's rent (data model: commission_paise). */
export const COMMISSION_RATE = 0.05;

export const commissionOf = (rentPaise: number) => Math.round(rentPaise * COMMISSION_RATE);
