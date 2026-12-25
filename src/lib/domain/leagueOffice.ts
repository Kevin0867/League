import "server-only";
import { prisma } from "@/lib/db";
import { ADMIN_ROLES } from "@/lib/enums";
import { brandedEmailHtml, emailButton } from "@/lib/email/branded";
import { dispatchMessage } from "@/lib/messaging";
import { sendEmail } from "@/lib/notify";
import { appUrl } from "@/lib/stripe";

/** The shared office inbox: the Commissioner and every Admin read it. */
const OFFICE_INBOX = process.env.TEAM_INBOX_EMAIL ?? "team@purepickleball.com";

/**
 * Tell the league office something needs a look (a dispute, a forfeit, an
 * unfinished match). One email to the shared inbox, so everyone sees the same
 * thread and nobody depends on their own login's address, plus an in-app message
 * for each Admin (and a text when `text` is set).
 * A failed send never throws: the match action it follows has already happened.
 */
export async function notifyLeagueOffice(n: { subject: string; body: string; fixtureId?: string; seasonId?: string | null; senderId?: string | null; text?: boolean }): Promise<void> {
  const link = `${appUrl()}/console/league${n.fixtureId ? `/${n.fixtureId}` : ""}`;
  try {
    const html = brandedEmailHtml({
      heading: n.subject,
      contentHtml: `<p style="margin:0 0 14px;font-size:14px;color:#475569">${n.body.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>${emailButton(link, n.fixtureId ? "Open the match" : "Open the League page", { primary: true })}`,
    });
    await sendEmail(OFFICE_INBOX, n.subject, `${n.body}\n\n${link}`, html);
  } catch (e) {
    console.error("notifyLeagueOffice: email failed", e);
  }
  const admins = await prisma.user.findMany({ where: { active: true, personId: { not: null }, OR: [{ role: { in: ADMIN_ROLES } }, { extraRoles: { hasSome: ADMIN_ROLES } }] }, select: { personId: true } });
  for (const personId of new Set(admins.map((a) => a.personId!))) {
    await dispatchMessage({
      senderId: n.senderId ?? null, seasonId: n.seasonId ?? null, audienceType: "SINGLE_PERSON", audienceRef: personId,
      channels: n.text ? ["IN_APP", "SMS"] : ["IN_APP"], triggerType: "MATCH_NOTICE", subject: n.subject, body: `${n.body} ${link}`,
    }).catch((e) => console.error("notifyLeagueOffice: in-app failed", e));
  }
}
