import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, Loader2, RefreshCw } from "lucide-react";
import type {
  CreditScoreEntry,
  CreditScoreSummary,
  FinanceAccount,
  FinanceConnectionStatus,
  FinanceProvider,
} from "@paperclipai/shared";
import { financeApi, type FinanceInfisicalOptions } from "../api/finance";
import { ApiError } from "../api/client";
import { useOptionalToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Input } from "./ui/input";

/**
 * Connected sources → Finance. Read-only balances and transactions from
 * SimpleFIN Bridge (personal banks) and Mercury (Veto's business account),
 * and credit scores from CreditWise, Credit Karma or Experian alert emails.
 * Nothing here can move money. After a token is saved it is never shown
 * again: only connected, last sync and errors. Balances start hidden.
 */

export const SIMPLEFIN_STEPS = [
  "Sign up at SimpleFIN Bridge (beta-bridge.simplefin.org). It's a small paid subscription.",
  "In SimpleFIN Bridge, link Merrill, Bank of America, Fidelity, Schwab and Chase.",
  "Still in SimpleFIN Bridge, open Apps → New connection and copy the Setup Token.",
  "Paste it below. It works once: Paperclip swaps it for a private read-only link and keeps that encrypted.",
] as const;

export const MERCURY_STEPS = [
  "In Mercury, open Settings → API tokens (an admin has to do this).",
  "Create a token with Read Only access. Don't pick read and write.",
  "Paste it below. Paperclip keeps it encrypted and only reads accounts and transactions.",
] as const;

export const CREDITWISE_STEPS = [
  "Sign up for any of these free services with a Gmail account that's on under Connected sources above: Capital One CreditWise (creditwise.capitalone.com, free for anyone, no Capital One account or card needed), Credit Karma (creditkarma.com) or Experian (experian.com, free account).",
  "In its settings, turn on email alerts for credit score changes.",
  "Paperclip reads new alerts about every 6 hours. An alert that only says the score changed is kept without a number.",
] as const;

const PROVIDERS: ReadonlyArray<{
  key: FinanceProvider; title: string; blurb: string; steps: readonly string[]; field: string; placeholder: string;
  /** Mercury only: the tag shown on its accounts and the Infisical picker's label. */
  tag?: string; infisicalLabel?: string;
}> = [
  {
    key: "simplefin",
    title: "Personal (SimpleFIN)",
    blurb: "Merrill, Bank of America, Fidelity, Schwab and Chase, through SimpleFIN Bridge.",
    steps: SIMPLEFIN_STEPS,
    field: "SimpleFIN Setup Token",
    placeholder: "aHR0cHM6Ly9iZXRhLWJyaWRnZS5zaW1wbGVmaW4ub3Jn…",
  },
  {
    key: "mercury",
    title: "Mercury · Work",
    blurb: "Veto's Mercury accounts, with a read-only API token.",
    steps: MERCURY_STEPS,
    field: "Mercury read-only API token",
    placeholder: "secret-token:mercury_production_…",
    tag: "Work",
    infisicalLabel: "Mercury token in Infisical",
  },
  {
    key: "mercury_personal",
    title: "Mercury · Personal",
    blurb: "Your personal Mercury accounts, with their own read-only API token.",
    steps: MERCURY_STEPS,
    field: "Mercury Personal read-only API token",
    placeholder: "secret-token:mercury_production_…",
    tag: "Personal",
    infisicalLabel: "Mercury Personal token in Infisical",
  },
];

export function financeStatusLine(row: FinanceConnectionStatus | undefined): string {
  if (!row?.connected) return "Not connected";
  if (row.lastError) return `Last sync failed${row.lastAttemptAt ? ` ${timeAgo(row.lastAttemptAt)}` : ""}`;
  const accounts = `${row.accountCount} account${row.accountCount === 1 ? "" : "s"}`;
  return row.lastSyncedAt ? `Connected · synced ${timeAgo(row.lastSyncedAt)} · ${accounts}` : "Connected · not synced yet";
}

/** "1234.50" in USD → "$1,234.50". Amounts stay strings until shown. */
export function formatMoney(amount: string | null, currency: string): string {
  if (amount === null) return "—";
  const n = Number(amount);
  if (!Number.isFinite(n)) return amount;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

function Steps({ steps }: { steps: readonly string[] }) {
  return (
    <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
      {steps.map(step => <li key={step}>{step}</li>)}
    </ol>
  );
}

function PasteForm({ label, placeholder, disabled, pending, submitLabel, onSubmit }: {
  label: string; placeholder: string; disabled?: boolean; pending?: boolean; submitLabel: string; onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState("");
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={event => {
        event.preventDefault();
        const trimmed = value.trim();
        if (!trimmed) return;
        onSubmit(trimmed);
        setValue("");
      }}
    >
      <Input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        disabled={disabled || pending}
        onChange={event => setValue(event.target.value)}
        className="h-8 flex-1 font-mono text-xs"
      />
      <Button type="submit" size="sm" disabled={!value.trim() || disabled || pending}>
        {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
        {submitLabel}
      </Button>
    </form>
  );
}

/**
 * Mercury only: link to a token already kept in Infisical. Shows secret names
 * and paths, never values. When Infisical isn't set up, the button is off and
 * the setup steps show.
 */
/** The secret to preselect: one named for Personal on the Personal card, and a Mercury one that isn't Personal on the Work card. */
export function preselectMercurySecret(options: FinanceInfisicalOptions, personal: boolean): string {
  const match = options.secrets.find(s => /mercury/i.test(s.name) && /personal/i.test(s.name) === personal);
  return match?.externalRef ?? "";
}

export function InfisicalLink({ options, disabled, pending, onLink, label = "Mercury token in Infisical", personal = false }: {
  options: FinanceInfisicalOptions | undefined; disabled?: boolean; pending?: boolean; onLink: (externalRef: string) => void;
  label?: string; personal?: boolean;
}) {
  const [selected, setSelected] = useState("");
  if (!options) return null;
  if (!options.configured) {
    return (
      <div className="space-y-2 border-t border-border pt-3" data-finance-infisical="not-configured">
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled>Link from Infisical</Button>
          <p className="text-xs text-muted-foreground">Infisical isn't set up on this Paperclip yet.</p>
        </div>
        <Steps steps={options.setupSteps} />
      </div>
    );
  }
  const choice = selected || preselectMercurySecret(options, personal);
  return (
    <form
      className="space-y-2 border-t border-border pt-3"
      data-finance-infisical="configured"
      onSubmit={event => {
        event.preventDefault();
        if (choice) onLink(choice);
      }}
    >
      <p className="text-xs text-muted-foreground">Or link a token you keep in Infisical. Paperclip stores only where it is and reads it at each sync.</p>
      {options.secrets.length === 0 ? (
        <p className="text-xs text-muted-foreground">No secrets found in the Infisical project.</p>
      ) : (
        <div className="flex items-center gap-2">
          <select
            aria-label={label}
            className="h-8 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs"
            value={choice}
            disabled={disabled || pending}
            onChange={event => setSelected(event.target.value)}
          >
            <option value="" disabled>Pick a secret…</option>
            {options.secrets.map(secret => <option key={secret.externalRef} value={secret.externalRef}>{secret.path}</option>)}
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={!choice || disabled || pending}>
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Link from Infisical
          </Button>
        </div>
      )}
    </form>
  );
}

/** Stands in for an amount while balances are hidden. */
export const HIDDEN_AMOUNT = "••••••";

/**
 * Balances start hidden every time the page opens, so they don't show to
 * anyone looking at the screen. Show balances (or clicking a hidden amount)
 * reveals them for this list until the page is left; nothing is remembered.
 */
export function AccountsList({ accounts, tag }: { accounts: FinanceAccount[]; tag?: string }) {
  const [shown, setShown] = useState(false);
  if (accounts.length === 0) return <p className="text-xs text-muted-foreground">No accounts yet.</p>;
  const amount = (value: string | null, currency: string) => (shown ? formatMoney(value, currency) : HIDDEN_AMOUNT);
  return (
    <div className="space-y-1.5">
      <div className="flex justify-end">
        <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" aria-pressed={shown}
          onClick={() => setShown(value => !value)}>
          {shown ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          {shown ? "Hide balances" : "Show balances"}
        </Button>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {accounts.map(account => (
          <li key={account.id} className="flex items-center gap-3 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-foreground">
                {tag ? <span className="mr-1.5 rounded border border-border px-1 py-px text-[10px] uppercase tracking-wide text-muted-foreground" data-finance-account-tag={tag}>{tag}</span> : null}
                {account.name}
                {account.mask && !account.name.includes(account.mask) ? <span className="text-muted-foreground"> ···{account.mask}</span> : null}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {[account.institution, account.type].filter(Boolean).join(" · ") || "—"}
              </p>
            </div>
            <div className="text-right">
              {shown ? (
                <p className="text-sm tabular-nums text-foreground">{amount(account.balance, account.currency)}</p>
              ) : (
                <button type="button" className="text-sm tabular-nums text-muted-foreground hover:text-foreground"
                  aria-label={`Show balances (${account.name})`} title="Show balances" onClick={() => setShown(true)}>
                  {HIDDEN_AMOUNT}
                </button>
              )}
              {shown && account.availableBalance !== null && account.availableBalance !== account.balance ? (
                <p className="text-xs tabular-nums text-muted-foreground">{amount(account.availableBalance, account.currency)} available</p>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProviderCard({ def, row, accounts, disabled, pending, syncing, infisical, onConnect, onLinkInfisical, onSync, onDisconnect }: {
  def: (typeof PROVIDERS)[number];
  row: FinanceConnectionStatus | undefined;
  accounts: FinanceAccount[];
  disabled?: boolean;
  pending?: boolean;
  syncing?: boolean;
  /** Mercury only: the Infisical picker's options. */
  infisical?: FinanceInfisicalOptions;
  onConnect: (secret: string) => void;
  onLinkInfisical?: (externalRef: string) => void;
  onSync: () => void;
  onDisconnect: () => void;
}) {
  const connected = Boolean(row?.connected);
  const failed = connected && Boolean(row?.lastError);
  const infisicalLink = def.infisicalLabel && onLinkInfisical
    ? <InfisicalLink options={infisical} disabled={disabled} pending={pending} onLink={onLinkInfisical}
        label={def.infisicalLabel} personal={def.key === "mercury_personal"} />
    : null;
  return (
    <Card className="block space-y-3 rounded-xl border-border/70 px-5 py-4" data-finance-provider={def.key}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground">{def.title}</p>
          <p className="text-xs text-muted-foreground">{def.blurb}</p>
          <p className={failed ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{financeStatusLine(row)}</p>
        </div>
        {connected ? (
          <Button variant="outline" size="sm" disabled={disabled || syncing} onClick={onSync}>
            {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Sync now
          </Button>
        ) : null}
      </div>

      {failed ? (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">{row!.lastError}</p>
      ) : null}
      {connected && row!.institutionErrors.length > 0 ? (
        <ul className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
          {row!.institutionErrors.map(error => (
            <li key={`${error.institution ?? ""}|${error.message}`}>
              {error.institution ? <span className="font-medium">{error.institution} needs attention at SimpleFIN: </span> : null}
              {error.message}
            </li>
          ))}
        </ul>
      ) : null}

      {connected ? (
        <>
          <AccountsList accounts={accounts} tag={def.tag} />
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">Replace the token or disconnect</summary>
            <div className="mt-2 space-y-2">
              <PasteForm label={`New ${def.field}`} placeholder={def.placeholder} disabled={disabled} pending={pending}
                submitLabel="Replace" onSubmit={onConnect} />
              {infisicalLink}
              <Button type="button" variant="ghost" size="sm" disabled={disabled || pending} onClick={onDisconnect}>
                Disconnect (forgets it in Paperclip only)
              </Button>
            </div>
          </details>
        </>
      ) : (
        <div className="space-y-2">
          <Steps steps={def.steps} />
          <PasteForm label={def.field} placeholder={def.placeholder} disabled={disabled} pending={pending}
            submitLabel="Connect" onSubmit={onConnect} />
          {infisicalLink}
        </div>
      )}
    </Card>
  );
}

function scoreChange(entry: CreditScoreEntry) {
  if (entry.change === null || entry.change === 0) return null;
  return entry.change > 0 ? `+${entry.change}` : `${entry.change}`;
}

export function CreditScoreCard({ summary }: { summary: CreditScoreSummary | undefined }) {
  const latest = summary?.latest ?? [];
  const recent = (summary?.entries ?? []).slice(0, 5);
  return (
    <Card className="block space-y-3 rounded-xl border-border/70 px-5 py-4" data-finance-card="credit-score">
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-foreground">Credit score</p>
        <p className="text-xs text-muted-foreground">
          From score alert emails in your Gmail: CreditWise, Credit Karma or Experian. All three are free, and CreditWise doesn't need a Capital One account. No bureau offers a personal API, so this is only as fresh as the last alert.
        </p>
        {summary?.lastError ? <p className="text-xs text-destructive">Last read failed: {summary.lastError}</p> : null}
      </div>

      {latest.length > 0 ? (
        <div className="flex flex-wrap gap-3">
          {latest.map(entry => (
            <div key={entry.id} className="min-w-32 rounded-lg border border-border px-3 py-2">
              <p className="text-xs text-muted-foreground">{entry.bureau ?? "Bureau not named"}</p>
              <p className="text-2xl font-semibold tabular-nums text-foreground">
                {entry.score}
                {scoreChange(entry) ? (
                  <span className={entry.change! > 0 ? "ml-1.5 text-xs font-normal text-emerald-600" : "ml-1.5 text-xs font-normal text-destructive"}>
                    {scoreChange(entry)}
                  </span>
                ) : null}
              </p>
              <p className="text-xs text-muted-foreground">{timeAgo(entry.reportedAt)}</p>
            </div>
          ))}
        </div>
      ) : null}

      {recent.some(entry => entry.score === null) ? (
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {recent.filter(entry => entry.score === null).map(entry => (
            <li key={entry.id}>{entry.bureau ?? "A bureau"} score changed {timeAgo(entry.reportedAt)}; the email didn't say the number.</li>
          ))}
        </ul>
      ) : null}

      {latest.length === 0 && recent.length === 0 ? (
        <div className="space-y-2">
          <p className="text-xs text-foreground">
            {summary && summary.gmailAccounts === 0 ? "Turn on a Gmail account under Connected sources first. Then:" : "No score alerts yet. To get them:"}
          </p>
          <Steps steps={CREDITWISE_STEPS} />
        </div>
      ) : null}
    </Card>
  );
}

export interface FinancePanelProps {
  connections: FinanceConnectionStatus[];
  accounts: FinanceAccount[];
  credit?: CreditScoreSummary;
  /** Shown above the cards, e.g. when only the machine's owner may connect. */
  notice?: string | null;
  /** The provider whose token is being saved. */
  pendingProvider?: FinanceProvider | null;
  syncingProvider?: FinanceProvider | null;
  /** Options for Mercury's "Link from Infisical"; leave out to hide it. */
  infisical?: FinanceInfisicalOptions;
  onConnect: (provider: FinanceProvider, secret: string) => void;
  /** Called with just the reference for Work, and with "mercury_personal" too for Personal. */
  onLinkInfisical?: (externalRef: string, provider?: FinanceProvider) => void;
  onSync: (provider: FinanceProvider) => void;
  onDisconnect: (provider: FinanceProvider) => void;
}

export function FinancePanel({
  connections, accounts, credit, notice, pendingProvider, syncingProvider, infisical, onConnect, onLinkInfisical, onSync, onDisconnect,
}: FinancePanelProps) {
  return (
    <section className="space-y-2" aria-labelledby="finance-sources-heading">
      <div className="space-y-0.5 px-1">
        <h2 id="finance-sources-heading" className="text-sm font-medium text-foreground">Finance</h2>
        <p className="text-xs text-muted-foreground">
          Read-only balances, transactions and credit scores. Nothing in Paperclip can pay, transfer or change anything at a bank.
          Agents see this only when you switch Finance on in their Permissions.
        </p>
      </div>
      {notice ? <p className="px-1 text-xs text-muted-foreground">{notice}</p> : null}
      {PROVIDERS.map(def => (
        <ProviderCard
          key={def.key}
          def={def}
          row={connections.find(row => row.provider === def.key)}
          accounts={accounts.filter(account => account.provider === def.key)}
          disabled={Boolean(notice)}
          pending={pendingProvider === def.key}
          syncing={syncingProvider === def.key}
          infisical={infisical}
          onConnect={secret => onConnect(def.key, secret)}
          onLinkInfisical={onLinkInfisical && (def.key === "mercury_personal"
            ? (externalRef: string) => onLinkInfisical(externalRef, def.key)
            : (externalRef: string) => onLinkInfisical(externalRef))}
          onSync={() => onSync(def.key)}
          onDisconnect={() => onDisconnect(def.key)}
        />
      ))}
      <CreditScoreCard summary={credit} />
    </section>
  );
}

/** Live wiring for the Finance section. */
export function ConnectedFinanceSources({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const connectionsKey = queryKeys.financeConnections(companyId);
  const accountsKey = queryKeys.financeAccounts(companyId);
  const creditKey = queryKeys.financeCreditScores(companyId);
  const connections = useQuery({ queryKey: connectionsKey, queryFn: () => financeApi.connections(companyId) });
  const accounts = useQuery({ queryKey: accountsKey, queryFn: () => financeApi.accounts(companyId) });
  const credit = useQuery({ queryKey: creditKey, queryFn: () => financeApi.creditScores(companyId) });
  const [forbidden, setForbidden] = useState(false);
  const infisical = useQuery({
    queryKey: [...connectionsKey, "mercury-infisical"],
    queryFn: () => financeApi.mercuryInfisicalOptions(companyId),
    enabled: !forbidden,
    retry: false,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: connectionsKey });
    void queryClient.invalidateQueries({ queryKey: accountsKey });
    void queryClient.invalidateQueries({ queryKey: creditKey });
  };
  const fail = (title: string) => (error: unknown) => {
    if (error instanceof ApiError && error.status === 403) setForbidden(true);
    toasts?.pushToast({ title, body: error instanceof Error ? error.message : undefined, tone: "error" });
  };

  const connect = useMutation({
    mutationFn: ({ provider, secret }: { provider: FinanceProvider; secret: string }) =>
      provider === "simplefin" ? financeApi.connectSimplefin(companyId, secret)
        : financeApi.connectMercury(companyId, secret, provider === "mercury_personal" ? "personal" : "work"),
    onSuccess: result => {
      toasts?.pushToast(result.connection.lastError
        ? { title: "Saved, but the first sync failed", body: result.connection.lastError, tone: "error" }
        : { title: "Connected", tone: "success" });
      refresh();
    },
    onError: fail("Couldn't connect"),
  });
  const linkInfisical = useMutation({
    mutationFn: ({ externalRef, provider }: { externalRef: string; provider: FinanceProvider }) =>
      financeApi.linkMercuryFromInfisical(companyId, externalRef, provider === "mercury_personal" ? "personal" : "work"),
    onSuccess: result => {
      toasts?.pushToast(result.connection.lastError
        ? { title: "Linked, but the first sync failed", body: result.connection.lastError, tone: "error" }
        : { title: "Mercury linked from Infisical", tone: "success" });
      refresh();
    },
    onError: fail("Couldn't link from Infisical"),
  });
  const sync = useMutation({
    mutationFn: (provider: FinanceProvider) => financeApi.sync(companyId, provider),
    onSuccess: (result, provider) => {
      const row = result.connections.find(c => c.provider === provider);
      toasts?.pushToast(row?.lastError ? { title: "Sync failed", body: row.lastError, tone: "error" } : { title: "Synced", tone: "success" });
      refresh();
    },
    onError: fail("Sync failed"),
  });
  const disconnect = useMutation({
    mutationFn: (provider: FinanceProvider) => financeApi.disconnect(companyId, provider),
    onSuccess: () => {
      toasts?.pushToast({ title: "Disconnected", tone: "success" });
      refresh();
    },
    onError: fail("Couldn't disconnect"),
  });

  return (
    <FinancePanel
      connections={connections.data?.connections ?? []}
      accounts={accounts.data?.accounts ?? []}
      credit={credit.data}
      notice={forbidden ? "Only this computer's owner can connect or disconnect Finance." : null}
      pendingProvider={
        connect.isPending ? connect.variables?.provider ?? null
          : linkInfisical.isPending ? linkInfisical.variables?.provider ?? null
          : disconnect.isPending ? disconnect.variables ?? null : null
      }
      syncingProvider={sync.isPending ? sync.variables ?? null : null}
      infisical={infisical.data}
      onConnect={(provider, secret) => connect.mutate({ provider, secret })}
      onLinkInfisical={(externalRef, provider = "mercury") => linkInfisical.mutate({ externalRef, provider })}
      onSync={provider => sync.mutate(provider)}
      onDisconnect={provider => {
        const what = provider === "simplefin" ? "SimpleFIN (you'll need a new Setup Token to reconnect)"
          : provider === "mercury_personal" ? "Mercury Personal" : "Mercury Work";
        if (window.confirm(`Disconnect ${what}? This forgets its token and synced data in Paperclip. Nothing changes at the bank.`)) {
          disconnect.mutate(provider);
        }
      }}
    />
  );
}
