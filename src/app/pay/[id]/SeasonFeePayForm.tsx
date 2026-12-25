"use client";

import { useState } from "react";
import { formatCents } from "@/lib/money";
import {
  priceCart,
  garmentLabel,
  sizeLabel,
  apparelTaxCents,
  taxLabel,
  DEFAULT_APPAREL_TAX_BPS,
  type Garment,
  type SizeKey,
} from "@/lib/domain/apparel";

type Line = { garment: Garment; size: SizeKey; quantity: number; personId: string | null };
type Player = { id: string; name: string };

/** Simple black-outline garment icons (no photo) so a buyer sees the difference:
 *  a T-shirt has short sleeves; a tank top has straps and no sleeves. */
function GarmentIcon({ garment }: { garment: Garment }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-7 w-7 text-slate-900" aria-hidden="true">
      {garment === "TANK" ? (
        // Tank top: neckline scoop, thin straps, no sleeves.
        <path d="M16 2a4 4 0 0 1-8 0L7.4 2.3C6.6 4 6 6 6 8v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8c0-2-.6-4-1.4-5.7z" />
      ) : (
        // T-shirt: neckline scoop with short sleeves out to the shoulders.
        <path d="M20.38 3.46 16 2a4 4 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z" />
      )}
    </svg>
  );
}

const YOUTH: { key: SizeKey; short: string }[] = [
  { key: "YS", short: "S" },
  { key: "YM", short: "M" },
  { key: "YL", short: "L" },
  { key: "YXL", short: "XL" },
];
const ADULT: { key: SizeKey; short: string }[] = [
  { key: "AXS", short: "XS" },
  { key: "AS", short: "S" },
  { key: "AM", short: "M" },
  { key: "AL", short: "L" },
  { key: "AXL", short: "XL" },
  { key: "A2XL", short: "2XL" },
];

/**
 * Season-fee checkout with a tap-friendly team-apparel picker. Each player gets
 * their own section; within it you tap a style (T-shirt / tank), tap a size, set
 * a quantity, and hit the green "Add to Cart" button. You can add as many items
 * as you like — a second shirt, a different size, or a tank top — and each lands
 * in that player's cart list. The season fee + apparel is charged in one Stripe
 * checkout. Checkout is blocked (with a specific reason) until every player has
 * at least one item in their cart.
 */
export function SeasonFeePayForm({
  paymentId,
  seasonFeeCents,
  shirtCents,
  tankCents,
  recommendInstall,
  perInstallmentCents,
  installmentCount,
  action = "/api/pay",
  extraFields,
  players = [],
  apparelOnly = false,
  itemIncluded = false,
  taxBps = DEFAULT_APPAREL_TAX_BPS,
  installmentDays = 30,
}: {
  paymentId: string;
  seasonFeeCents: number;
  shirtCents: number;
  tankCents: number;
  recommendInstall: boolean;
  perInstallmentCents: number;
  installmentCount: number;
  action?: string;
  extraFields?: Record<string, string>;
  players?: Player[];
  /** Apparel-only order (no season fee): hide the fee line + installments and
   *  make the apparel the whole charge. */
  apparelOnly?: boolean;
  /** The season fee covers each player's first item. */
  itemIncluded?: boolean;
  /** Apparel sales tax for this season. */
  taxBps?: number;
  /** Days between payment-plan charges. */
  installmentDays?: number;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  // Which plan the buyer picked — drives the card highlight so tapping either
  // option lights it up (a submit button below then checks out with the choice).
  const [plan, setPlan] = useState<"full" | "installments">(recommendInstall ? "installments" : "full");

  // Sections: one per known player, or a single anonymous section otherwise.
  const sections: { id: string | null; name: string | null }[] = players.length
    ? players.map((p) => ({ id: p.id, name: p.name }))
    : [{ id: null, name: null }];

  // Same pricing the server uses at checkout.
  const priced = new Map(priceCart(lines, shirtCents, tankCents, itemIncluded ? sections.map((s) => s.id ?? "solo") : []).map((p) => [p.line, p]));
  const apparelCents = [...priced.values()].reduce((s, p) => s + p.totalCents, 0);
  // Sales tax on apparel only (never the season fee).
  const taxCents = apparelTaxCents(apparelCents, taxBps);
  const totalCents = (apparelOnly ? 0 : seasonFeeCents) + apparelCents + taxCents;

  const linesFor = (pid: string | null) => lines.filter((l) => (l.personId ?? null) === (pid ?? null));
  const sectionDone = (pid: string | null) => linesFor(pid).length > 0;
  const firstIncomplete = sections.find((s) => !sectionDone(s.id));
  const canCheckout = !firstIncomplete;

  function addLine(pid: string | null, garment: Garment, size: SizeKey, quantity: number) {
    setLines((prev) => {
      const i = prev.findIndex((l) => (l.personId ?? null) === (pid ?? null) && l.garment === garment && l.size === size);
      if (i >= 0) {
        const copy = [...prev];
        copy[i] = { ...copy[i], quantity: copy[i].quantity + quantity };
        return copy;
      }
      return [...prev, { garment, size, quantity, personId: pid }];
    });
  }
  function removeLine(target: Line) {
    setLines((prev) => prev.filter((l) => l !== target));
  }

  const blockedReason = firstIncomplete
    ? firstIncomplete.name
      ? `Add a shirt or tank to ${firstIncomplete.name}'s cart to continue`
      : "Add a shirt or tank to your cart to continue"
    : null;

  const feeHeading = apparelOnly ? "Order team apparel" : "Team apparel";
  const feeBadge = apparelOnly ? "Your order" : itemIncluded ? "1 included" : "Required";

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-brand-200 bg-brand-50/40 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold text-slate-900">{feeHeading}</h2>
          <span className="rounded-full bg-brand-100 px-2 py-0.5 text-xs font-semibold text-brand-800">{feeBadge}</span>
        </div>
        <p className="mt-1 text-sm text-slate-600">
          {apparelOnly ? "Pick a style and size, then tap " : itemIncluded ? "One team T-shirt or tank top per player is included in the season fee. Pick a style and size, then tap " : "Every player needs team gear. Pick a style and size, then tap "}
          <span className="font-semibold text-emerald-700">Add to Cart</span>
          {sections.length > 1 ? " for each player" : ""}. Want more than one? Add another item — a second shirt, a different size, or a tank top{itemIncluded ? ` — from ${formatCents(Math.min(shirtCents, tankCents))} plus tax` : ""}.
        </p>

        <SizeGuide />

        <div className="mt-3 space-y-3">
          {sections.map((s) => (
            <PlayerApparel
              key={s.id ?? "solo"}
              player={s}
              multi={sections.length > 1}
              shirtCents={shirtCents}
              tankCents={tankCents}
              lines={linesFor(s.id)}
              included={itemIncluded}
              costOf={(l) => priced.get(l)}
              onAdd={(g, size, qty) => addLine(s.id, g, size, qty)}
              onRemove={removeLine}
            />
          ))}
        </div>
      </div>

      {/* Order summary */}
      <dl className="rounded-lg bg-slate-50 p-4 text-sm ring-1 ring-slate-200">
        {!apparelOnly && (
          <div className="flex items-center justify-between">
            <dt className="text-slate-500">Season fee</dt>
            <dd className="text-slate-700">{formatCents(seasonFeeCents)}</dd>
          </div>
        )}
        <div className={`${apparelOnly ? "" : "mt-1 "}flex items-center justify-between`}>
          <dt className="text-slate-500">Team apparel</dt>
          <dd className="text-slate-700">{itemIncluded && apparelCents === 0 ? "Included" : formatCents(apparelCents)}</dd>
        </div>
        {taxCents > 0 && (
          <div className="mt-1 flex items-center justify-between">
            <dt className="text-slate-500">Sales tax ({taxLabel(taxBps)} apparel)</dt>
            <dd className="text-slate-700">{formatCents(taxCents)}</dd>
          </div>
        )}
        <div className="mt-2 flex items-center justify-between border-t border-slate-200 pt-2">
          <dt className="font-semibold text-slate-800">Total</dt>
          <dd className="text-lg font-bold text-slate-900">{formatCents(totalCents)}</dd>
        </div>
      </dl>

      <form method="POST" action={action} className="space-y-3">
        <input type="hidden" name="paymentId" value={paymentId} />
        <input type="hidden" name="cart" value={JSON.stringify(lines)} />
        {extraFields &&
          Object.entries(extraFields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}

        {apparelOnly ? (
          <button
            name="plan"
            value="full"
            disabled={!canCheckout}
            className="w-full rounded-xl border border-brand-500 bg-brand-50 px-4 py-3 text-center font-semibold text-slate-900 ring-1 ring-brand-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Pay {formatCents(totalCents)} now
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setPlan("full")}
              aria-pressed={plan === "full"}
              className={`relative w-full rounded-xl border px-4 py-3 text-left transition-colors ${
                plan === "full" ? "border-brand-500 bg-brand-50 ring-2 ring-brand-500" : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              {plan === "full" && <span className="absolute right-3 top-3 text-brand-600" aria-hidden="true">✓</span>}
              <span className="block font-semibold text-slate-900">Pay in full — {formatCents(totalCents)}</span>
              <span className="block text-xs text-slate-500">One secure payment now ({itemIncluded && apparelCents === 0 ? "season fee, team gear included" : `season fee + apparel${taxCents > 0 ? " + tax" : ""}`}).</span>
            </button>

            <button
              type="button"
              onClick={() => setPlan("installments")}
              aria-pressed={plan === "installments"}
              className={`relative w-full rounded-xl border px-4 py-3 text-left transition-colors ${
                plan === "installments" ? "border-brand-500 bg-brand-50 ring-2 ring-brand-500" : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              {plan === "installments" && <span className="absolute right-3 top-3 text-brand-600" aria-hidden="true">✓</span>}
              <span className="block font-semibold text-slate-900">
                Pay in {installmentCount} — {formatCents(perInstallmentCents + apparelCents + taxCents)} today, then 2 more
              </span>
              <span className="block text-xs text-slate-500">
                The season fee splits into {installmentCount} equal payments: today, then {installmentDays} and {installmentDays * 2} days later{itemIncluded && apparelCents === 0 ? "" : `; apparel${taxCents > 0 ? " and tax are" : " is"} added to today's first payment`}.
              </span>
            </button>

            {/* Single checkout button — submits the plan the buyer selected above. */}
            <button
              name="plan"
              value={plan}
              disabled={!canCheckout}
              className="w-full rounded-xl bg-brand-600 px-4 py-3 text-center font-semibold text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Continue to payment · {plan === "full" ? formatCents(totalCents) : `${formatCents(perInstallmentCents + apparelCents + taxCents)} today`}
            </button>
          </>
        )}

        {blockedReason && <p className="text-center text-sm font-medium text-amber-600">{apparelOnly ? "Add an item to your cart to continue" : blockedReason}</p>}
      </form>
    </div>
  );
}

/** One player's apparel picker: tap a style, tap a size, set quantity, Add to
 *  Cart. Items already added show in a cart list above the picker, and the
 *  picker stays put so you can add more. */
function PlayerApparel({
  player,
  multi,
  shirtCents,
  tankCents,
  lines,
  included,
  costOf,
  onAdd,
  onRemove,
}: {
  player: { id: string | null; name: string | null };
  multi: boolean;
  shirtCents: number;
  tankCents: number;
  lines: Line[];
  included: boolean;
  costOf: (l: Line) => { totalCents: number; freeQty: number } | undefined;
  onAdd: (g: Garment, size: SizeKey, qty: number) => void;
  onRemove: (l: Line) => void;
}) {
  const [garment, setGarment] = useState<Garment>("SHIRT");
  const [size, setSize] = useState<SizeKey | null>(null);
  const [qty, setQty] = useState(1);
  const done = lines.length > 0;
  const priceOf = (g: Garment) => (g === "TANK" ? tankCents : shirtCents);

  function add() {
    if (!size) return;
    onAdd(garment, size, qty);
    setSize(null);
    setQty(1);
  }

  const styleBtn = (g: Garment, label: string) => (
    <button
      type="button"
      onClick={() => setGarment(g)}
      className={`flex flex-1 flex-col items-center gap-1 rounded-lg border px-3 py-2 text-sm font-medium ${
        garment === g ? "border-brand-500 bg-brand-50 text-brand-800 ring-1 ring-brand-500" : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
      }`}
    >
      <GarmentIcon garment={g} />
      <span>{label} <span className="text-xs font-normal text-slate-400">{included && !done ? "included" : formatCents(priceOf(g))}</span></span>
    </button>
  );

  const sizePill = (s: { key: SizeKey; short: string }) => (
    <button
      key={s.key}
      type="button"
      onClick={() => setSize(s.key)}
      className={`h-9 min-w-9 rounded-md border px-2 text-sm font-medium ${
        size === s.key ? "border-brand-500 bg-brand-600 text-white" : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
      }`}
    >
      {s.short}
    </button>
  );

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      {multi && (
        <div className="mb-2 flex items-center justify-between">
          <span className="font-medium text-slate-800">Gear for {player.name}</span>
          {done ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">✓ in cart</span>
          ) : (
            <span className="text-xs font-medium text-amber-600">add an item</span>
          )}
        </div>
      )}

      {/* In the cart */}
      {lines.length > 0 && (
        <div className="mb-3">
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">In your cart</div>
          <ul className="divide-y divide-emerald-100 rounded-md bg-emerald-50 ring-1 ring-emerald-100">
            {lines.map((l, i) => (
              <li key={i} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm">
                <span className="font-medium text-emerald-900">✓ {l.quantity} × {garmentLabel(l.garment)} · {sizeLabel(l.size)}</span>
                <span className="flex items-center gap-3">
                  <span className="text-emerald-700">{(() => {
                    const c = costOf(l);
                    if (!c) return null;
                    return c.freeQty === 0 ? formatCents(c.totalCents) : c.totalCents === 0 ? "Included" : `1 included + ${formatCents(c.totalCents)}`;
                  })()}</span>
                  <button type="button" onClick={() => onRemove(l)} className="text-xs text-slate-400 hover:text-rose-600">Remove</button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Builder */}
      {done && (
        <div className="mb-2 text-xs font-medium text-slate-500">Add another item</div>
      )}
      <div className="flex gap-2">{styleBtn("SHIRT", "T-shirt")}{styleBtn("TANK", "Tank top")}</div>

      <div className="mt-3">
        <div className="text-xs font-medium text-slate-500">Size</div>
        <div className="mt-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-12 text-xs text-slate-400">Youth</span>
            {YOUTH.map(sizePill)}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-12 text-xs text-slate-400">Adult</span>
            {ADULT.map(sizePill)}
          </div>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-slate-500">Qty</span>
          <div className="inline-flex items-center rounded-md border border-slate-200">
            <button type="button" onClick={() => setQty((q) => Math.max(1, q - 1))} className="px-2.5 py-1 text-slate-500 hover:bg-slate-50" aria-label="Decrease">−</button>
            <span className="min-w-8 text-center text-sm">{qty}</span>
            <button type="button" onClick={() => setQty((q) => Math.min(20, q + 1))} className="px-2.5 py-1 text-slate-500 hover:bg-slate-50" aria-label="Increase">+</button>
          </div>
        </div>
        <button
          type="button"
          onClick={add}
          disabled={!size}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden="true">
            <circle cx="9" cy="21" r="1" /><circle cx="20" cy="21" r="1" />
            <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
          </svg>
          {size ? "Add to Cart" : "Pick a size"}
        </button>
      </div>
    </div>
  );
}

function SizeGuide() {
  return (
    <details className="mt-2 text-sm">
      <summary className="cursor-pointer text-xs font-medium text-brand-700 hover:underline">Size guide</summary>
      <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600">
        <p className="font-medium text-slate-700">Youth</p>
        <p>S (6–8) · M (10–12) · L (14–16) · XL (18–20)</p>
        <p className="mt-2 font-medium text-slate-700">Adult (unisex)</p>
        <p>XS · S · M · L · XL · 2XL</p>
        <p className="mt-2 text-slate-400">Shirts run true to size. When between sizes, size up.</p>
      </div>
    </details>
  );
}
