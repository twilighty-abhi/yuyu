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
  // Walk-in entry settings live on the Check-in tab (components/event-dashboard/check-in/WalkInSettings.tsx).
  | "entryMode" | "walkInPlaces" | "stationCanAdmitWalkIns" | "stationCanOverrideCapacity"
  // The follower announcement has its own card on the Emails tab (docs/FOLLOWERS.md).
  | "followersNotifiedAt" | "followersNotifiedCount"
  // The retention period has its own card on the Settings tab (docs/RETENTION.md).
  | "retentionMonths"
  // Volunteer shift settings live on Guests → Shifts (lib/core/crewShifts.ts).
  | "crewShiftSignupEnabled"
  // Written by a database trigger for calendar feeds only (lib/calendarFeeds.ts).
  | "calendarSequence"
  // Session check-in settings live on the Check-in tab (docs/SESSION_CHECK_IN.md).
  | "sessionCheckIn" | "stationSessionCheckIn"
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
    latitude: event.latitude,
    longitude: event.longitude,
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
    allowChildren: event.allowChildren,
    maxChildrenPerRegistration: event.maxChildrenPerRegistration,
    createdAt: event.createdAt,
  };
}
