import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { VoicePhoneConfiguration } from "@paperclipai/shared";
import { voiceCallbacksApi } from "@/api/voiceCallbacks";
import { voicePhoneApi } from "@/api/voicePhone";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

const E164_RE = /^\+[1-9]\d{6,14}$/;
function normalizePhoneInput(raw: string): string {
  const compact = raw.trim().replace(/[\s().-]+/g, "");
  return compact;
}

export interface SpekoPhoneLineFormProps {
  configuration?: VoicePhoneConfiguration;
  callbackPhoneNumber?: string | null;
  loading?: boolean;
  saving?: boolean;
  saved?: boolean;
  error?: string;
  onRefresh(): void;
  onSave(input: {
    numberId: string;
    enabled: boolean;
    guestIntake?: boolean;
    lowTrustEnvironmentId?: string | null;
    callerAllowlistEnabled?: boolean;
    allowedCallerNumbers?: string[];
  }): void;
}
export function SpekoPhoneLineForm({configuration, callbackPhoneNumber, loading, saving, saved, error, onRefresh, onSave}: SpekoPhoneLineFormProps) {
  const [numberId, setNumberId] = useState(configuration?.number?.id ?? "");
  const [enabled, setEnabled] = useState(configuration?.number?.enabled ?? false);
  const [guestIntake, setGuestIntake] = useState(configuration?.number?.guestIntake ?? false);
  const [callerAllowlistEnabled, setCallerAllowlistEnabled] = useState(configuration?.number?.callerAllowlistEnabled ?? true);
  const [allowedCallerNumbers, setAllowedCallerNumbers] = useState<string[]>(configuration?.number?.allowedCallerNumbers ?? []);
  const [draftCaller, setDraftCaller] = useState("");
  const [callerInvalid, setCallerInvalid] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [environmentId, setEnvironmentId] = useState(configuration?.number?.lowTrustEnvironmentId ?? "");
  useEffect(() => {
    setNumberId(configuration?.number?.id ?? "");
    setEnabled(configuration?.number?.enabled ?? false);
    setGuestIntake(configuration?.number?.guestIntake ?? false);
    setCallerAllowlistEnabled(configuration?.number?.callerAllowlistEnabled ?? true);
    setAllowedCallerNumbers(configuration?.number?.allowedCallerNumbers ?? []);
    setEnvironmentId(configuration?.number?.lowTrustEnvironmentId ?? "");
  }, [configuration]);
  const selected = configuration?.inventory.find(n => n.id === numberId);
  const addCallerNumber = (raw: string) => {
    const normalized = normalizePhoneInput(raw);
    if (!E164_RE.test(normalized)) { setCallerInvalid(true); return false; }
    setCallerInvalid(false);
    setAllowedCallerNumbers(prev => prev.includes(normalized) ? prev : [...prev, normalized]);
    setDraftCaller("");
    return true;
  };
  return <section className="max-w-xl space-y-3">
    <div className="flex items-center justify-between gap-3"><h2 className="text-lg font-semibold">Incoming calls</h2><Button size="sm" variant="ghost" disabled={loading || saving} onClick={onRefresh}>Refresh numbers</Button></div>
    <p className="text-sm text-muted-foreground">Let allowlisted callers connect right away, let guests start a new task, or require approval to discuss an existing task.</p>
    {loading && <p role="status" className="text-sm text-muted-foreground">Loading Speko numbers…</p>}
    {!loading && !configuration?.inventory.length && <p className="text-sm text-muted-foreground">No numbers are available. <a className="text-primary underline" href="https://platform.speko.ai" target="_blank" rel="noreferrer">Buy or import a number in Speko</a>, complete verification and add credits, then refresh.</p>}
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!numberId || !selected?.available) { setInvalid(true); return; }
      let nextAllowed = allowedCallerNumbers;
      if (callerAllowlistEnabled && draftCaller.trim()) {
        const normalized = normalizePhoneInput(draftCaller);
        if (!E164_RE.test(normalized)) { setCallerInvalid(true); return; }
        nextAllowed = allowedCallerNumbers.includes(normalized) ? allowedCallerNumbers : [...allowedCallerNumbers, normalized];
        setAllowedCallerNumbers(nextAllowed);
        setDraftCaller("");
        setCallerInvalid(false);
      }
      setInvalid(false);
      onSave({
        numberId,
        enabled,
        guestIntake,
        lowTrustEnvironmentId: environmentId || null,
        callerAllowlistEnabled,
        allowedCallerNumbers: nextAllowed,
      });
    }}>
      <label className="grid min-w-0 gap-2 text-sm font-medium">Company phone number<select aria-label="Company phone number" disabled={loading || saving} className="min-w-0 w-full rounded-md border border-input bg-background p-2 text-sm" value={numberId} onChange={event => {setNumberId(event.target.value); setInvalid(false);}}><option value="">Select a number</option>{configuration?.inventory.map(n => <option key={n.id} value={n.id} disabled={!n.available}>{n.phoneNumber}{n.label ? ` · ${n.label}` : ""}{!n.available ? " · unavailable" : ""}</option>)}</select></label>
      {selected && !selected.inboundReady && <p className="text-sm text-muted-foreground">Complete number setup in Speko before enabling incoming calls.{selected.issues.length ? ` ${selected.issues.join(". ")}` : ""}</p>}
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={enabled} disabled={loading || saving} onCheckedChange={value => setEnabled(value === true)} />Enable incoming calls on this number</label>
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={callerAllowlistEnabled} disabled={loading || saving} onCheckedChange={value => setCallerAllowlistEnabled(value === true)} />Auto-approve incoming calls from allowlisted numbers</label>
      {callerAllowlistEnabled && <div className="space-y-2 rounded-md border border-border p-3">
        <div className="text-sm font-medium">Allowed caller numbers</div>
        <p className="text-xs text-muted-foreground">Callers from these numbers skip the six-digit Paperclip approval code. Caller ID can be spoofed over the phone network, so only add numbers you trust.</p>
        {allowedCallerNumbers.length > 0 && <ul className="flex flex-wrap gap-2" aria-label="Allowed caller numbers">{allowedCallerNumbers.map(phone => <li key={phone} className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-1 text-xs font-mono"><span>{phone}</span><button type="button" aria-label={`Remove ${phone}`} disabled={loading || saving} className="text-muted-foreground hover:text-foreground" onClick={() => setAllowedCallerNumbers(prev => prev.filter(n => n !== phone))}><X className="size-3.5" aria-hidden="true" /></button></li>)}</ul>}
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Add allowed caller number" placeholder="+12015551234" value={draftCaller} disabled={loading || saving} aria-invalid={callerInvalid} className="max-w-xs font-mono text-sm" onChange={event => {setDraftCaller(event.target.value); setCallerInvalid(false);}} onKeyDown={event => {if (event.key === "Enter") {event.preventDefault(); addCallerNumber(draftCaller);}}} />
          <Button type="button" size="sm" variant="outline" disabled={loading || saving || !draftCaller.trim()} onClick={() => addCallerNumber(draftCaller)}>Add number</Button>
          {callbackPhoneNumber && !allowedCallerNumbers.includes(callbackPhoneNumber) && <Button type="button" size="sm" variant="ghost" disabled={loading || saving} onClick={() => addCallerNumber(callbackPhoneNumber)}>+ Add my callback ({callbackPhoneNumber})</Button>}
        </div>
        {callerInvalid && <p role="alert" className="text-xs text-destructive">Use an international phone number, such as +12015551234.</p>}
      </div>}
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={guestIntake} disabled={loading || saving} onCheckedChange={value => setGuestIntake(value === true)} />Let callers start new low-trust tasks without sign-in</label>
      {guestIntake && <p className="text-sm text-muted-foreground">Each call gets its own task. The assigned agent can discuss that conversation under a low-trust policy, without access to existing private tasks or private tools.</p>}
      {guestIntake && <label className="grid min-w-0 gap-2 text-sm font-medium">Execution sandbox<select aria-label="Execution sandbox" disabled={loading || saving} className="min-w-0 w-full rounded-md border border-input bg-background p-2 text-sm" value={environmentId} onChange={event => setEnvironmentId(event.target.value)}><option value="">Use this agent's sandbox</option>{configuration?.sandboxEnvironments?.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select><span className="text-sm font-normal text-muted-foreground">Only new incoming tasks use this setting. Low-trust work requires an active sandbox and isolated workspaces.</span></label>}
      {invalid && <p role="alert" className="text-sm text-destructive">Choose an available company phone number.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-3"><p role="status" className="text-sm text-muted-foreground">{saved ? "Incoming call setting saved" : ""}</p><Button type="submit" disabled={loading || saving}>{saving ? "Saving…" : "Save incoming call setting"}</Button></div>
    </form>
  </section>;
}
export function SpekoPhoneLine({companyId, endpointId}: {companyId: string; endpointId: string}) {
  const queryClient = useQueryClient(), key = ["speko-phone-line", companyId, endpointId];
  const query = useQuery({queryKey: key, queryFn: () => voicePhoneApi.configuration(companyId, endpointId)});
  const callbackQuery = useQuery({queryKey: ["speko-callback-preference", companyId, endpointId], queryFn: () => voiceCallbacksApi.get(companyId, endpointId)});
  const mutation = useMutation({mutationFn: (input: {numberId: string; enabled: boolean; guestIntake?: boolean; lowTrustEnvironmentId?: string | null; callerAllowlistEnabled?: boolean; allowedCallerNumbers?: string[]}) => voicePhoneApi.save(companyId, endpointId, input), onSuccess: data => queryClient.setQueryData(key, data)});
  return <SpekoPhoneLineForm configuration={query.data} callbackPhoneNumber={callbackQuery.data?.phoneNumber ?? null} loading={query.isLoading} saving={mutation.isPending} saved={mutation.isSuccess} error={(mutation.error ?? query.error)?.message} onRefresh={() => void query.refetch()} onSave={input => mutation.mutate(input)} />;
}
