import "server-only";
import { prisma } from "@/lib/db";
import { normalizeCart, priceCart, garmentLabel, sizeLabel, apparelTaxCents, taxLabel, DEFAULT_APPAREL_TAX_BPS, type CartLine } from "@/lib/domain/apparel";

/** Current apparel prices (falls back to $25 each if no rate config exists). */
export async function apparelPrices(): Promise<{ shirtCents: number; tankCents: number }> {
  const rate = await prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } });
  return { shirtCents: rate?.shirtPriceCents ?? 2500, tankCents: rate?.tankPriceCents ?? 2500 };
}

/** Payments that carry an apparel picker and need at least one item: the bundled
 *  season fee (PLAYER_FEE) and a standalone apparel-only order (APPAREL). */
export function apparelRequiredFor(category: string): boolean {
  return category === "PLAYER_FEE" || category === "APPAREL";
}

/** Whether this season-fee invoice covers each player's first shirt or tank. */
export async function apparelIncludedIn(payment: { category: string; seasonId: string | null }): Promise<boolean> {
  if (payment.category !== "PLAYER_FEE" || !payment.seasonId) return false;
  const season = await prisma.season.findUnique({ where: { id: payment.seasonId }, select: { uniformIncluded: true } });
  return !!season?.uniformIncluded;
}

/** The apparel sales tax rate for a payment's season. */
export async function apparelTaxBpsFor(seasonId: string | null | undefined): Promise<number> {
  if (!seasonId) return DEFAULT_APPAREL_TAX_BPS;
  const season = await prisma.season.findUnique({ where: { id: seasonId }, select: { apparelTaxBps: true } });
  return season?.apparelTaxBps ?? DEFAULT_APPAREL_TAX_BPS;
}

async function taxBpsForPayment(paymentId: string): Promise<number> {
  const p = await prisma.payment.findUnique({ where: { id: paymentId }, select: { seasonId: true } });
  return apparelTaxBpsFor(p?.seasonId);
}

/** An apparel-only order — apparel IS the whole charge (no season fee line). */
export function isApparelOnly(category: string): boolean {
  return category === "APPAREL";
}

/** Total for an apparel order (subtotal + sales tax), in cents. Used to keep an
 *  apparel-only payment's amountCents in sync with what Stripe will charge. */
export async function apparelTotalCents(paymentId: string): Promise<number> {
  const [rows, taxBps] = await Promise.all([prisma.apparelOrderItem.findMany({ where: { paymentId } }), taxBpsForPayment(paymentId)]);
  const subtotal = rows.reduce((s, a) => s + a.unitPriceCents * a.quantity, 0);
  return subtotal + apparelTaxCents(subtotal, taxBps);
}

/**
 * Persist the apparel cart for a payment, replacing any prior lines. Prices are
 * looked up server-side — a client-sent price is never trusted. Returns the
 * validated lines (empty if the cart was empty/invalid).
 */
export async function saveApparelForPayment(
  paymentId: string,
  rawCart: unknown,
  opts: { personId?: string | null; allowedPersonIds?: string[] } = {}
): Promise<CartLine[]> {
  const lines = normalizeCart(rawCart, opts.allowedPersonIds);
  const [{ shirtCents, tankCents }, payment] = await Promise.all([
    apparelPrices(),
    prisma.payment.findUnique({ where: { id: paymentId }, select: { category: true, seasonId: true } }),
  ]);
  const covered = opts.allowedPersonIds?.length ? opts.allowedPersonIds : opts.personId ? [opts.personId] : [];
  const priced = priceCart(lines, shirtCents, tankCents, payment && (await apparelIncludedIn(payment)) ? covered : []);
  await prisma.apparelOrderItem.deleteMany({ where: { paymentId } });
  if (lines.length) {
    await prisma.apparelOrderItem.createMany({
      data: priced.flatMap(({ line: l, unitCents, freeQty }) => {
        // Per-line player if tagged, else the payer (single-player invoices).
        const item = { paymentId, personId: l.personId ?? opts.personId ?? null, garment: l.garment, size: l.size };
        // An included item is stored at $0, so every total adds up by itself.
        return [
          ...(freeQty > 0 ? [{ ...item, quantity: freeQty, unitPriceCents: 0 }] : []),
          ...(l.quantity > freeQty ? [{ ...item, quantity: l.quantity - freeQty, unitPriceCents: unitCents }] : []),
        ];
      }),
    });
  }
  return lines;
}

/**
 * Stripe one-time line items for a payment's apparel (empty if none). Used in
 * both the pay-in-full and 3-payment checkouts — in subscription mode Stripe
 * bills one-time items on the FIRST invoice only, so apparel is charged once.
 */
export async function apparelLineItems(paymentId: string) {
  // Items covered by the season fee are $0 and never go to Stripe as a line.
  const rows = await prisma.apparelOrderItem.findMany({ where: { paymentId, unitPriceCents: { gt: 0 } }, orderBy: { createdAt: "asc" } });
  const items = rows.map((a) => ({
    quantity: a.quantity,
    price_data: {
      currency: "usd" as const,
      unit_amount: a.unitPriceCents,
      product_data: { name: `Team ${garmentLabel(a.garment)} — ${sizeLabel(a.size)}` },
    },
  }));
  // Sales tax on apparel only — added as its own line so it's charged once
  // alongside the apparel (the season fee itself is never taxed).
  const apparelSubtotal = rows.reduce((s, a) => s + a.unitPriceCents * a.quantity, 0);
  const taxBps = await taxBpsForPayment(paymentId);
  const taxCents = apparelTaxCents(apparelSubtotal, taxBps);
  if (taxCents > 0) {
    items.push({
      quantity: 1,
      price_data: {
        currency: "usd" as const,
        unit_amount: taxCents,
        product_data: { name: `Sales tax (${taxLabel(taxBps)} apparel)` },
      },
    });
  }
  return items;
}
