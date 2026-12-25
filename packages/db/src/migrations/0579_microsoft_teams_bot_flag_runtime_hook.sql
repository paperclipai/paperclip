-- paperclip:migration-compat online_compatible: replaces paperclip_connector_flags_runtime_changed() in place with no table lock and preserves existing enablePublicMcp and enableChatConnectors invalidation while adding enableMicrosoftTeamsBot, which older releases leave absent/false.
CREATE OR REPLACE FUNCTION paperclip_connector_flags_runtime_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE company uuid; previous jsonb := coalesce(to_jsonb(OLD)->'experimental', '{}'::jsonb);
  current jsonb := coalesce(to_jsonb(NEW)->'experimental', '{}'::jsonb);
BEGIN
  IF jsonb_build_array(
    coalesce(previous->'enablePublicMcp', 'false'::jsonb),
    coalesce(previous->'enableChatConnectors', 'false'::jsonb),
    coalesce(previous->'enableMicrosoftTeamsBot', 'false'::jsonb)
  ) IS DISTINCT FROM jsonb_build_array(
    coalesce(current->'enablePublicMcp', 'false'::jsonb),
    coalesce(current->'enableChatConnectors', 'false'::jsonb),
    coalesce(current->'enableMicrosoftTeamsBot', 'false'::jsonb)
  ) THEN
    FOR company IN SELECT DISTINCT company_id FROM agents ORDER BY company_id LOOP
      PERFORM paperclip_invalidate_connector_company(company);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;
