"use client";

import { useState } from "react";
import { Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CheckboxField, SegmentedControl } from "@/components/ui/choice";
import { Field, Input, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/feedback/ToastProvider";
import { SHARE_KIT_FORMAT_KEYS, SHARE_KIT_FORMATS, type ShareKitFormat } from "@/lib/shareKits";

/*
 * A share kit (docs/FEATURES.md, "Share kits"): a preview of the image in
 * each size with a download, the post text and the tracked link, both ready
 * to copy. Used for speakers and sponsors in the dashboard and for guests on
 * their ticket page. The image URLs only ever carry the format and, for a
 * guest who asks for it, `name=1`.
 */

export type ShareKitPanelProps = {
  /** The image route without its query, e.g. `/api/share-kit/speaker/<id>`. */
  imagePath: string;
  /** What the image shows, for screen readers. */
  imageAlt: string;
  postText: string;
  link: string;
  /** A guest may add their name to the image; speakers and sponsors always show theirs. */
  nameOption?: { name: string } | null;
};

function imageUrl(path: string, format: ShareKitFormat, options: { download?: boolean; name?: boolean }) {
  const query = new URLSearchParams({ format });
  if (options.name) query.set("name", "1");
  if (options.download) query.set("download", "1");
  return `${path}?${query.toString()}`;
}

export function ShareKitPanel({ imagePath, imageAlt, postText, link, nameOption }: ShareKitPanelProps) {
  const { showToast } = useToast();
  const [format, setFormat] = useState<ShareKitFormat>("square");
  const [withName, setWithName] = useState(false);
  const [text, setText] = useState(postText);
  const size = SHARE_KIT_FORMATS[format];
  const name = Boolean(nameOption && withName);

  const copy = async (value: string, what: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showToast(`${what} copied`, "success", null, 2500);
    } catch {
      showToast(`Could not copy the ${what.toLowerCase()}`, "error");
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <SegmentedControl
          ariaLabel="Image size"
          value={format}
          onValueChange={setFormat}
          size="sm"
          className="self-start"
          options={SHARE_KIT_FORMAT_KEYS.map((key) => ({ value: key, label: SHARE_KIT_FORMATS[key].label, ariaLabel: `${SHARE_KIT_FORMATS[key].label}, ${SHARE_KIT_FORMATS[key].detail}` }))}
        />
        <div className="flex justify-center rounded-xl border border-line bg-subtle p-3">
          {/* A plain img: the image comes from an application route that sets its own cache headers. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            key={`${format}-${name}`}
            src={imageUrl(imagePath, format, { name })}
            alt={imageAlt}
            width={size.width}
            height={size.height}
            loading="lazy"
            className="h-auto max-h-[360px] w-auto max-w-full rounded-lg shadow-raised"
            data-testid="share-kit-preview"
          />
        </div>
        {nameOption ? (
          <CheckboxField checked={withName} onCheckedChange={(checked) => setWithName(checked === true)} label={`Show my name (${nameOption.name}) on the image`} description="Off by default. Your ticket and QR code are never on it." />
        ) : null}
        <Button asChild variant="secondary" className="self-start">
          <a href={imageUrl(imagePath, format, { download: true, name })} download>
            <Download aria-hidden className="size-4" />
            Download {size.label.toLowerCase()} image
            <span className="sr-only"> ({size.detail})</span>
          </a>
        </Button>
      </div>

      <div className="flex flex-col gap-2">
        <Field label="Post text" helperText="Edit it before you post if you like.">
          <Textarea rows={4} value={text} onChange={(event) => setText(event.target.value)} />
        </Field>
        <Button variant="quiet" size="sm" startIcon={<Copy />} className="self-start" onClick={() => void copy(text, "Post text")}>
          Copy post text
        </Button>
      </div>

      <div className="flex flex-col gap-2">
        <Field label="Link" helperText="Sign-ups through this link are counted in the event's Analytics.">
          <Input readOnly value={link} onFocus={(event) => event.currentTarget.select()} className="font-mono text-[13px]" />
        </Field>
        <Button variant="quiet" size="sm" startIcon={<Copy />} className="self-start" onClick={() => void copy(link, "Link")}>
          Copy link
        </Button>
      </div>
    </div>
  );
}
