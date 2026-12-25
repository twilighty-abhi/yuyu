"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Copy, Link2 } from "lucide-react";
import { DotFace } from "@/components/brand/DotFace";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { createOrgInvite, revokeOrgInvite } from "@/app/actions/org-invites";
import { useToast } from "@/components/feedback/ToastProvider";
import { ConfirmationDialog } from "@/components/feedback/ConfirmationDialog";
import { Dropdown, Field } from "@/components/ui/field";

export type OrgInviteRow = {
  id: string;
  /** Pre-formatted on the server ("2 days ago") so it hydrates identically. */
  createdLabel: string;
};

function lowerFirst(text: string) {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * Single-use organisation invite links (`members.invite`; the actions
 * re-check it, and a custom role on the link needs `members.roles`). Only a digest of each link is stored, so a link's URL
 * is shown once, right after it is created in this browser; open links are
 * listed by creation time for revoking.
 */
export function OrgInviteLinkPanel(props: {
  organisationSlug: string;
  baseUrl: string;
  invites: OrgInviteRow[];
  /** Active custom roles the new member may join with; only passed to the owner (`members.roles`). */
  customRoles?: Array<{ id: string; name: string }>;
}) {
  const { organisationSlug, baseUrl, customRoles = [] } = props;
  const [joinRole, setJoinRole] = useState("");
  const router = useRouter();
  const [invites, setInvites] = useState<OrgInviteRow[]>(props.invites);
  const [pending, startTransition] = useTransition();
  const { showToast } = useToast();
  const [revokeTarget, setRevokeTarget] = useState<OrgInviteRow | null>(null);
  // The link just created here; it cannot be shown again after a reload.
  const [fresh, setFresh] = useState<{ id: string; url: string } | null>(null);
  const latestUrl = fresh && invites.some((invite) => invite.id === fresh.id) ? fresh.url : "";

  function createLink() {
    startTransition(async () => {
      const res = await createOrgInvite({ organisationSlug, customRoleId: joinRole || null });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      const { inviteId, token } = res.data as { inviteId: string; token: string };
      setInvites((prev) => [{ id: inviteId, createdLabel: "Just now" }, ...prev]);
      setFresh({ id: inviteId, url: `${baseUrl}/join/org/${token}` });
      showToast("Invite link created. Copy it now: it is shown only once.", "success");
      router.refresh();
    });
  }

  return (
    <section aria-labelledby="invite-title" className="flex min-w-0 flex-col gap-3.5 rounded-2xl bg-tint-peach p-5">
      <div className="flex items-center gap-3">
        <DotFace mood="cheering" size={52} className="shrink-0" />
        <div className="min-w-0">
          <h2 id="invite-title" className="text-h4 text-ink">Invite people</h2>
          <p className="text-body-ui text-ink-secondary">
            {customRoles.length > 0
              ? "Each link adds one person as a member, with the role you choose."
              : "Each link adds one person as a member. Make them an admin after they join."}
          </p>
        </div>
      </div>

      {customRoles.length > 0 ? (
        <Field label="Joins as">
          <Dropdown value={joinRole} disabled={pending} onChange={(event) => setJoinRole(event.target.value)} className="py-2 text-sm">
            <option value="">Member</option>
            {customRoles.map((role) => (
              <option key={role.id} value={role.id}>Member: {role.name}</option>
            ))}
          </Dropdown>
        </Field>
      ) : null}

      <div className="flex flex-col gap-2">
        <label htmlFor="org-invite-url" className="text-label text-ink">New link</label>
        <input
          id="org-invite-url"
          readOnly
          value={latestUrl}
          aria-describedby="org-invite-url-hint"
          placeholder={invites.length > 0 ? "Create a new link to copy one" : "No open link yet"}
          onFocus={(event) => event.currentTarget.select()}
          className="block min-h-11 w-full min-w-0 truncate rounded-md border border-line bg-canvas px-3.5 font-mono text-[13px] text-ink-secondary placeholder:font-sans placeholder:text-ink-muted"
        />
        <p id="org-invite-url-hint" className="text-caption text-ink-muted">
          A link is shown only once, when you create it. Copy it before you leave this page.
        </p>
        <div className="flex flex-wrap gap-2">
          {latestUrl ? (
            <>
              <Button
                variant="primary"
                disabled={pending}
                startIcon={<Copy />}
                onClick={() => {
                  void navigator.clipboard
                    .writeText(latestUrl)
                    .then(() => showToast("Copied link", "success"))
                    .catch(() => showToast("Could not copy link", "error"));
                }}
              >
                Copy link
              </Button>
              <Button variant="secondary" loading={pending} loadingLabel="Creating link" startIcon={<Link2 />} onClick={createLink}>
                New link
              </Button>
            </>
          ) : (
            <Button variant="primary" loading={pending} loadingLabel="Creating link" startIcon={<Link2 />} onClick={createLink}>
              Create link
            </Button>
          )}
        </div>
      </div>

      {invites.length > 0 ? (
        <div className="flex flex-col gap-1.5 border-t border-line pt-3">
          <h3 className="text-overline text-ink-muted">Open links · {invites.length}</h3>
          <ul className="flex flex-col">
            {invites.map((invite, index) => (
              <li key={invite.id} className="flex min-w-0 items-center gap-2.5">
                <span className="min-w-0 flex-1 truncate text-body-ui text-ink">Created {lowerFirst(invite.createdLabel)}</span>
                {index === 0 ? <Chip size="sm" tone="outline" className="shrink-0">Newest</Chip> : null}
                <Button size="sm" variant="dangerQuiet" disabled={pending} onClick={() => setRevokeTarget(invite)}>
                  Revoke
                  <span className="sr-only"> link created {lowerFirst(invite.createdLabel)}</span>
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ConfirmationDialog
        open={revokeTarget !== null}
        title="Revoke invite link?"
        message="Anyone who has this link will no longer be able to use it to join the organisation."
        confirmLabel="Revoke link"
        loading={pending}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => {
          const target = revokeTarget;
          if (!target) return;
          startTransition(async () => {
            const res = await revokeOrgInvite({ organisationSlug, inviteId: target.id });
            if (!res.ok) {
              showToast(res.error, "error");
              return;
            }
            setInvites((prev) => prev.filter((x) => x.id !== target.id));
            setRevokeTarget(null);
            showToast("Invite revoked", "success");
            router.refresh();
          });
        }}
      />
    </section>
  );
}
