import type { Event } from "@prisma/client";

/** Event data that is safe to serialize into browser component props. */
export type EventClientDto = Omit<Event,
  "checkInStationPinHash" | "checkInStationPinEncrypted" | "checkInStationSecretVersion"
  | "registrationManuallyClosedAt" | "registrationCutoffBeforeManualClose" | "registrationLeadBeforeManualClose"
  // Judging settings have their own DTOs (lib/core/judging.ts).
  | "submissionsEnabled" | "submissionsOpenAt" | "submissionsCloseAt" | "judgingStatus" | "judgesSeeAll"
  | "projectGalleryPublic" | "resultsPublishedAt" | "resultsAnnouncedAt" | "reviewsPerProject" | "scoreNormalization"
  | "emailEntrantsOnResults" | "emailSubmissionReceipts"
  // Attendance confirmation has its own status DTO (lib/core/attendanceCheck.ts).
  | "attendanceCheckReleaseOnDecline"
>;

export function toEventClientDto(event: Event): EventClientDto {
  return {
    id: event.id,
    organisationId: event.organisationId,
    title: event.title,
    slug: event.slug,
    description: event.description,
    tags: event.tags,
    showRegistrationCount: event.showRegistrationCount,
    coverImageUrl: event.coverImageUrl,
    startDateTime: event.startDateTime,
    endDateTime: event.endDateTime,
    timezone: event.timezone,
    location: event.location,
    mapLinkUrl: event.mapLinkUrl,
    isOnline: event.isOnline,
    capacity: event.capacity,
    status: event.status,
    privacyType: event.privacyType,
    listedPublicly: event.listedPublicly,
    registrationClosesAt: event.registrationClosesAt,
    registrationLeadMinutes: event.registrationLeadMinutes,
    shortCode: event.shortCode,
    registrationMode: event.registrationMode,
    teamMinSize: event.teamMinSize,
    teamMaxSize: event.teamMaxSize,
    soloPolicy: event.soloPolicy,
    eventGroupId: event.eventGroupId,
    groupRole: event.groupRole,
    dailyCheckIn: event.dailyCheckIn,
    checkInDayStartMinute: event.checkInDayStartMinute,
    createdAt: event.createdAt,
  };
}
