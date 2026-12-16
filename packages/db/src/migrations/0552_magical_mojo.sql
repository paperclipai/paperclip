-- paperclip:migration-compat online_compatible: nullable fields have no backfill; the insert trigger is a no-op for old writers without registration_invite_id and takes no table scan.
ALTER TABLE "user" ADD COLUMN "registration_invite_id" uuid;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "registered_user_id" text;--> statement-breakpoint
CREATE FUNCTION claim_registration_invite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.registration_invite_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Take the row lock before checking wall-clock expiry, including lock waits.
  PERFORM id FROM invites WHERE id = NEW.registration_invite_id FOR UPDATE;
  UPDATE invites SET registered_user_id = NEW.id, updated_at = clock_timestamp()
    WHERE id = NEW.registration_invite_id
      AND registered_user_id IS NULL AND accepted_at IS NULL AND revoked_at IS NULL
      AND expires_at > clock_timestamp() AND allowed_join_types IN ('human', 'both');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Registration invitation is no longer available' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER claim_registration_invite_before_user
  BEFORE INSERT ON "user" FOR EACH ROW EXECUTE FUNCTION claim_registration_invite();
