import Link from "next/link";
import { Trash2 } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { AccountCard } from "@/components/account/AccountCard";

/** Account → Security: the way into account deletion (/account/security/delete). */
export function DeleteAccountCard() {
  return (
    <AccountCard
      id="delete-account"
      tone="danger"
      title="Delete account"
      description="Delete your account and the personal details it holds. You have 7 days to change your mind."
      action={
        <Link href="/account/security/delete" className={buttonClasses({ variant: "danger", className: "w-full sm:w-auto" })}>
          <Trash2 aria-hidden />
          Delete account
        </Link>
      }
    />
  );
}
