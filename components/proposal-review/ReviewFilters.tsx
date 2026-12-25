"use client";

import Form from "next/form";
import { Button } from "@/components/ui/button";
import { Dropdown, Field, Input } from "@/components/ui/field";
import { PROPOSAL_LEVEL_LABELS, PROPOSAL_LEVELS, PROPOSAL_STATUS_LABELS } from "@/lib/speakerCall";
import {
  REVIEW_SEARCH_MAX,
  REVIEW_SORT_LABELS,
  REVIEW_SORTS,
  REVIEW_STATE_FILTERS,
  REVIEW_STATE_LABELS,
  REVIEW_STATUS_FILTERS,
  type ReviewListFilters,
} from "@/lib/proposalReview";

/**
 * The review list's filters as a GET form (docs/SPEAKER_CALL.md, "Reviewing
 * proposals"): every filter lives in the URL, so a filtered list can be
 * bookmarked and the CSV link carries the same filters. The server reads
 * them with `parseReviewListFilters`; options a reviewer may not use
 * (withdrawn proposals, "no reviews yet", "fewest reviews") are offered to
 * organisers only, and ignored for anyone else.
 */
export function ReviewFilters({
  action,
  filters,
  formats,
  organiser,
}: {
  action: string;
  filters: ReviewListFilters;
  formats: Array<{ id: string; name: string }>;
  organiser: boolean;
}) {
  const statuses = organiser ? REVIEW_STATUS_FILTERS : REVIEW_STATUS_FILTERS.filter((status) => status !== "WITHDRAWN");
  const states = organiser ? REVIEW_STATE_FILTERS : REVIEW_STATE_FILTERS.filter((state) => state !== "none");
  const sorts = organiser ? REVIEW_SORTS : REVIEW_SORTS.filter((sort) => sort !== "reviews");
  return (
    <Form action={action} role="search" aria-label="Filter proposals" className="grid grid-cols-1 gap-3 rounded-2xl border border-line bg-subtle p-4 sm:grid-cols-2 lg:grid-cols-3">
      <Field label="Search">
        <Input name="q" type="search" defaultValue={filters.q} maxLength={REVIEW_SEARCH_MAX} placeholder={organiser ? "Title or speaker" : "Title"} />
      </Field>
      <Field label="Review">
        <Dropdown name="review" defaultValue={filters.review}>
          {states.map((state) => (
            <option key={state} value={state}>{REVIEW_STATE_LABELS[state]}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Status">
        <Dropdown name="status" defaultValue={filters.status ?? ""}>
          <option value="">{organiser ? "Any status but withdrawn" : "Any status"}</option>
          {statuses.map((status) => (
            <option key={status} value={status}>{PROPOSAL_STATUS_LABELS[status]}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Format">
        <Dropdown name="format" defaultValue={filters.formatId ?? ""}>
          <option value="">Any format</option>
          {formats.map((format) => (
            <option key={format.id} value={format.id}>{format.name}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Level">
        <Dropdown name="level" defaultValue={filters.level ?? ""}>
          <option value="">Any level</option>
          {PROPOSAL_LEVELS.map((level) => (
            <option key={level} value={level}>{PROPOSAL_LEVEL_LABELS[level]}</option>
          ))}
        </Dropdown>
      </Field>
      <Field label="Sort">
        <Dropdown name="sort" defaultValue={filters.sort}>
          {sorts.map((sort) => (
            <option key={sort} value={sort}>{sort === "score" && !organiser ? "Your highest score" : REVIEW_SORT_LABELS[sort]}</option>
          ))}
        </Dropdown>
      </Field>
      <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
        <Button type="submit" variant="secondary">Apply filters</Button>
        <Button asChild variant="quiet">
          <a href={action}>Clear</a>
        </Button>
      </div>
    </Form>
  );
}
