"use client";

import { CalendarPlus, Download } from "lucide-react";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import type { AddToCalendarLinks } from "@/lib/calendarLinks";

/**
 * "Add to calendar" (docs/FEATURES.md, "Calendar feeds"): Google Calendar,
 * Outlook.com, Microsoft 365, and an .ics file for Apple Calendar and other
 * apps. The links are built on the server (lib/calendarLinks.ts).
 */
export function AddToCalendarMenu({
  links,
  eventTitle,
  label = "Add to calendar",
  variant = "secondary",
  size = "md",
  fullWidth = false,
  align = "center",
}: {
  links: AddToCalendarLinks;
  eventTitle: string;
  label?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  align?: "start" | "center" | "end";
}) {
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button variant={variant} size={size} fullWidth={fullWidth} startIcon={<CalendarPlus />} aria-label={`${label}: ${eventTitle}`}>
          {label}
        </Button>
      </MenuTrigger>
      <MenuContent align={align} className="min-w-[240px]">
        <MenuItem asChild>
          <a href={links.google} target="_blank" rel="noopener noreferrer">Google Calendar</a>
        </MenuItem>
        <MenuItem asChild>
          <a href={links.outlook} target="_blank" rel="noopener noreferrer">Outlook.com</a>
        </MenuItem>
        <MenuItem asChild>
          <a href={links.office365} target="_blank" rel="noopener noreferrer">Microsoft 365</a>
        </MenuItem>
        <MenuItem asChild icon={<Download />} description="Apple Calendar and other apps">
          <a href={links.ics} download>Download .ics file</a>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
