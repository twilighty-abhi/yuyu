import { escapeTemplateHtml as escapeHtml, templateHttpUrl } from "./engine";

/*
 * Markup blocks Yuyu builds for organisation email templates
 * (docs/EMAIL_TEMPLATES.md): lists whose length depends on the registration,
 * which a template inserts whole with {{childTickets}} or {{passes}}. Pure,
 * so the editor preview builds its samples with the same code as delivery.
 * Every value is escaped and every link must be absolute http(s).
 */

const BOX = "margin: 24px 0; padding: 20px; border: 1px solid #e0e0e0; border-radius: 12px;";
const INK = "#18181B";

function link(url: string, label: string, color = INK): string {
  const safe = templateHttpUrl(url);
  return safe ? `<a href="${escapeHtml(safe)}" style="color: ${color}; text-decoration: underline;">${escapeHtml(label)}</a>` : escapeHtml(label);
}

/** Start, end and location of a confirmed registration. */
export function eventDetailsBlock(details: { startsAt: string; endsAt: string; location?: string | null }): string {
  const row = (label: string, value: string) => `<p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>${label}:</strong> ${escapeHtml(value)}</p>`;
  return `<div style="${BOX} background-color: #f8f9fa;">
  <h3 style="margin: 0 0 12px; color: ${INK}; font-size: 16px;">Event details</h3>
  ${row("Starts", details.startsAt)}
  ${row("Ends", details.endsAt)}
  ${details.location ? row("Location", details.location) : ""}
</div>`;
}

/** Wallet pass links (docs/WALLET_PASSES.md): only for a confirmed ticket, only for the wallets the instance has set up. */
export type WalletLinks = { appleUrl?: string | null; googleUrl?: string | null };

export type ChildTicketItem = { name: string; status: string; url: string; wallet?: WalletLinks };

function walletLinkText(wallet: WalletLinks | undefined): string {
  const links = [
    wallet?.appleUrl ? link(wallet.appleUrl, "Add to Apple Wallet") : null,
    wallet?.googleUrl ? link(wallet.googleUrl, "Save to Google Wallet") : null,
  ].filter(Boolean);
  return links.length > 0 ? ` · ${links.join(" · ")}` : "";
}

/** "Add to Apple Wallet" and "Save to Google Wallet" buttons; empty when neither applies. */
export function walletButtonsBlock(wallet: WalletLinks): string {
  const button = (url: string, label: string) => {
    const safe = templateHttpUrl(url);
    return safe
      ? `<a href="${escapeHtml(safe)}" style="display: inline-block; margin: 6px 4px; padding: 12px 22px; border-radius: 999px; text-decoration: none; font-weight: 600; font-size: 15px; color: ${INK}; border: 2px solid ${INK};">${escapeHtml(label)}</a>`
      : "";
  };
  const buttons = [wallet.appleUrl ? button(wallet.appleUrl, "Add to Apple Wallet") : "", wallet.googleUrl ? button(wallet.googleUrl, "Save to Google Wallet") : ""].filter(Boolean);
  return buttons.length > 0 ? `<div style="text-align: center; margin: 8px 0 24px;">${buttons.join("")}</div>` : "";
}

/** Children registered in the same form, each with their own ticket. */
export function childTicketsBlock(children: ChildTicketItem[]): string {
  if (children.length === 0) return "";
  return `<div style="${BOX}">
  <h3 style="margin: 0 0 8px; color: ${INK}; font-size: 16px;">Your children's tickets</h3>
  <p style="margin: 0 0 12px; font-size: 14px; line-height: 1.5; color: #49454f;">Each child has their own ticket and QR code. Show each one at check-in.</p>
  ${children.map((child) => `<p style="margin: 8px 0; font-size: 14px; line-height: 1.5;"><strong>${escapeHtml(child.name)}</strong> (${escapeHtml(child.status)}): ${link(child.url, "View ticket")}${walletLinkText(child.wallet)}</p>`).join("\n  ")}
</div>`;
}

export type PassItem = { name: string; url: string; events: Array<{ title: string; when: string; status: string }> };

/** Every pass in an event-group booking with its events and own link. */
export function passesBlock(passes: PassItem[]): string {
  return passes
    .map((pass) => {
      const events = pass.events.length
        ? `<ul style="margin: 8px 0 0; padding-left: 20px;">${pass.events.map((event) => `<li>${escapeHtml(event.title)} · ${escapeHtml(event.when)} · <strong>${escapeHtml(event.status)}</strong></li>`).join("")}</ul>`
        : `<p style="margin: 8px 0 0;">No events yet.</p>`;
      return `<div style="margin: 16px 0; padding: 16px; border: 1px solid #e0e0e0; border-radius: 12px;">
  <p style="margin: 0; font-weight: 600; color: ${INK};">${escapeHtml(pass.name)}</p>
  ${events}
  <p style="margin: 12px 0 0;">${link(pass.url, `Open ${pass.name}'s pass and QR code`)}</p>
</div>`;
    })
    .join("\n");
}

/** A readable list: "Asha", "Asha and Ravi", "Asha, Ravi and Mo". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export type CrewShiftItem = { title: string; when: string; role?: string | null; place?: string | null };

/** A crew member's volunteer shifts (docs/VOLUNTEER_SHIFTS.md), in start order. */
export function crewShiftsBlock(shifts: CrewShiftItem[], heading = "Your shifts"): string {
  if (shifts.length === 0) return "";
  const line = (shift: CrewShiftItem) => {
    const details = [shift.role, shift.place].map((value) => value?.trim()).filter(Boolean).map((value) => escapeHtml(value!));
    return `<li style="margin: 0 0 10px;"><strong>${escapeHtml(shift.title)}</strong><br>${escapeHtml(shift.when)}${details.length ? `<br><span style="color: #49454f;">${details.join(" · ")}</span>` : ""}</li>`;
  };
  return `<div style="${BOX} background-color: #f8f9fa;">
  <h3 style="margin: 0 0 12px; color: ${INK}; font-size: 16px;">${escapeHtml(heading)}</h3>
  <ul style="margin: 0; padding-left: 20px; font-size: 14px; line-height: 1.5;">${shifts.map(line).join("")}</ul>
</div>`;
}
