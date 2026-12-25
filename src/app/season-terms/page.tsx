import type { Metadata } from "next";
import { PublicNav } from "@/components/PublicNav";
import { SiteFooter } from "@/components/SiteFooter";
import { prisma } from "@/lib/db";
import { isRotation } from "@/lib/domain/seasonCalendar";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "Season Terms & Refund Policy — PURE Academy" },
  description: "PURE Academy season terms, fees, cancellation and refund policy.",
  alternates: { canonical: "/season-terms" },
};

// Shows the live season's terms. ?season=spring previews Spring 2027 before it opens.
export default async function SeasonTermsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { season: want } = await searchParams;
  const live = await prisma.season.findFirst({ where: { active: true, program: "PURE_ACADEMY" }, select: { matchFormat: true } });
  const spring = want === "spring" || (want !== "fall" && isRotation(live));
  return (
    <div>
      <PublicNav />
      <div className="mx-auto max-w-3xl px-4 py-10">
        <h1 className="display text-3xl text-brand-900 sm:text-4xl">Season Terms &amp; Refund Policy</h1>
        <p className="mt-2 text-slate-500">PURE Academy {spring ? "Spring 2027" : "Fall 2026"} · Arizona Club Pickleball</p>

        {spring ? <SpringTerms /> : <FallTerms />}

        <p className="mt-8 text-sm text-slate-500">
          Questions? <a href="mailto:team@purepickleball.com" className="text-brand-700 hover:underline">team@purepickleball.com</a> · Stephanie Newton, Director &amp; Head Coach · <a href="tel:+12085695500" className="text-brand-700 hover:underline">208.569.5500</a>
        </p>
      </div>
      <SiteFooter />
    </div>
  );
}

function FallTerms() {
  return (
    <div className="mt-8 space-y-5 text-slate-700">
      <Item>
        <strong>$495 per player.</strong> Payment is requested after a player is assigned a team, coach,
        location, day, and time — not at registration.
      </Item>
      <Item>
        The season fee is for playing on your team for the season — it is a season fee, not a per-session charge.
      </Item>
      <Item>
        <strong>Practices cancelled by PURE for weather, heat, or facility closure are not rescheduled and are
        not refunded.</strong> ACP league matches and the Championship are rescheduled rather than cancelled.
      </Item>
      <Item>
        <strong>Withdrawal during Weeks 1–2:</strong> pro-rated credit toward a future season, no cash refund.
      </Item>
      <Item>
        <strong>From Week 3:</strong> no refund or credit except under the injury and medical terms.
      </Item>
      <Item>
        If PURE cancels a season or a team mid-season, a pro-rated refund is issued automatically.
      </Item>
      <Item>
        Two forfeited ACP matches ends Championship eligibility with no refund; reinstatement requires an
        exception from the Academy Director and the COO.
      </Item>
      <Item>
        No Academy activity during Thanksgiving week, November 23–29.
      </Item>
    </div>
  );
}

function SpringTerms() {
  return (
    <div className="mt-8 space-y-5 text-slate-700">
      <Item>
        <strong>$495 per player</strong> for the season, February 1 – April 4, 2027. That covers eight coach-led
        practices, five Arizona Club Pickleball (ACP) league matches, and the ACP Championships for qualifying teams.
      </Item>
      <Item>
        <strong>A $25 team T-shirt or tank top is required,</strong> plus sales tax, and is added at checkout.
      </Item>
      <Item>
        <strong>Returning players save 10%</strong> on the season fee if they played for PURE Academy or in ACP in
        Fall 2026. The discount doesn&apos;t apply to the shirt.
      </Item>
      <Item>
        <strong>Pay in full, or in three equal payments:</strong> at signup, then 14 and 28 days later, with no
        interest or added fees. The shirt and its tax are charged with the first payment.
      </Item>
      <Item>
        <strong>If a payment doesn&apos;t go through,</strong> there is no late fee and the player isn&apos;t removed
        automatically. Please update your card within seven days, or contact us.
      </Item>
      <Item>
        <strong>Withdrawing before February 1:</strong> full refund, including the shirt and its sales tax.
      </Item>
      <Item>
        <strong>Withdrawing on or after February 1:</strong> contact us. We review each request, including injury and
        medical situations, and may refund part of the fee for the practices that remain.
      </Item>
      <Item>
        <strong>Practices cancelled by PURE</strong> for weather, heat, facility closure, or an unavailable coach are
        rescheduled. ACP league matches and the Championships are rescheduled too.
      </Item>
      <Item>
        <strong>Two forfeited ACP matches</strong> ends a team&apos;s Championship eligibility with no refund.
        Reinstatement requires an exception from the Academy Director and the COO.
      </Item>
      <Item>
        If PURE cancels a season or a team mid-season, we refund the unused part of the season fee.
      </Item>
      <Item>No practices or matches March 8–14.</Item>
    </div>
  );
}

function Item({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border-l-4 border-brand-200 bg-slate-50 px-4 py-3 text-sm leading-relaxed">
      {children}
    </div>
  );
}
