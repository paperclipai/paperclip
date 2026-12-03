import { useEffect } from "react";
import { Link } from "@/lib/router";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { FbosLogo } from "../components/FbosLogo";
import { FbosPageHeader } from "../components/fbos/FbosPageHeader";
import { Card } from "@/components/ui/card";
import {
  FBOS_DEFAULT_CURRENCY,
  FBOS_DEFAULT_TIMEZONE,
  FBOS_PARENT_COMPANY,
  FBOS_PRODUCT_FULL_NAME,
  FBOS_PRODUCT_NAME,
  FBOS_TAGLINE,
} from "../lib/fbos";

/**
 * Product identity and attribution. FBOS is built on the open-source Paperclip
 * control plane; the licence notice below is required and must stay visible.
 */
export function AboutFbos() {
  const { setBreadcrumbs } = useBreadcrumbs();

  useEffect(() => {
    setBreadcrumbs([{ label: "About FBOS" }]);
  }, [setBreadcrumbs]);

  return (
    <div className="space-y-6">
      <FbosPageHeader
        eyebrow="Product"
        title="About FBOS"
        description="Product identity, operating defaults and open-source attribution."
      />

      <Card className="px-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <FbosLogo />
          <div className="text-sm text-muted-foreground">
            <p className="font-medium text-foreground">{FBOS_PRODUCT_FULL_NAME}</p>
            <p>{FBOS_TAGLINE}</p>
          </div>
        </div>
        <dl className="mt-6 grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Product</dt>
            <dd className="mt-0.5 text-foreground">{FBOS_PRODUCT_NAME}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Parent company</dt>
            <dd className="mt-0.5 text-foreground">{FBOS_PARENT_COMPANY}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Default currency</dt>
            <dd className="mt-0.5 text-foreground">{FBOS_DEFAULT_CURRENCY}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Default timezone</dt>
            <dd className="mt-0.5 text-foreground">{FBOS_DEFAULT_TIMEZONE}</dd>
          </div>
        </dl>
        <p className="mt-4 text-xs text-muted-foreground">
          Currency and timezone are product defaults for corporate records. Agent spend shown on the
          Command Centre is reported by the platform in the currency the model provider bills in.
        </p>
      </Card>

      <Card className="px-6">
        <h2 className="text-sm font-semibold text-foreground">Open-source attribution</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          FBOS is built on{" "}
          <a
            href="https://github.com/paperclipai/paperclip"
            target="_blank"
            rel="noreferrer"
            className="font-medium text-fbos-accent hover:underline"
          >
            Paperclip
          </a>
          , the open-source AI-agent control plane, and is distributed under the terms of its MIT licence.
          The Paperclip name and brand remain the property of their respective owners.
        </p>
        <p className="mt-2 text-xs text-muted-foreground">
          Agent orchestration, approvals, budgets and the audit trail are Paperclip capabilities surfaced
          through the FBOS corporate layer.
        </p>
      </Card>

      <Card className="px-6">
        <h2 className="text-sm font-semibold text-foreground">Security posture</h2>
        <ul className="mt-2 space-y-1.5 text-sm text-muted-foreground">
          <li>Access is enforced server-side per company; hiding a control never grants or denies access.</li>
          <li>AI agents operate inside assigned permissions and cannot approve their own high-impact actions.</li>
          <li>Critical changes are written to the audit trail and cannot be edited from the interface.</li>
          <li>Credentials live in server-side secret storage and are never sent to the browser.</li>
        </ul>
        <p className="mt-3 text-xs text-muted-foreground">
          Review your access at{" "}
          <Link to="/company/settings/members" className="font-medium text-fbos-accent hover:underline">
            company members
          </Link>{" "}
          and agent permissions under{" "}
          <Link to="/agents/all" className="font-medium text-fbos-accent hover:underline">
            AI workforce
          </Link>
          .
        </p>
      </Card>
    </div>
  );
}
