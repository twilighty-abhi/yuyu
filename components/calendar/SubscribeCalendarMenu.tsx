"use client";

import { useState } from "react";
import { CalendarSync, Check, Copy } from "lucide-react";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { calendarSubscribeLinks } from "@/lib/calendarInvite";

/**
 * Subscribe to a public calendar feed (docs/FEATURES.md, "Calendar feeds"):
 * the organisation's events or an event's programme. Subscribed calendars
 * refresh on their own, so changes and cancellations reach them.
 */
export function SubscribeCalendarMenu({
  feedUrl,
  label,
  variant = "secondary",
  size = "sm",
  align = "start",
}: {
  /** Absolute http(s) feed URL. */
  feedUrl: string;
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  align?: "start" | "center" | "end";
}) {
  const links = calendarSubscribeLinks(feedUrl);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(links.feed);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refused: the link is still in the menu items */
    }
  };
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button variant={variant} size={size} startIcon={<CalendarSync />}>
          {label}
        </Button>
      </MenuTrigger>
      <MenuContent align={align} className="min-w-[260px]">
        <MenuItem asChild description="Opens your calendar app">
          <a href={links.webcal}>Apple Calendar or Outlook</a>
        </MenuItem>
        <MenuItem asChild>
          <a href={links.google} target="_blank" rel="noopener noreferrer">Google Calendar</a>
        </MenuItem>
        <MenuItem icon={copied ? <Check /> : <Copy />} description="Paste it into any calendar app" onSelect={(event) => { event.preventDefault(); void copy(); }}>
          {copied ? "Link copied" : "Copy feed link"}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
