CREATE TABLE "scoped_outage_brakes" (
	"company_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"opened" boolean DEFAULT true NOT NULL,
	"next_probe_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"probe_token" text,
	"probe_run_id" text,
	"bound_run_id" text,
	"lease_until" timestamp with time zone,
	"wake_at" timestamp with time zone,
	CONSTRAINT "scoped_outage_brakes_company_id_agent_id_pk" PRIMARY KEY("company_id","agent_id")
);

--> statement-breakpoint
CREATE FUNCTION reserve_scoped_probe(c text, a text, r text, t text, lease_ms integer, phase text DEFAULT 'creation')
RETURNS TABLE(admitted boolean, retry_at timestamptz, token text)
LANGUAGE plpgsql AS $$
DECLARE b scoped_outage_brakes%ROWTYPE; n timestamptz;
BEGIN
 IF t IS NULL OR t = '' OR r IS NULL OR r = '' OR lease_ms <= 0 OR lease_ms IS NULL THEN
  RAISE EXCEPTION 'invalid reservation';
 END IF;
 IF phase NOT IN ('creation', 'start') OR phase IS NULL THEN RAISE EXCEPTION 'invalid phase'; END IF;
 SELECT * INTO b FROM scoped_outage_brakes WHERE company_id=c AND agent_id=a FOR UPDATE;
 IF NOT FOUND THEN RETURN QUERY SELECT true, NULL::timestamptz, NULL::text; RETURN; END IF;
 n := clock_timestamp();
 IF NOT b.opened THEN RETURN QUERY SELECT true, NULL::timestamptz, NULL::text; RETURN; END IF;
 IF phase='start' AND b.bound_run_id=r AND b.lease_until>n THEN
  RETURN QUERY SELECT true,NULL::timestamptz,b.probe_token; RETURN;
 END IF;
 IF b.probe_token=t AND b.probe_run_id=r AND b.lease_until>n THEN
  RETURN QUERY SELECT true, NULL::timestamptz,t; RETURN;
 END IF;
 IF b.next_probe_at<=n AND (b.probe_token IS NULL OR b.lease_until<=n) THEN
  UPDATE scoped_outage_brakes SET probe_token=t,probe_run_id=r,bound_run_id=CASE WHEN phase='start' THEN r ELSE NULL END,
   lease_until=n+lease_ms*interval '1 millisecond' WHERE company_id=c AND agent_id=a;
  RETURN QUERY SELECT true,NULL::timestamptz,t; RETURN;
 END IF;
 RETURN QUERY SELECT false,greatest(b.next_probe_at,coalesce(b.lease_until,n)),NULL::text;
END $$;
--> statement-breakpoint
CREATE FUNCTION release_scoped_probe(c text,a text,t text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
 UPDATE scoped_outage_brakes SET probe_token=NULL,probe_run_id=NULL,bound_run_id=NULL,lease_until=NULL
 WHERE company_id=c AND agent_id=a AND probe_token=t;
 RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE FUNCTION hold_scoped_work(c text,a text,d timestamptz) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF d IS NULL OR NOT isfinite(d) THEN RAISE EXCEPTION 'invalid deadline'; END IF;
 INSERT INTO scoped_outage_brakes(company_id, agent_id, opened, wake_at)
 VALUES (c, a, false, d)
 ON CONFLICT (company_id, agent_id) DO UPDATE SET wake_at = EXCLUDED.wake_at;
END $$;
--> statement-breakpoint
CREATE FUNCTION open_scoped_outage(c text, a text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE n timestamptz := clock_timestamp();
BEGIN
 INSERT INTO scoped_outage_brakes(company_id, agent_id, opened, next_probe_at)
 VALUES (c, a, true, n)
 ON CONFLICT (company_id, agent_id) DO UPDATE SET
  opened = true,
  next_probe_at = CASE WHEN scoped_outage_brakes.opened THEN scoped_outage_brakes.next_probe_at
                       ELSE LEAST(scoped_outage_brakes.next_probe_at, n) END;
END $$;
--> statement-breakpoint
CREATE FUNCTION close_scoped_outage(c text, a text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 UPDATE scoped_outage_brakes SET
  opened = false, probe_token = NULL, probe_run_id = NULL, bound_run_id = NULL, lease_until = NULL,
  wake_at = CASE WHEN wake_at IS NOT NULL THEN clock_timestamp() ELSE NULL END
 WHERE company_id = c AND agent_id = a;
END $$;
--> statement-breakpoint
CREATE FUNCTION due_scoped_wakes(at timestamptz)
RETURNS TABLE(company_id text, agent_id text, wake_at timestamptz)
LANGUAGE sql AS $$
 SELECT b.company_id, b.agent_id, b.wake_at FROM scoped_outage_brakes b
 WHERE b.wake_at IS NOT NULL AND b.wake_at <= at
 ORDER BY b.wake_at, b.company_id, b.agent_id;
$$;

--> statement-breakpoint
CREATE FUNCTION bind_scoped_probe(c text,a text,r text,t text,created text)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
 IF created IS NULL OR created='' THEN RAISE EXCEPTION 'created run required'; END IF;
 UPDATE scoped_outage_brakes SET bound_run_id=created
 WHERE company_id=c AND agent_id=a AND opened AND probe_run_id=r AND probe_token=t
 AND lease_until>clock_timestamp() AND (bound_run_id IS NULL OR bound_run_id=created);
 RETURN FOUND;
END $$;
