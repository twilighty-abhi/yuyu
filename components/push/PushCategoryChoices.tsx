"use client";

import { CheckboxField } from "@/components/ui/choice";
import { PUSH_CATEGORY_TEXT, type PushCategory } from "@/lib/push/categories";

/** One checkbox per category a device can take; ticked means "send me these". */
export function PushCategoryChoices({
  categories,
  muted,
  disabled,
  idPrefix,
  onChange,
}: {
  categories: readonly PushCategory[];
  muted: readonly PushCategory[];
  disabled?: boolean;
  idPrefix: string;
  onChange: (muted: PushCategory[]) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-label text-ink">Send me</legend>
      {categories.map((category) => (
        <CheckboxField
          key={category}
          id={`${idPrefix}-${category}`}
          label={PUSH_CATEGORY_TEXT[category].label}
          description={PUSH_CATEGORY_TEXT[category].description}
          checked={!muted.includes(category)}
          disabled={disabled}
          onCheckedChange={(checked) => onChange(checked === true ? muted.filter((value) => value !== category) : [...muted, category])}
        />
      ))}
    </fieldset>
  );
}
