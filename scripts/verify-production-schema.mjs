import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

try {
  const [certificateFormColumns, feedbackAnswerColumns, userColumns, feedbackColumns, assetColumns, apiCredentialColumns, featureTables, eventColumns, eventPageColumns, eventSessionColumns, instanceSettingColumns, constraints, indexes, triggers] = await Promise.all([
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'EventFeedbackForm'`,
    prisma.$queryRaw`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'EventFeedbackAnswer'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'User'
    `,
    prisma.$queryRaw`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'EventFeedbackResponse'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'Asset'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ApiCredential'
    `,
    prisma.$queryRaw`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN (
        'EventCollaborator', 'EventCollaboratorInvite', 'EventScheduleItem',
        'EventPage', 'EventPageSection', 'EventHighlight', 'EventVenue',
        'EventVenueRoom', 'EventSession', 'EventSpeaker',
        'EventSessionSpeaker', 'EventSponsor', 'EventFaq', 'EventResource',
        'EventBroadcast', 'Team', 'TeamSeekerProfile', 'TeamJoinRequest',
        'Submission', 'SubmissionLink', 'JudgingCriterion', 'JudgeAssignment',
        'JudgeScore', 'JudgeReview', 'EventAward', 'EventAwardWinner',
        'CheckInList', 'CheckInListRecord', 'CheckInListEvent', 'SavedView',
        'AttendanceCheck', 'EventCrewMember', 'EventCrewJoinLink',
        'EventGroup', 'EventGroupField', 'RsvpDayCheckIn',
        'MobileRefreshTokenHistory', 'OrganisationEmailTemplate',
        'OrganisationRole', 'CollaboratorPreset',
        'SpeakerCall', 'SpeakerCallFormat', 'SpeakerCallField', 'SpeakerProposal',
        'ProposalSpeaker', 'ProposalAnswer', 'ProposalReview'
      )
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'Event'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'EventPage'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'EventSession'
    `,
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'InstanceSetting'
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype
      FROM pg_constraint
      WHERE conname IN (
        'RSVP_exactly_one_target', 'CheckInEvent_rsvpId_fkey',
        'AuditEvent_organisationId_fkey', 'ApiClient_organisationId_fkey',
        'AuditEvent_actorApiClientId_fkey', 'ApiCredential_secret_hash_length',
        'AuditEvent_single_actor', 'Event_registration_cutoff_mode',
        'EventCollaborator_one_target', 'EventCollaboratorInvite_one_target',
        'EventResource_one_parent', 'EventResource_one_source',
        'Event_valid_time_range', 'Event_positive_capacity',
        'EventSeries_positive_duration', 'EventInstance_valid_time_range',
        'EventSession_valid_time_range', 'OrganisationInvite_usage_pair',
        'EventCollaboratorInvite_usage_pair', 'CheckInEvent_known_action',
        'CheckInEvent_known_source', 'EventFeedbackAnswer_fieldId_fkey',
        'EventFeedbackResponse_identity_capability_pair',
        'EventFeedbackAnswer_typed_value', 'OutboxMessage_attempts_nonnegative',
        'OutboxMessage_state_shape', 'Event_team_min_size_positive',
        'Event_team_max_size_at_least_two', 'Event_team_size_order',
        'Event_team_mode_requires_max_size', 'TeamSeekerProfile_skills_limit',
        'RSVP_teamId_fkey', 'Team_eventId_fkey', 'Team_leaderRsvpId_fkey',
        'RSVP_crew_shape', 'EventCrewMember_rsvpId_fkey',
        'InstanceSetting_email_send_rate_range',
        'EventGroup_max_people_range', 'EventGroup_minor_age_range',
        'EventGroup_valid_time_range', 'Event_group_role_pair',
        'Event_eventGroupId_fkey',
        'Event_check_in_day_start_range', 'RsvpDayCheckIn_known_source',
        'RsvpDayCheckIn_rsvpId_fkey', 'RsvpDayCheckIn_eventId_fkey',
        'Event_walk_in_places_range', 'Event_walk_in_places_mode',
        'RSVP_walk_in_shape', 'RSVP_door_registration_shape',
        'Event_venue_coordinates',
        'Submission_exactly_one_entrant', 'Submission_links_https',
        'Event_submission_window_order', 'SubmissionLink_token_hash_shape',
        'JudgingCriterion_weight_range', 'JudgingCriterion_max_score_range',
        'JudgeScore_score_range', 'EventAwardWinner_place_positive',
        'Event_reviews_per_project_range',
        'Submission_teamId_fkey', 'Submission_rsvpId_fkey',
        'CheckInListRecord_known_source', 'CheckInListEvent_known_action',
        'CheckInListEvent_known_source', 'SavedView_name_length',
        'SavedView_params_object', 'SavedView_eventId_fkey',
        'AttendanceCheck_token_hash_shape', 'AttendanceCheck_note_length',
        'AttendanceCheck_response_pair', 'AttendanceCheck_rsvpId_fkey',
        'AttendanceCheck_eventId_fkey',
        'OrganisationEmailTemplate_kind_shape', 'OrganisationEmailTemplate_html_length',
        'OrganisationEmailTemplate_subject_length', 'OrganisationEmailTemplate_accent_shape',
        'OrganisationEmailTemplate_organisationId_fkey',
        'Membership_custom_role_member_only', 'OrganisationInvite_custom_role_member_only',
        'SpeakerCall_max_proposals_range', 'SpeakerCall_window_order',
        'SpeakerProposal_submitter_shape', 'SpeakerProposal_manage_token_hash_shape',
        'ProposalReview_score_range',
        'SpeakerProposal_response_token_hash_shape', 'SpeakerProposal_decision_pending_only'
      )
    `,
    prisma.$queryRaw`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname IN ('Asset_key_key', 'RSVP_event_attendee_unique', 'RSVP_instance_attendee_unique', 'ApiClient_organisationId_status_idx', 'ApiCredential_apiClientId_revokedAt_idx', 'Team_eventId_nameKey_key', 'Team_joinToken_key', 'Team_manageTokenHash_key', 'TeamJoinRequest_one_pending_per_team_rsvp', 'Submission_teamId_key', 'Submission_rsvpId_key', 'SubmissionLink_tokenHash_key', 'JudgeScore_submissionId_judgeUserId_criterionId_key', 'JudgeReview_submissionId_judgeUserId_key', 'JudgeAssignment_judgeUserId_submissionId_key', 'EventAwardWinner_awardId_place_key', 'EventAwardWinner_awardId_submissionId_key', 'CheckInList_eventId_active_name_key', 'CheckInListRecord_listId_rsvpId_key', 'SavedView_eventId_surface_idx', 'RSVP_eventId_createdAt_id_idx', 'RSVP_eventId_checkedInAt_id_idx', 'Team_eventId_createdAt_id_idx', 'Submission_eventId_createdAt_id_idx', 'Submission_eventId_status_submittedAt_id_idx', 'EventInvite_eventId_createdAt_id_idx', 'AttendanceCheck_rsvpId_key', 'AttendanceCheck_tokenHash_key', 'AttendanceCheck_eventId_response_idx', 'OrganisationEmailTemplate_organisationId_kind_key', 'SpeakerCall_eventId_key', 'SpeakerProposal_manageTokenHash_key', 'ProposalReview_proposalId_reviewerUserId_key', 'SpeakerProposal_responseTokenHash_key')
    `,
    prisma.$queryRaw`
      SELECT trigger_name
      FROM information_schema.triggers
      WHERE trigger_schema = 'public' AND trigger_name IN (
        'audit_fallback_organisation', 'audit_fallback_membership',
        'audit_fallback_event', 'audit_fallback_eventseries',
        'audit_fallback_organisationinvite', 'audit_fallback_eventinvite',
        'audit_fallback_seriesinvite', 'audit_fallback_rsvp',
        'audit_fallback_eventcollaborator',
        'audit_fallback_eventcollaboratorinvite', 'audit_fallback_apiclient',
        'audit_fallback_apiclientscope', 'audit_fallback_apicredential'
      )
    `,
  ]);
  const columnNames = new Set(assetColumns.map((row) => row.column_name));
  const userColumnNames = new Set(userColumns.map((row) => row.column_name));
  const apiCredentialColumnNames = new Set(apiCredentialColumns.map((row) => row.column_name));
  const featureTableNames = new Set(featureTables.map((row) => row.table_name));
  const eventColumnNames = new Set(eventColumns.map((row) => row.column_name));
  const eventPageColumnNames = new Set(eventPageColumns.map((row) => row.column_name));
  const eventSessionColumnNames = new Set(eventSessionColumns.map((row) => row.column_name));
  const nullableFeedbackColumns = new Set(feedbackColumns.filter((row) => row.is_nullable === "YES").map((row) => row.column_name));
  const feedbackAnswerColumnNames = new Set(feedbackAnswerColumns.map((row) => row.column_name));
  const nullableFeedbackAnswerColumns = new Set(feedbackAnswerColumns.filter((row) => row.is_nullable === "YES").map((row) => row.column_name));
  const instanceSettingColumnNames = new Set(instanceSettingColumns.map((row) => row.column_name));
  // Wallet passes opt-in (20270201140000_wallet_passes).
  const organisationColumns = await prisma.$queryRaw`
    SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Organisation'
  `;
  const organisationColumnNames = new Set(organisationColumns.map((row) => row.column_name));
  const constraintNames = new Set(constraints.map((row) => row.conname));
  const indexNames = new Set(indexes.map((row) => row.indexname));
  const triggerNames = new Set(triggers.map((row) => row.trigger_name));
  const missing = [
    ...["certificateTemplate", "certificateRequiresCheckIn"].filter((column) => !certificateFormColumns.some((row) => row.column_name === column)).map((column) => `EventFeedbackForm.${column}`),
    ...["fileData", "key"].filter((column) => !columnNames.has(column)),
    ...["mfaSecretEncrypted", "mfaEnabledAt", "recoveryCodeHashes", "mfaFailedAttempts", "mfaLastFailedAt"].filter((column) => !userColumnNames.has(column)),
    // Account deletion and email change (20270207200300_account_deletion).
    ...["deleteRequestedAt", "deleteScheduledAt", "deleteAttemptedAt", "pendingEmail"].filter((column) => !userColumnNames.has(column)).map((column) => `User.${column}`),
    ...["rsvpId", "certificateToken", "certificateTemplate"].filter((column) => !nullableFeedbackColumns.has(column)),
    ...["fieldKey", "fieldLabel", "fieldType"].filter((column) => !feedbackAnswerColumnNames.has(column)),
    ...["fieldId"].filter((column) => !nullableFeedbackAnswerColumns.has(column)),
    ...["secretHash", "revokedAt", "expiresAt", "lastUsedAt"].filter((column) => !apiCredentialColumnNames.has(column)),
    ...["EventCollaborator", "EventCollaboratorInvite", "EventScheduleItem", "EventPage", "EventPageSection", "EventHighlight", "EventVenue", "EventVenueRoom", "EventSession", "EventSpeaker", "EventSessionSpeaker", "EventSponsor", "EventFaq", "EventResource", "Team", "TeamSeekerProfile", "TeamJoinRequest", "Submission", "SubmissionLink", "JudgingCriterion", "JudgeAssignment", "JudgeScore", "JudgeReview", "EventAward", "EventAwardWinner", "CheckInList", "CheckInListRecord", "CheckInListEvent", "SavedView", "AttendanceCheck", "EventCrewMember", "EventCrewJoinLink", "EventGroup", "EventGroupField", "RsvpDayCheckIn", "MobileRefreshTokenHistory", "OrganisationEmailTemplate", "OrganisationRole", "CollaboratorPreset", "SpeakerCall", "SpeakerCallFormat", "SpeakerCallField", "SpeakerProposal", "ProposalSpeaker", "ProposalAnswer", "ProposalReview"].filter((table) => !featureTableNames.has(table)),
    // Call for speakers (20270205020000_speaker_call).
    ...["SpeakerCall_max_proposals_range", "SpeakerCall_window_order", "SpeakerProposal_submitter_shape", "SpeakerProposal_manage_token_hash_shape", "ProposalReview_score_range", "SpeakerProposal_response_token_hash_shape", "SpeakerProposal_decision_pending_only"].filter((name) => !constraintNames.has(name)),
    ...["SpeakerCall_eventId_key", "SpeakerProposal_manageTokenHash_key", "ProposalReview_proposalId_reviewerUserId_key", "SpeakerProposal_responseTokenHash_key"].filter((name) => !indexNames.has(name)),
    ...["registrationClosesAt", "registrationLeadMinutes", "checkInStationPinHash", "checkInStationPinEncrypted", "checkInStationSecretVersion", "registrationMode", "teamMinSize", "teamMaxSize", "soloPolicy", "submissionsEnabled", "submissionsOpenAt", "submissionsCloseAt", "judgingStatus", "judgesSeeAll", "projectGalleryPublic", "resultsPublishedAt", "resultsAnnouncedAt", "reviewsPerProject", "scoreNormalization", "emailEntrantsOnResults", "emailSubmissionReceipts", "attendanceCheckReleaseOnDecline", "eventGroupId", "groupRole", "dailyCheckIn", "checkInDayStartMinute", "entryMode", "walkInPlaces", "stationCanAdmitWalkIns", "stationCanOverrideCapacity"].filter((column) => !eventColumnNames.has(column)),
    ...["isPublished"].filter((column) => !eventPageColumnNames.has(column)),
    // Share kits (20270201120500_share_kits).
    ...["shareKitsEnabled", "shareKitBackground"].filter((column) => !eventPageColumnNames.has(column)).map((column) => `EventPage.${column}`),
    // Personal agenda switch (20270207160100_agenda_switch).
    ...(eventPageColumnNames.has("agendaEnabled") ? [] : ["EventPage.agendaEnabled"]),
    ...["delayMinutes"].filter((column) => !eventSessionColumnNames.has(column)),
    ...["smtpPasswordEncrypted", "googleClientSecretEncrypted", "opsWebhookUrlEncrypted", "opsWebhookEnabled", "opsWebhookIncludeWarnings", "hostingCreditEnabled", "hostingCreditName", "hostingCreditUrl", "hostingCreditDescription", "hostingCreditShowLogo", "emailSendRatePerMinute"].filter((column) => !instanceSettingColumnNames.has(column)).map((column) => `InstanceSetting.${column}`),
    // Wallet passes (20270201140000_wallet_passes).
    ...["latitude", "longitude"].filter((column) => !eventColumnNames.has(column)).map((column) => `Event.${column}`),
    ...["appleWalletPassTypeId", "appleWalletTeamId", "appleWalletKeysEncrypted", "appleWalletCertExpiresAt", "googleWalletIssuerId", "googleWalletAccountEmail", "googleWalletKeyEncrypted"].filter((column) => !instanceSettingColumnNames.has(column)).map((column) => `InstanceSetting.${column}`),
    ...["Event_venue_coordinates"].filter((name) => !constraintNames.has(name)),
    ...(organisationColumnNames.has("walletPassesEnabled") ? [] : ["Organisation.walletPassesEnabled"]),
    // Notion sync: the instance's Notion app (20270207200400_notion_integration).
    ...["notionClientId", "notionClientSecretEncrypted"].filter((column) => !instanceSettingColumnNames.has(column)).map((column) => `InstanceSetting.${column}`),
    // Instance branding (20261228000000_instance_branding).
    ...["instanceName", "instanceLogoKey", "instanceHomePath"].filter((column) => !instanceSettingColumnNames.has(column)).map((column) => `InstanceSetting.${column}`),
    ...["RSVP_exactly_one_target", "CheckInEvent_rsvpId_fkey", "AuditEvent_organisationId_fkey", "ApiClient_organisationId_fkey", "AuditEvent_actorApiClientId_fkey", "ApiCredential_secret_hash_length", "AuditEvent_single_actor", "Event_registration_cutoff_mode", "EventCollaborator_one_target", "EventCollaboratorInvite_one_target", "EventResource_one_parent", "EventResource_one_source", "Event_valid_time_range", "Event_positive_capacity", "EventSeries_positive_duration", "EventInstance_valid_time_range", "EventSession_valid_time_range", "OrganisationInvite_usage_pair", "EventCollaboratorInvite_usage_pair", "CheckInEvent_known_action", "CheckInEvent_known_source", "EventFeedbackAnswer_fieldId_fkey", "EventFeedbackResponse_identity_capability_pair", "EventFeedbackAnswer_typed_value", "OutboxMessage_attempts_nonnegative", "OutboxMessage_state_shape", "Event_team_min_size_positive", "Event_team_max_size_at_least_two", "Event_team_size_order", "Event_team_mode_requires_max_size", "TeamSeekerProfile_skills_limit", "RSVP_teamId_fkey", "Team_eventId_fkey", "Team_leaderRsvpId_fkey", "Submission_exactly_one_entrant", "Submission_links_https", "Event_submission_window_order", "SubmissionLink_token_hash_shape", "JudgingCriterion_weight_range", "JudgingCriterion_max_score_range", "JudgeScore_score_range", "EventAwardWinner_place_positive", "Event_reviews_per_project_range", "Submission_teamId_fkey", "Submission_rsvpId_fkey", "CheckInListRecord_known_source", "CheckInListEvent_known_action", "CheckInListEvent_known_source", "SavedView_name_length", "SavedView_params_object", "SavedView_eventId_fkey", "AttendanceCheck_token_hash_shape", "AttendanceCheck_note_length", "AttendanceCheck_response_pair", "AttendanceCheck_rsvpId_fkey", "AttendanceCheck_eventId_fkey", "RSVP_crew_shape", "EventCrewMember_rsvpId_fkey", "EventGroup_max_people_range", "EventGroup_minor_age_range", "EventGroup_valid_time_range", "Event_group_role_pair", "Event_eventGroupId_fkey", "Event_check_in_day_start_range", "RsvpDayCheckIn_known_source", "RsvpDayCheckIn_rsvpId_fkey", "RsvpDayCheckIn_eventId_fkey", "Event_walk_in_places_range", "Event_walk_in_places_mode", "RSVP_walk_in_shape", "RSVP_door_registration_shape", "InstanceSetting_email_send_rate_range", "OrganisationEmailTemplate_kind_shape", "OrganisationEmailTemplate_html_length", "OrganisationEmailTemplate_subject_length", "OrganisationEmailTemplate_accent_shape", "OrganisationEmailTemplate_organisationId_fkey", "Membership_custom_role_member_only", "OrganisationInvite_custom_role_member_only"].filter((name) => !constraintNames.has(name)),
    ...(constraints.some((row) => row.conname === "RsvpDayCheckIn_rsvpId_fkey" && row.confdeltype === "c") ? [] : ["RsvpDayCheckIn_rsvpId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "Event_eventGroupId_fkey" && row.confdeltype === "a") ? [] : ["Event_eventGroupId_fkey:ON DELETE NO ACTION"]),
    ...(constraints.some((row) => row.conname === "EventCrewMember_rsvpId_fkey" && row.confdeltype === "c") ? [] : ["EventCrewMember_rsvpId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "SavedView_eventId_fkey" && row.confdeltype === "c") ? [] : ["SavedView_eventId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "AttendanceCheck_rsvpId_fkey" && row.confdeltype === "c") ? [] : ["AttendanceCheck_rsvpId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "AttendanceCheck_eventId_fkey" && row.confdeltype === "c") ? [] : ["AttendanceCheck_eventId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "RSVP_teamId_fkey" && row.confdeltype === "n") ? [] : ["RSVP_teamId_fkey:ON DELETE SET NULL"]),
    ...(constraints.some((row) => row.conname === "Submission_teamId_fkey" && row.confdeltype === "c") ? [] : ["Submission_teamId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "Submission_rsvpId_fkey" && row.confdeltype === "c") ? [] : ["Submission_rsvpId_fkey:ON DELETE CASCADE"]),
    ...(constraints.some((row) => row.conname === "EventFeedbackAnswer_fieldId_fkey" && row.confdeltype === "n") ? [] : ["EventFeedbackAnswer_fieldId_fkey:ON DELETE SET NULL"]),
    ...["Asset_key_key", "RSVP_event_attendee_unique", "RSVP_instance_attendee_unique", "ApiClient_organisationId_status_idx", "ApiCredential_apiClientId_revokedAt_idx", "Team_eventId_nameKey_key", "Team_joinToken_key", "Team_manageTokenHash_key", "TeamJoinRequest_one_pending_per_team_rsvp", "Submission_teamId_key", "Submission_rsvpId_key", "SubmissionLink_tokenHash_key", "JudgeScore_submissionId_judgeUserId_criterionId_key", "JudgeReview_submissionId_judgeUserId_key", "JudgeAssignment_judgeUserId_submissionId_key", "EventAwardWinner_awardId_place_key", "EventAwardWinner_awardId_submissionId_key", "CheckInList_eventId_active_name_key", "CheckInListRecord_listId_rsvpId_key", "SavedView_eventId_surface_idx", "RSVP_eventId_createdAt_id_idx", "RSVP_eventId_checkedInAt_id_idx", "Team_eventId_createdAt_id_idx", "Submission_eventId_createdAt_id_idx", "Submission_eventId_status_submittedAt_id_idx", "EventInvite_eventId_createdAt_id_idx", "AttendanceCheck_rsvpId_key", "AttendanceCheck_tokenHash_key", "AttendanceCheck_eventId_response_idx", "OrganisationEmailTemplate_organisationId_kind_key"].filter((name) => !indexNames.has(name)),
    ...["audit_fallback_organisation", "audit_fallback_membership", "audit_fallback_event", "audit_fallback_eventseries", "audit_fallback_organisationinvite", "audit_fallback_eventinvite", "audit_fallback_seriesinvite", "audit_fallback_rsvp", "audit_fallback_eventcollaborator", "audit_fallback_eventcollaboratorinvite", "audit_fallback_apiclient", "audit_fallback_apiclientscope", "audit_fallback_apicredential"].filter((name) => !triggerNames.has(name)),
  ];
  // Privacy settings and removing personal details (20261229000000_privacy_settings).
  const privacyColumns = await prisma.$queryRaw`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('InstanceSetting', 'EventGroup', 'PassBooking')
  `;
  const privacyColumnNames = new Set(privacyColumns.map((row) => `${row.table_name}.${row.column_name}`));
  missing.push(...[
    "InstanceSetting.privacyOperatorName", "InstanceSetting.privacyContactEmail", "InstanceSetting.privacyChildrenEnabled",
    "InstanceSetting.privacyChildrenText", "InstanceSetting.privacyUpdatedAt", "EventGroup.personalDataRemovedAt", "PassBooking.dataRemovedAt",
    // Editable legal pages (20270102000000_legal_pages).
    "InstanceSetting.privacyPolicyBody", "InstanceSetting.privacyPolicyBodyUpdatedAt", "InstanceSetting.termsBody", "InstanceSetting.termsUpdatedAt",
  ].filter((column) => !privacyColumnNames.has(column)));
  // Event-group passes (20261223000000_group_passes) and walk-in registrations
  // (20261230000000_walk_in_entry; its Event columns and CHECKs are above).
  const [passTables, passColumns, passConstraints, passIndexes] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('Pass', 'PassBooking', 'PassAnswer')
    `,
    prisma.$queryRaw`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('RSVP', 'EventGroup')
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype
      FROM pg_constraint
      WHERE conname IN ('RSVP_pass_attendee_key', 'RSVP_crew_without_pass', 'EventGroup_accent_color_hex', 'RSVP_passId_fkey')
    `,
    prisma.$queryRaw`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname IN ('RSVP_eventId_passId_key', 'Pass_scanCode_key', 'Pass_viewToken_key', 'PassBooking_manageTokenHash_key', 'PassBooking_eventGroupId_contactEmail_key')
    `,
  ]);
  const passTableNames = new Set(passTables.map((row) => row.table_name));
  const passColumnNames = new Set(passColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const passConstraintNames = new Set(passConstraints.map((row) => row.conname));
  const passIndexNames = new Set(passIndexes.map((row) => row.indexname));
  missing.push(
    ...["Pass", "PassBooking", "PassAnswer"].filter((table) => !passTableNames.has(table)),
    ...["RSVP.passId", "RSVP.isWalkIn", "EventGroup.accentColor"].filter((column) => !passColumnNames.has(column)),
    ...["RSVP_pass_attendee_key", "RSVP_crew_without_pass", "EventGroup_accent_color_hex"].filter((name) => !passConstraintNames.has(name)),
    // Deleting a pass that still has registrations is refused, never cascaded.
    ...(passConstraints.some((row) => row.conname === "RSVP_passId_fkey" && row.confdeltype === "a") ? [] : ["RSVP_passId_fkey:ON DELETE NO ACTION"]),
    ...["RSVP_eventId_passId_key", "Pass_scanCode_key", "Pass_viewToken_key", "PassBooking_manageTokenHash_key", "PassBooking_eventGroupId_contactEmail_key"].filter((name) => !passIndexNames.has(name)),
  );
  // Parents registering their children (20270104000000_parent_child_registration).
  const [childColumns, childConstraints, childIndexes] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('Event', 'EventGroup', 'Pass', 'RSVP')
        AND column_name IN ('allowChildren', 'maxChildrenPerRegistration', 'age', 'isChild', 'guardianRsvpId', 'guardianName', 'guardianEmail', 'guardianConsentAt', 'guardianConsentVersion')
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype
      FROM pg_constraint
      WHERE conname IN ('Event_max_children_range', 'EventGroup_max_children_range', 'Pass_age_range', 'RSVP_guardian_child_key', 'RSVP_child_guardian_recorded', 'RSVP_guardianRsvpId_fkey')
    `,
    prisma.$queryRaw`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'RSVP_guardianRsvpId_idx'
    `,
  ]);
  const childColumnNames = new Set(childColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const childConstraintNames = new Set(childConstraints.map((row) => row.conname));
  missing.push(
    ...["Event.allowChildren", "Event.maxChildrenPerRegistration", "EventGroup.allowChildren", "EventGroup.maxChildrenPerRegistration", "Pass.age", "Pass.isChild", "RSVP.guardianRsvpId", "RSVP.guardianName", "RSVP.guardianEmail", "RSVP.guardianConsentAt", "RSVP.guardianConsentVersion"].filter((column) => !childColumnNames.has(column)),
    ...["Event_max_children_range", "EventGroup_max_children_range", "Pass_age_range", "RSVP_guardian_child_key", "RSVP_child_guardian_recorded"].filter((name) => !childConstraintNames.has(name)),
    // Deleting a parent's registration keeps the children's (the link is cleared).
    ...(childConstraints.some((row) => row.conname === "RSVP_guardianRsvpId_fkey" && row.confdeltype === "n") ? [] : ["RSVP_guardianRsvpId_fkey:ON DELETE SET NULL"]),
    ...(childIndexes.length === 1 ? [] : ["RSVP_guardianRsvpId_idx"]),
  );
  // Hashed organisation invite links and co-organiser grant age (20270103000700_org_invite_token_hash).
  const [inviteColumns, inviteConstraints, inviteIndexes, rawInviteTokens] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('OrganisationInvite', 'EventCollaborator')
    `,
    prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conname = 'OrganisationInvite_token_hash_shape'`,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'OrganisationInvite_tokenHash_key'`,
    prisma.$queryRaw`SELECT count(*)::int AS count FROM "OrganisationInvite" WHERE "token" NOT LIKE 'hashed:%'`,
  ]);
  const inviteColumnNames = new Set(inviteColumns.map((row) => `${row.table_name}.${row.column_name}`));
  missing.push(
    ...["OrganisationInvite.tokenHash", "EventCollaborator.updatedAt", "EventCollaborator.grantedByUserId"].filter((column) => !inviteColumnNames.has(column)),
    ...(inviteConstraints.length > 0 ? [] : ["OrganisationInvite_token_hash_shape"]),
    ...(inviteIndexes.length > 0 ? [] : ["OrganisationInvite_tokenHash_key"]),
  );
  // Per-occurrence series running-order delays (20270103000900_series_schedule_delay_occurrence).
  const scheduleItemColumns = await prisma.$queryRaw`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'EventScheduleItem' AND column_name = 'delayInstanceId'
  `;
  if (scheduleItemColumns.length === 0) missing.push("EventScheduleItem.delayInstanceId");
  // Registration status history (20270113000000_rsvp_status_changes): the
  // table, its CHECKs, the writer trigger on RSVP and the cleanup triggers.
  const [historyTables, historyConstraints, historyTriggers] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'RsvpStatusChange'`,
    prisma.$queryRaw`
      SELECT conname FROM pg_constraint
      WHERE conname IN ('RsvpStatusChange_one_target', 'RsvpStatusChange_changed', 'RsvpStatusChange_known_reason')
    `,
    prisma.$queryRaw`
      SELECT t.tgname, c.relname FROM pg_trigger t INNER JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND t.tgname IN ('rsvp_status_history', 'rsvp_status_history_cleanup_event', 'rsvp_status_history_cleanup_instance')
    `,
  ]);
  const historyConstraintNames = new Set(historyConstraints.map((row) => row.conname));
  const historyTriggerNames = new Set(historyTriggers.map((row) => `${row.relname}.${row.tgname}`));
  missing.push(
    ...(historyTables.length > 0 ? [] : ["RsvpStatusChange"]),
    ...["RsvpStatusChange_one_target", "RsvpStatusChange_changed", "RsvpStatusChange_known_reason"].filter((name) => !historyConstraintNames.has(name)),
    ...["RSVP.rsvp_status_history", "Event.rsvp_status_history_cleanup_event", "EventInstance.rsvp_status_history_cleanup_instance"].filter((name) => !historyTriggerNames.has(name)),
  );
  // Per-broadcast delivery counts (20270113000100_broadcast_delivery_counts).
  const [broadcastCountColumns, broadcastCountConstraints] = await Promise.all([
    prisma.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'EventBroadcast' AND column_name IN ('deliveredCount', 'failedCount', 'skippedCount')
    `,
    prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conname = 'EventBroadcast_delivery_counts_shape' AND convalidated`,
  ]);
  const broadcastCountColumnNames = new Set(broadcastCountColumns.map((row) => row.column_name));
  missing.push(
    ...["deliveredCount", "failedCount", "skippedCount"].filter((column) => !broadcastCountColumnNames.has(column)).map((column) => `EventBroadcast.${column}`),
    ...(broadcastCountConstraints.length > 0 ? [] : ["EventBroadcast_delivery_counts_shape"]),
  );
  // Machine API check-in feed (20270207200100_check_in_recorded_at): the column and its database-side default.
  const checkInRecordedAt = await prisma.$queryRaw`
    SELECT column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'CheckInEvent' AND column_name = 'recordedAt'
  `;
  if (checkInRecordedAt.length === 0 || !checkInRecordedAt[0].column_default) missing.push("CheckInEvent.recordedAt");
  // Share kit background CHECK (20270201120500_share_kits).
  const shareKitConstraints = await prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conname = 'EventPage_share_kit_background_known' AND convalidated`;
  if (shareKitConstraints.length === 0) missing.push("EventPage_share_kit_background_known");
  // Shared badge designs (20270201120000_event_badge_designs).
  const [badgeDesignTables, badgeDesignConstraints, badgeDesignIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'EventBadgeDesign'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('EventBadgeDesign_design_object', 'EventBadgeDesign_design_size', 'EventBadgeDesign_version_positive', 'EventBadgeDesign_eventId_fkey', 'EventBadgeDesign_updatedByUserId_fkey')
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'EventBadgeDesign_eventId_key'`,
  ]);
  const badgeDesignConstraintNames = new Set(badgeDesignConstraints.map((row) => row.conname));
  missing.push(
    ...(badgeDesignTables.length > 0 ? [] : ["EventBadgeDesign"]),
    ...["EventBadgeDesign_design_object", "EventBadgeDesign_design_size", "EventBadgeDesign_version_positive"].filter((name) => !badgeDesignConstraintNames.has(name)),
    ...(badgeDesignConstraints.some((row) => row.conname === "EventBadgeDesign_eventId_fkey" && row.confdeltype === "c") ? [] : ["EventBadgeDesign_eventId_fkey:ON DELETE CASCADE"]),
    ...(badgeDesignConstraints.some((row) => row.conname === "EventBadgeDesign_updatedByUserId_fkey" && row.confdeltype === "n") ? [] : ["EventBadgeDesign_updatedByUserId_fkey:ON DELETE SET NULL"]),
    ...(badgeDesignIndexes.length > 0 ? [] : ["EventBadgeDesign_eventId_key"]),
  );
  // API-client check-ins (20270208040000_api_client_actor): the actor column,
  // its SET NULL foreign key, and 'api' in both known-source CHECKs.
  const [apiActorColumns, apiActorConstraints] = await Promise.all([
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'CheckInEvent' AND column_name = 'actorApiClientId'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname IN ('CheckInEvent_actorApiClientId_fkey', 'CheckInEvent_api_actor_source', 'CheckInEvent_known_source', 'RsvpDayCheckIn_known_source') AND convalidated
    `,
  ]);
  missing.push(
    ...(apiActorColumns.length > 0 ? [] : ["CheckInEvent.actorApiClientId"]),
    ...(apiActorConstraints.some((row) => row.conname === "CheckInEvent_actorApiClientId_fkey" && row.confdeltype === "n") ? [] : ["CheckInEvent_actorApiClientId_fkey:ON DELETE SET NULL"]),
    ...(apiActorConstraints.some((row) => row.conname === "CheckInEvent_api_actor_source") ? [] : ["CheckInEvent_api_actor_source"]),
    ...["CheckInEvent_known_source", "RsvpDayCheckIn_known_source"]
      .filter((name) => !apiActorConstraints.some((row) => row.conname === name && String(row.definition).includes("'api'")))
      .map((name) => `${name}:api`),
  );
  // Machine API idempotency keys (20270209070000_api_idempotency_keys).
  const [idempotencyTables, idempotencyConstraints, idempotencyIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ApiIdempotencyKey'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('ApiIdempotencyKey_digest_length', 'ApiIdempotencyKey_response_shape', 'ApiIdempotencyKey_expiry_after_creation', 'ApiIdempotencyKey_apiClientId_fkey') AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('ApiIdempotencyKey_apiClientId_keyHash_key', 'ApiIdempotencyKey_expiresAt_idx')`,
  ]);
  const idempotencyConstraintNames = new Set(idempotencyConstraints.map((row) => row.conname));
  const idempotencyIndexNames = new Set(idempotencyIndexes.map((row) => row.indexname));
  missing.push(
    ...(idempotencyTables.length > 0 ? [] : ["ApiIdempotencyKey"]),
    ...["ApiIdempotencyKey_digest_length", "ApiIdempotencyKey_response_shape", "ApiIdempotencyKey_expiry_after_creation"].filter((name) => !idempotencyConstraintNames.has(name)),
    ...(idempotencyConstraints.some((row) => row.conname === "ApiIdempotencyKey_apiClientId_fkey" && row.confdeltype === "c") ? [] : ["ApiIdempotencyKey_apiClientId_fkey:ON DELETE CASCADE"]),
    ...["ApiIdempotencyKey_apiClientId_keyHash_key", "ApiIdempotencyKey_expiresAt_idx"].filter((name) => !idempotencyIndexNames.has(name)),
  );
  // Email template drafts from AI assistants (20270210040000_email_template_drafts).
  const [draftTables, draftConstraints, draftIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'OrganisationEmailTemplateDraft'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('OrganisationEmailTemplateDraft_kind_shape', 'OrganisationEmailTemplateDraft_html_length', 'OrganisationEmailTemplateDraft_subject_length', 'OrganisationEmailTemplateDraft_accent_shape', 'OrganisationEmailTemplateDraft_organisationId_fkey', 'OrganisationEmailTemplateDraft_savedByApiClientId_fkey') AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('OrganisationEmailTemplateDraft_organisationId_kind_key', 'OrganisationEmailTemplateDraft_savedByApiClientId_idx')`,
  ]);
  const draftConstraintNames = new Set(draftConstraints.map((row) => row.conname));
  const draftIndexNames = new Set(draftIndexes.map((row) => row.indexname));
  missing.push(
    ...(draftTables.length > 0 ? [] : ["OrganisationEmailTemplateDraft"]),
    ...["OrganisationEmailTemplateDraft_kind_shape", "OrganisationEmailTemplateDraft_html_length", "OrganisationEmailTemplateDraft_subject_length", "OrganisationEmailTemplateDraft_accent_shape"].filter((name) => !draftConstraintNames.has(name)),
    ...(draftConstraints.some((row) => row.conname === "OrganisationEmailTemplateDraft_organisationId_fkey" && row.confdeltype === "c") ? [] : ["OrganisationEmailTemplateDraft_organisationId_fkey:ON DELETE CASCADE"]),
    ...(draftConstraints.some((row) => row.conname === "OrganisationEmailTemplateDraft_savedByApiClientId_fkey" && row.confdeltype === "n") ? [] : ["OrganisationEmailTemplateDraft_savedByApiClientId_fkey:ON DELETE SET NULL"]),
    ...["OrganisationEmailTemplateDraft_organisationId_kind_key", "OrganisationEmailTemplateDraft_savedByApiClientId_idx"].filter((name) => !draftIndexNames.has(name)),
  );
  // Follow an organisation (20270206180100_organisation_followers).
  const [followerTables, followerEventColumns, followerConstraints, followerIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'OrganisationFollower'`,
    prisma.$queryRaw`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'Event' AND column_name IN ('followersNotifiedAt', 'followersNotifiedCount')
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('OrganisationFollower_known_source', 'OrganisationFollower_email_key_shape', 'OrganisationFollower_token_hash_shape', 'OrganisationFollower_email_trimmed', 'OrganisationFollower_organisationId_fkey', 'OrganisationFollower_userId_fkey')
    `,
    prisma.$queryRaw`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname IN ('OrganisationFollower_organisationId_email_key', 'OrganisationFollower_confirmTokenHash_key', 'OrganisationFollower_organisationId_confirmedAt_idx', 'OrganisationFollower_organisationId_emailKey_idx')
    `,
  ]);
  const followerColumnNames = new Set(followerEventColumns.map((row) => row.column_name));
  const followerConstraintNames = new Set(followerConstraints.map((row) => row.conname));
  const followerIndexNames = new Set(followerIndexes.map((row) => row.indexname));
  missing.push(
    ...(followerTables.length > 0 ? [] : ["OrganisationFollower"]),
    ...["followersNotifiedAt", "followersNotifiedCount"].filter((column) => !followerColumnNames.has(column)).map((column) => `Event.${column}`),
    ...["OrganisationFollower_known_source", "OrganisationFollower_email_key_shape", "OrganisationFollower_token_hash_shape", "OrganisationFollower_email_trimmed"].filter((name) => !followerConstraintNames.has(name)),
    ...(followerConstraints.some((row) => row.conname === "OrganisationFollower_organisationId_fkey" && row.confdeltype === "c") ? [] : ["OrganisationFollower_organisationId_fkey:ON DELETE CASCADE"]),
    ...(followerConstraints.some((row) => row.conname === "OrganisationFollower_userId_fkey" && row.confdeltype === "c") ? [] : ["OrganisationFollower_userId_fkey:ON DELETE CASCADE"]),
    ...["OrganisationFollower_organisationId_email_key", "OrganisationFollower_confirmTokenHash_key", "OrganisationFollower_organisationId_confirmedAt_idx", "OrganisationFollower_organisationId_emailKey_idx"].filter((name) => !followerIndexNames.has(name)),
  );
  // Integrations framework (20270206180000_integrations_framework).
  const integrationTableNames = ["IntegrationConnection", "IntegrationSync", "IntegrationSyncRow", "IntegrationQuotaWindow"];
  const integrationCheckNames = [
    "IntegrationConnection_account_label_length",
    "IntegrationConnection_last_error_length",
    "IntegrationSync_columns_count",
    "IntegrationSync_last_error_length",
    "IntegrationSync_failures_nonnegative",
    "IntegrationSyncRow_version_positive",
    "IntegrationQuotaWindow_used_nonnegative",
    // Notion sync (20270207200400_notion_integration): the adapter's target state.
    "IntegrationSync_target_state_length",
  ];
  const [integrationTables, integrationConstraints, integrationIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(${integrationTableNames})`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname = ANY(${[...integrationCheckNames, "IntegrationSyncRow_rsvpId_fkey", "IntegrationSyncRow_syncId_fkey", "IntegrationSync_eventId_fkey"]})
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('IntegrationSyncRow_syncId_rsvpId_key', 'IntegrationSyncRow_rsvpId_idx')`,
  ]);
  const integrationTableSet = new Set(integrationTables.map((row) => row.table_name));
  const integrationConstraintNames = new Set(integrationConstraints.map((row) => row.conname));
  const integrationIndexNames = new Set(integrationIndexes.map((row) => row.indexname));
  missing.push(
    ...integrationTableNames.filter((name) => !integrationTableSet.has(name)),
    ...integrationCheckNames.filter((name) => !integrationConstraintNames.has(name)),
    // A deleted registration keeps its row (rsvpId NULL) so the worker can delete the outside copy.
    ...(integrationConstraints.some((row) => row.conname === "IntegrationSyncRow_rsvpId_fkey" && row.confdeltype === "n") ? [] : ["IntegrationSyncRow_rsvpId_fkey:ON DELETE SET NULL"]),
    ...(integrationConstraints.some((row) => row.conname === "IntegrationSyncRow_syncId_fkey" && row.confdeltype === "c") ? [] : ["IntegrationSyncRow_syncId_fkey:ON DELETE CASCADE"]),
    ...(integrationConstraints.some((row) => row.conname === "IntegrationSync_eventId_fkey" && row.confdeltype === "c") ? [] : ["IntegrationSync_eventId_fkey:ON DELETE CASCADE"]),
    ...["IntegrationSyncRow_syncId_rsvpId_key", "IntegrationSyncRow_rsvpId_idx"].filter((name) => !integrationIndexNames.has(name)),
  );
  // Google Sheets sync (20270208070000_google_sheets_sync): the instance switch.
  const googleSheetsColumns = await prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'InstanceSetting' AND column_name = 'googleSheetsSyncEnabled'`;
  if (googleSheetsColumns.length === 0) missing.push("InstanceSetting.googleSheetsSyncEnabled");
  // Wallet pass live updates (20270205153140_wallet_pass_updates): the switch,
  // the three tables, the source foreign keys (cleared, never cascaded, so a
  // cancellation is delivered) and the change triggers.
  const walletTriggerNames = [
    "wallet_pass_rsvp_changed", "wallet_pass_rsvp_added", "wallet_pass_rsvp_removed", "wallet_pass_event_changed",
    "wallet_pass_event_page_changed", "wallet_pass_event_instance_changed", "wallet_pass_event_series_changed",
    "wallet_pass_event_group_changed", "wallet_pass_organisation_changed", "wallet_pass_holder_changed", "wallet_pass_source_removed",
  ];
  const [walletTables, walletColumns, walletConstraints, walletTriggers] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('WalletPass', 'WalletPassToken', 'WalletDeviceRegistration')`,
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'InstanceSetting' AND column_name = 'walletLiveUpdatesEnabled'`,
    prisma.$queryRaw`SELECT conname, confdeltype FROM pg_constraint WHERE conname IN ('WalletPass_rsvpId_fkey', 'WalletPass_passId_fkey')`,
    prisma.$queryRaw`SELECT DISTINCT trigger_name FROM information_schema.triggers WHERE trigger_schema = 'public' AND trigger_name LIKE 'wallet_pass_%'`,
  ]);
  const walletTableNames = new Set(walletTables.map((row) => row.table_name));
  const walletTriggerSet = new Set(walletTriggers.map((row) => row.trigger_name));
  missing.push(
    ...["WalletPass", "WalletPassToken", "WalletDeviceRegistration"].filter((table) => !walletTableNames.has(table)),
    ...(walletColumns.length > 0 ? [] : ["InstanceSetting.walletLiveUpdatesEnabled"]),
    ...["WalletPass_rsvpId_fkey", "WalletPass_passId_fkey"].filter((name) => !walletConstraints.some((row) => row.conname === name && row.confdeltype === "n")).map((name) => `${name}:ON DELETE SET NULL`),
    ...walletTriggerNames.filter((name) => !walletTriggerSet.has(name)),
  );
  // Sponsor portal (20270204130200_sponsor_portal).
  const sponsorPortalTables = ["EventSponsorContact", "EventSponsorRevision", "EventSponsorDeliverable", "EventSponsorDeliverableSubmission"];
  const sponsorPortalConstraintNames = ["EventSponsorContact_token_digest_shape", "EventSponsorContact_email_lower", "EventSponsorRevision_review_shape", "EventSponsorDeliverableSubmission_file_shape"];
  const sponsorPortalIndexNames = ["EventSponsorContact_portalTokenHash_key", "EventSponsorContact_sponsorId_email_key", "EventSponsorRevision_one_pending", "EventSponsorDeliverableSubmission_deliverableId_sponsorId_key"];
  const [sponsorTables, sponsorConstraints, sponsorIndexes, sponsorPermission] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(${sponsorPortalTables}::text[])`,
    prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conname = ANY(${sponsorPortalConstraintNames}::text[]) AND convalidated`,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY(${sponsorPortalIndexNames}::text[])`,
    prisma.$queryRaw`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'EventPermission' AND e.enumlabel = 'MANAGE_SPONSORS'`,
  ]);
  const sponsorTableNames = new Set(sponsorTables.map((row) => row.table_name));
  const sponsorConstraintSet = new Set(sponsorConstraints.map((row) => row.conname));
  const sponsorIndexSet = new Set(sponsorIndexes.map((row) => row.indexname));
  missing.push(
    ...sponsorPortalTables.filter((table) => !sponsorTableNames.has(table)),
    ...sponsorPortalConstraintNames.filter((name) => !sponsorConstraintSet.has(name)),
    ...sponsorPortalIndexNames.filter((name) => !sponsorIndexSet.has(name)),
    ...(sponsorPermission.length > 0 ? [] : ["EventPermission.MANAGE_SPONSORS"]),
  );
  // Sponsor staff passes (20270208030000_sponsor_staff_passes).
  const [staffColumns, staffConstraints, staffIndexes] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND ((table_name = 'EventSponsor' AND column_name = 'staffPassLimit') OR (table_name = 'RSVP' AND column_name = 'sponsorId'))
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('EventSponsor_staff_pass_limit_range', 'RSVP_sponsor_staff_shape', 'RSVP_sponsor_key', 'RSVP_sponsorId_fkey') AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'RSVP_sponsorId_idx'`,
  ]);
  const staffColumnNames = new Set(staffColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const staffConstraintNames = new Set(staffConstraints.map((row) => row.conname));
  missing.push(
    ...["EventSponsor.staffPassLimit", "RSVP.sponsorId"].filter((name) => !staffColumnNames.has(name)),
    ...["EventSponsor_staff_pass_limit_range", "RSVP_sponsor_staff_shape", "RSVP_sponsor_key"].filter((name) => !staffConstraintNames.has(name)),
    ...(staffConstraints.some((row) => row.conname === "RSVP_sponsorId_fkey" && row.confdeltype === "c") ? [] : ["RSVP_sponsorId_fkey:ON DELETE CASCADE"]),
    ...(staffIndexes.length > 0 ? [] : ["RSVP_sponsorId_idx"]),
  );
  // Sponsor leads (20270208060000_sponsor_leads).
  const leadIndexNames = ["EventSponsor_boothCode_key", "SponsorLead_sponsorId_rsvpId_key", "SponsorLead_rsvpId_idx", "SponsorLead_sponsorId_consentAt_idx"];
  const [leadTables, leadColumns, leadConstraints, leadIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'SponsorLead'`,
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'EventSponsor' AND column_name = 'boothCode'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('EventSponsor_booth_code_shape', 'SponsorLead_shares_something', 'SponsorLead_consent_version_shape', 'SponsorLead_sponsorId_fkey', 'SponsorLead_rsvpId_fkey') AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY(${leadIndexNames}::text[])`,
  ]);
  const leadConstraintNames = new Set(leadConstraints.map((row) => row.conname));
  const leadIndexSet = new Set(leadIndexes.map((row) => row.indexname));
  missing.push(
    ...(leadTables.length > 0 ? [] : ["SponsorLead"]),
    ...(leadColumns.length > 0 ? [] : ["EventSponsor.boothCode"]),
    ...["EventSponsor_booth_code_shape", "SponsorLead_shares_something", "SponsorLead_consent_version_shape"].filter((name) => !leadConstraintNames.has(name)),
    ...["SponsorLead_sponsorId_fkey", "SponsorLead_rsvpId_fkey"].filter((name) => !leadConstraints.some((row) => row.conname === name && row.confdeltype === "c")).map((name) => `${name}:ON DELETE CASCADE`),
    ...leadIndexNames.filter((name) => !leadIndexSet.has(name)),
  );
  // Speaker portal (20270210050000_speaker_portal).
  const speakerPortalTables = ["EventSpeakerRevision", "EventSpeakerQuestion", "EventSpeakerAnswer"];
  const speakerPortalColumns = ["EventSpeaker.email", "EventSpeaker.portalTokenHash", "EventSpeaker.invitedAt", "EventSpeaker.lastOpenedAt", "EventSessionSpeaker.confirmedAt", "EventResource.speakerId", "EventResource.fileName", "EventResource.fileSize", "EventPage.speakerEditsLive", "EventPage.speakerTickets", "RSVP.speakerId"];
  const speakerPortalChecks = ["EventSpeakerRevision_review_shape", "EventSpeaker_email_lower", "EventSpeaker_portal_token_hash_shape", "EventResource_speaker_slides_shape", "RSVP_speaker_ticket_shape", "RSVP_speaker_key"];
  const speakerPortalIndexes = ["EventSpeakerRevision_one_pending", "EventSpeaker_portalTokenHash_key", "EventSpeaker_email_idx", "EventResource_eventSessionId_speakerId_key", "RSVP_speakerId_idx", "EventSpeakerAnswer_speakerId_questionId_key"];
  const [speakerTables, speakerColumns, speakerConstraints, speakerIndexes, speakerPermission] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(${speakerPortalTables}::text[])`,
    prisma.$queryRaw`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('EventSpeaker', 'EventSessionSpeaker', 'EventResource', 'EventPage', 'RSVP')
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE (conname = ANY(${speakerPortalChecks}::text[]) OR conname IN ('RSVP_speakerId_fkey', 'EventResource_speakerId_fkey')) AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY(${speakerPortalIndexes}::text[])`,
    prisma.$queryRaw`SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'EventPermission' AND e.enumlabel = 'MANAGE_SPEAKERS'`,
  ]);
  const speakerTableNames = new Set(speakerTables.map((row) => row.table_name));
  const speakerColumnNames = new Set(speakerColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const speakerConstraintNames = new Set(speakerConstraints.map((row) => row.conname));
  const speakerIndexSet = new Set(speakerIndexes.map((row) => row.indexname));
  missing.push(
    ...speakerPortalTables.filter((table) => !speakerTableNames.has(table)),
    ...speakerPortalColumns.filter((name) => !speakerColumnNames.has(name)),
    ...speakerPortalChecks.filter((name) => !speakerConstraintNames.has(name)),
    ...["RSVP_speakerId_fkey", "EventResource_speakerId_fkey"].filter((name) => !speakerConstraints.some((row) => row.conname === name && row.confdeltype === "c")).map((name) => `${name}:ON DELETE CASCADE`),
    ...speakerPortalIndexes.filter((name) => !speakerIndexSet.has(name)),
    ...(speakerPermission.length > 0 ? [] : ["EventPermission.MANAGE_SPEAKERS"]),
  );
  // Sponsor report (20270209100000_sponsor_report).
  const [reportTables, reportColumns, reportConstraints] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'EventSponsorDailyStat'`,
    prisma.$queryRaw`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND ((table_name = 'EventSponsor' AND column_name = 'reportShared') OR (table_name = 'EventPageDailyStat' AND column_name = 'sponsorSectionViews'))
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('EventSponsorDailyStat_counts_non_negative', 'EventPageDailyStat_sponsor_section_views_non_negative', 'EventSponsorDailyStat_sponsorId_fkey') AND convalidated
    `,
  ]);
  const reportColumnNames = new Set(reportColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const reportConstraintNames = new Set(reportConstraints.map((row) => row.conname));
  missing.push(
    ...(reportTables.length > 0 ? [] : ["EventSponsorDailyStat"]),
    ...["EventSponsor.reportShared", "EventPageDailyStat.sponsorSectionViews"].filter((name) => !reportColumnNames.has(name)),
    ...["EventSponsorDailyStat_counts_non_negative", "EventPageDailyStat_sponsor_section_views_non_negative"].filter((name) => !reportConstraintNames.has(name)),
    ...(reportConstraints.some((row) => row.conname === "EventSponsorDailyStat_sponsorId_fkey" && row.confdeltype === "c") ? [] : ["EventSponsorDailyStat_sponsorId_fkey:ON DELETE CASCADE"]),
  );
  // Bulk badge print runs (20270204120100_badge_print_runs).
  const badgePrintTableNames = ["BadgePrint", "BadgePrintItem"];
  const badgePrintCheckNames = ["BadgePrint_badge_count_range", "BadgePrint_known_layout", "BadgePrint_known_sort", "BadgePrintItem_position_range"];
  const badgePrintKeys = [
    ["BadgePrint_eventId_fkey", "c"],
    ["BadgePrint_printedByUserId_fkey", "n"],
    ["BadgePrintItem_badgePrintId_fkey", "c"],
    ["BadgePrintItem_rsvpId_fkey", "c"],
  ];
  const badgePrintIndexNames = ["BadgePrint_eventId_createdAt_idx", "BadgePrintItem_rsvpId_idx", "BadgePrintItem_badgePrintId_rsvpId_key"];
  const [badgePrintTables, badgePrintConstraints, badgePrintIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('BadgePrint', 'BadgePrintItem')`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('BadgePrint_badge_count_range', 'BadgePrint_known_layout', 'BadgePrint_known_sort', 'BadgePrintItem_position_range',
        'BadgePrint_eventId_fkey', 'BadgePrint_printedByUserId_fkey', 'BadgePrintItem_badgePrintId_fkey', 'BadgePrintItem_rsvpId_fkey')
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('BadgePrint_eventId_createdAt_idx', 'BadgePrintItem_rsvpId_idx', 'BadgePrintItem_badgePrintId_rsvpId_key')`,
  ]);
  const badgePrintTableSet = new Set(badgePrintTables.map((row) => row.table_name));
  const badgePrintConstraintNames = new Set(badgePrintConstraints.map((row) => row.conname));
  const badgePrintIndexSet = new Set(badgePrintIndexes.map((row) => row.indexname));
  missing.push(
    ...badgePrintTableNames.filter((name) => !badgePrintTableSet.has(name)),
    ...badgePrintCheckNames.filter((name) => !badgePrintConstraintNames.has(name)),
    ...badgePrintKeys
      .filter(([name, action]) => !badgePrintConstraints.some((row) => row.conname === name && row.confdeltype === action))
      .map(([name, action]) => `${name}:ON DELETE ${action === "c" ? "CASCADE" : "SET NULL"}`),
    ...badgePrintIndexNames.filter((name) => !badgePrintIndexSet.has(name)),
  );
  // Personal agenda (20270207160000_personal_agenda): the starred-sessions
  // table, its session index and both cascading foreign keys.
  const [agendaTables, agendaConstraints, agendaIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'AgendaItem'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('AgendaItem_pkey', 'AgendaItem_rsvpId_fkey', 'AgendaItem_sessionId_fkey')
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'AgendaItem_sessionId_idx'`,
  ]);
  missing.push(
    ...(agendaTables.length > 0 ? [] : ["AgendaItem"]),
    ...(agendaConstraints.some((row) => row.conname === "AgendaItem_pkey") ? [] : ["AgendaItem_pkey"]),
    ...["AgendaItem_rsvpId_fkey", "AgendaItem_sessionId_fkey"].filter((name) => !agendaConstraints.some((row) => row.conname === name && row.confdeltype === "c")).map((name) => `${name}:ON DELETE CASCADE`),
    ...(agendaIndexes.length > 0 ? [] : ["AgendaItem_sessionId_idx"]),
  );
  // Push notifications (20270209080000_push_notifications): both tables,
  // their checks, the per-owner unique indexes, the cascading foreign keys
  // and the instance switch.
  const [pushTables, pushSettingColumns, pushConstraints, pushIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('PushSubscription', 'PushMessage')`,
    prisma.$queryRaw`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'InstanceSetting' AND column_name IN ('webPushEnabled', 'webPushPublicKey', 'webPushPrivateKeyEncrypted', 'webPushSubject')
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('PushSubscription_one_owner', 'PushSubscription_known_platform', 'PushSubscription_app_session', 'PushSubscription_endpoint_hash_shape', 'PushSubscription_known_categories', 'PushMessage_known_category', 'PushMessage_site_path', 'PushMessage_text_length', 'PushSubscription_userId_fkey', 'PushSubscription_rsvpId_fkey', 'PushSubscription_mobileSessionId_fkey', 'PushMessage_subscriptionId_fkey')
    `,
    prisma.$queryRaw`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname IN ('PushSubscription_endpointHash_userId_key', 'PushSubscription_endpointHash_rsvpId_key', 'PushMessage_subscriptionId_dedupeKey_key', 'PushMessage_status_availableAt_idx')
    `,
  ]);
  const pushTableNames = new Set(pushTables.map((row) => row.table_name));
  const pushSettingColumnNames = new Set(pushSettingColumns.map((row) => row.column_name));
  const pushIndexNames = new Set(pushIndexes.map((row) => row.indexname));
  missing.push(
    ...["PushSubscription", "PushMessage"].filter((name) => !pushTableNames.has(name)),
    ...["webPushEnabled", "webPushPublicKey", "webPushPrivateKeyEncrypted", "webPushSubject"].filter((column) => !pushSettingColumnNames.has(column)).map((column) => `InstanceSetting.${column}`),
    ...["PushSubscription_one_owner", "PushSubscription_known_platform", "PushSubscription_app_session", "PushSubscription_endpoint_hash_shape", "PushSubscription_known_categories", "PushMessage_known_category", "PushMessage_site_path", "PushMessage_text_length"].filter((name) => !pushConstraints.some((row) => row.conname === name)),
    ...["PushSubscription_userId_fkey", "PushSubscription_rsvpId_fkey", "PushSubscription_mobileSessionId_fkey", "PushMessage_subscriptionId_fkey"].filter((name) => !pushConstraints.some((row) => row.conname === name && row.confdeltype === "c")).map((name) => `${name}:ON DELETE CASCADE`),
    ...["PushSubscription_endpointHash_userId_key", "PushSubscription_endpointHash_rsvpId_key", "PushMessage_subscriptionId_dedupeKey_key", "PushMessage_status_availableAt_idx"].filter((name) => !pushIndexNames.has(name)),
  );
  // Push notifications, part 2 (20270210180000_push_app_channels): the FCM
  // and APNs settings on the instance row.
  const appPushColumnNames = ["fcmEnabled", "fcmProjectId", "fcmServiceAccountEncrypted", "apnsEnabled", "apnsTeamId", "apnsKeyId", "apnsBundleId", "apnsPrivateKeyEncrypted", "apnsSandbox"];
  const appPushColumns = new Set((await prisma.$queryRaw`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'InstanceSetting' AND column_name = ANY(${appPushColumnNames})
  `).map((row) => row.column_name));
  missing.push(...appPushColumnNames.filter((column) => !appPushColumns.has(column)).map((column) => `InstanceSetting.${column}`));
  // Session check-in (20270208180000_session_check_in): the two Event
  // switches, the session link and station flag on "CheckInList", the
  // cascading foreign key, the narrowed active-name index, and the
  // 'venue-station' list source.
  const [sessionColumns, sessionConstraints, sessionIndexes] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND (
        (table_name = 'Event' AND column_name IN ('sessionCheckIn', 'stationSessionCheckIn'))
        OR (table_name = 'CheckInList' AND column_name IN ('sessionId', 'stationEnabled'))
      )
    `,
    prisma.$queryRaw`
      SELECT conname, confdeltype, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname IN ('CheckInList_station_custom_only', 'CheckInList_sessionId_fkey', 'CheckInListRecord_known_source', 'CheckInListEvent_known_source')
    `,
    prisma.$queryRaw`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('CheckInList_sessionId_key', 'CheckInList_eventId_active_name_key')`,
  ]);
  const sessionColumnNames = new Set(sessionColumns.map((row) => `${row.table_name}.${row.column_name}`));
  missing.push(
    ...["Event.sessionCheckIn", "Event.stationSessionCheckIn", "CheckInList.sessionId", "CheckInList.stationEnabled"].filter((name) => !sessionColumnNames.has(name)),
    ...(sessionConstraints.some((row) => row.conname === "CheckInList_station_custom_only") ? [] : ["CheckInList_station_custom_only"]),
    ...(sessionConstraints.some((row) => row.conname === "CheckInList_sessionId_fkey" && row.confdeltype === "c") ? [] : ["CheckInList_sessionId_fkey:ON DELETE CASCADE"]),
    ...["CheckInListRecord_known_source", "CheckInListEvent_known_source"].filter((name) => !sessionConstraints.some((row) => row.conname === name && String(row.definition).includes("venue-station"))).map((name) => `${name}:venue-station`),
    ...(sessionIndexes.some((row) => row.indexname === "CheckInList_sessionId_key") ? [] : ["CheckInList_sessionId_key"]),
    ...(sessionIndexes.some((row) => row.indexname === "CheckInList_eventId_active_name_key" && String(row.indexdef).includes("sessionId")) ? [] : ["CheckInList_eventId_active_name_key:custom lists only"]),
  );
  // Calendar feeds (20270204120000_calendar_feeds): the SEQUENCE column and
  // its trigger on "Event", and the personal feed table.
  const [calendarColumns, calendarFeedTables, calendarFeedConstraints, calendarFeedIndexes, calendarTriggers] = await Promise.all([
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Event' AND column_name = 'calendarSequence'`,
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'PersonalCalendarFeed'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('PersonalCalendarFeed_token_hash_shape', 'PersonalCalendarFeed_userId_fkey')
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('PersonalCalendarFeed_userId_key', 'PersonalCalendarFeed_tokenHash_key')`,
    prisma.$queryRaw`
      SELECT t.tgname FROM pg_trigger t INNER JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND c.relname = 'Event' AND t.tgname = 'Event_calendar_sequence'
    `,
  ]);
  const calendarFeedIndexNames = new Set(calendarFeedIndexes.map((row) => row.indexname));
  missing.push(
    ...(calendarColumns.length > 0 ? [] : ["Event.calendarSequence"]),
    ...(calendarTriggers.length > 0 ? [] : ["Event.Event_calendar_sequence"]),
    ...(calendarFeedTables.length > 0 ? [] : ["PersonalCalendarFeed"]),
    ...(calendarFeedConstraints.some((row) => row.conname === "PersonalCalendarFeed_token_hash_shape") ? [] : ["PersonalCalendarFeed_token_hash_shape"]),
    ...(calendarFeedConstraints.some((row) => row.conname === "PersonalCalendarFeed_userId_fkey" && row.confdeltype === "c") ? [] : ["PersonalCalendarFeed_userId_fkey:ON DELETE CASCADE"]),
    ...["PersonalCalendarFeed_userId_key", "PersonalCalendarFeed_tokenHash_key"].filter((name) => !calendarFeedIndexNames.has(name)),
  );
  // On-the-spot registration (20270204150000_standalone_walk_ins): the door
  // registration link table and RSVP.registeredAtDoor (its CHECKs are above).
  const [doorTables, doorColumns, doorConstraints, doorIndexes] = await Promise.all([
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'EventDoorRegistration'`,
    prisma.$queryRaw`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'RSVP' AND column_name = 'registeredAtDoor'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('EventDoorRegistration_key_hash_shape', 'EventDoorRegistration_opens_range', 'EventDoorRegistration_eventId_fkey')
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'EventDoorRegistration_keyHash_key'`,
  ]);
  const doorConstraintNames = new Set(doorConstraints.map((row) => row.conname));
  missing.push(
    ...(doorTables.length > 0 ? [] : ["EventDoorRegistration"]),
    ...(doorColumns.length > 0 ? [] : ["RSVP.registeredAtDoor"]),
    ...["EventDoorRegistration_key_hash_shape", "EventDoorRegistration_opens_range"].filter((name) => !doorConstraintNames.has(name)),
    ...(doorConstraints.some((row) => row.conname === "EventDoorRegistration_eventId_fkey" && row.confdeltype === "c") ? [] : ["EventDoorRegistration_eventId_fkey:ON DELETE CASCADE"]),
    ...(doorIndexes.length > 0 ? [] : ["EventDoorRegistration_keyHash_key"]),
  );
  // Ticket check-in codes (20270212070000_ticket_scan_code): every
  // registration's QR value, its generator and the shape and unique rules.
  const [scanCodeColumns, scanCodeConstraints, scanCodeIndexes, scanCodeFunctions] = await Promise.all([
    prisma.$queryRaw`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'RSVP' AND column_name = 'scanCode'`,
    prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conname = 'RSVP_scan_code_shape' AND convalidated`,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'RSVP_scanCode_key'`,
    prisma.$queryRaw`SELECT proname FROM pg_proc WHERE proname = 'ticket_scan_code' AND pronamespace = 'public'::regnamespace`,
  ]);
  missing.push(
    ...(scanCodeColumns.length > 0 ? [] : ["RSVP.scanCode"]),
    ...(scanCodeColumns.length > 0 && scanCodeColumns[0].is_nullable !== "NO" ? ["RSVP.scanCode:NOT NULL"] : []),
    ...(scanCodeColumns.length > 0 && !String(scanCodeColumns[0].column_default ?? "").includes("ticket_scan_code()") ? ["RSVP.scanCode:DEFAULT ticket_scan_code()"] : []),
    ...(scanCodeConstraints.length > 0 ? [] : ["RSVP_scan_code_shape"]),
    ...(scanCodeIndexes.length > 0 ? [] : ["RSVP_scanCode_key"]),
    ...(scanCodeFunctions.length > 0 ? [] : ["ticket_scan_code()"]),
  );
  // Retention policies (20270204130100_retention_policies).
  const [retentionColumns, retentionTables, retentionConstraints, retentionIndexes] = await Promise.all([
    prisma.$queryRaw`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND (
        (table_name = 'Organisation' AND column_name IN ('retentionGuestMonths', 'retentionAnswerMonths', 'retentionFeedbackTextMonths'))
        OR (table_name = 'Event' AND column_name = 'retentionMonths')
        OR (table_name = 'InstanceSetting' AND column_name IN ('retentionMaxGuestMonths', 'auditLogRetentionMonths'))
        OR (table_name = 'RetentionState' AND column_name IN ('noticeAt', 'noticeBatch', 'noticeDeliveredAt'))
        OR (table_name = 'OperationalHeartbeat' AND column_name = 'resumeAfter')
      )
    `,
    prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'RetentionState'`,
    prisma.$queryRaw`
      SELECT conname, confdeltype FROM pg_constraint
      WHERE conname IN ('Organisation_retention_months_offered', 'Event_retention_months_offered', 'InstanceSetting_retention_max_offered', 'InstanceSetting_audit_retention_offered',
        'RetentionState_one_target', 'RetentionState_organisationId_fkey', 'RetentionState_eventId_fkey', 'RetentionState_eventGroupId_fkey', 'RetentionState_eventInstanceId_fkey')
        AND convalidated
    `,
    prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('RetentionState_eventId_key', 'RetentionState_eventGroupId_key', 'RetentionState_eventInstanceId_key', 'RetentionState_organisationId_idx', 'RetentionState_noticeBatch_idx')`,
  ]);
  const retentionColumnNames = new Set(retentionColumns.map((row) => `${row.table_name}.${row.column_name}`));
  const retentionConstraintNames = new Set(retentionConstraints.map((row) => row.conname));
  const retentionIndexNames = new Set(retentionIndexes.map((row) => row.indexname));
  missing.push(
    ...["Organisation.retentionGuestMonths", "Organisation.retentionAnswerMonths", "Organisation.retentionFeedbackTextMonths", "Event.retentionMonths", "InstanceSetting.retentionMaxGuestMonths", "InstanceSetting.auditLogRetentionMonths", "RetentionState.noticeAt", "RetentionState.noticeBatch", "RetentionState.noticeDeliveredAt", "OperationalHeartbeat.resumeAfter"].filter((column) => !retentionColumnNames.has(column)),
    ...(retentionTables.length > 0 ? [] : ["RetentionState"]),
    ...["Organisation_retention_months_offered", "Event_retention_months_offered", "InstanceSetting_retention_max_offered", "InstanceSetting_audit_retention_offered", "RetentionState_one_target"].filter((name) => !retentionConstraintNames.has(name)),
    ...["RetentionState_organisationId_fkey", "RetentionState_eventId_fkey", "RetentionState_eventGroupId_fkey", "RetentionState_eventInstanceId_fkey"]
      .filter((name) => !retentionConstraints.some((row) => row.conname === name && row.confdeltype === "c"))
      .map((name) => `${name}:ON DELETE CASCADE`),
    ...["RetentionState_eventId_key", "RetentionState_eventGroupId_key", "RetentionState_eventInstanceId_key", "RetentionState_organisationId_idx", "RetentionState_noticeBatch_idx"].filter((name) => !retentionIndexNames.has(name)),
  );
  if (missing.length > 0) {
    throw new Error(`Database schema contract failed; missing: ${missing.join(", ")}`);
  }
  // Invite links an old replica stored raw during a rolling deploy (docs/PRODUCTION_RELEASE.md).
  const rawInviteCount = rawInviteTokens[0]?.count ?? 0;
  if (rawInviteCount > 0) {
    console.warn(`Warning: ${rawInviteCount} organisation invite link(s) are stored unhashed; re-run the hashing UPDATE from 20270103000700_org_invite_token_hash once every replica runs the new release.`);
  }
  console.log("Database schema contract passed.");
} finally {
  await prisma.$disconnect();
}
