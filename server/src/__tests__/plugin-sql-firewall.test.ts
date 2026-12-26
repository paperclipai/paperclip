import { describe, expect, it } from "vitest";
import {
  validatePluginMigrationStatement,
  validatePluginRuntimeExecute,
  validatePluginRuntimeQuery,
} from "../services/plugin-database.js";

describe("plugin SQL firewall hardening", () => {
  it("rejects apostrophe-in-comment quote smuggle bypasses", () => {
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT 1 -- '\n; DELETE FROM public.users -- '",
        "plugin_test",
      ),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT /* ' */ 1; CREATE EXTENSION plpythonu /* ' */",
        "plugin_test",
      ),
    ).toThrow();
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.t (id int); -- '\nGRANT ALL ON ALL TABLES IN SCHEMA public TO PUBLIC -- '",
        "plugin_test",
      ),
    ).toThrow();
  });

  it("rejects unqualified core table reads, spaced schema dots, dangerous functions, and locking/INTO clauses", () => {
    expect(() =>
      validatePluginRuntimeQuery("SELECT * FROM users", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT * FROM public . users", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT pg_read_file('/etc/passwd')", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT id INTO plugin_test.stolen FROM plugin_test.rows", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT id FROM plugin_test.rows FOR UPDATE", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeExecute("UPDATE users SET name = 'x'", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT * FROM ONLY (public.issues)", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT * FROM plugin_test.rows, public.issues", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery("SELECT * FROM plugin_test.rows, users", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT \"query_to_xml\"('SELECT * FROM public.issues', false, false, '')",
        "plugin_test",
      ),
    ).toThrow();
  });

  it("allows valid foreign-key ON UPDATE clauses and quoted column names matching keywords", () => {
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.child (parent_id uuid REFERENCES plugin_test.parent(id) ON UPDATE CASCADE ON DELETE RESTRICT)",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.child2 (parent_id uuid REFERENCES plugin_test.parent(id) ON UPDATE NO ACTION)",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT \"update\", \"copy\", \"execute\" FROM plugin_test.rows",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "WITH \"my rows\" AS (SELECT 1 AS id) SELECT id FROM \"my rows\"",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT id FROM plugin_test.rows WHERE id IS DISTINCT FROM NULL AND id IS NOT DISTINCT FROM 1",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT s.id FROM (SELECT id FROM plugin_test.rows) s JOIN (SELECT id FROM plugin_test.rows) t ON s.id = t.id",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT s.id FROM (SELECT id FROM users) s",
        "plugin_test",
      ),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT substring(lower(label) FROM start_pos) FROM plugin_test.rows",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT substring((SELECT name FROM users LIMIT 1) FROM 1) FROM plugin_test.rows",
        "plugin_test",
      ),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT r.id FROM jsonb_to_record($1::jsonb) AS r(id integer)",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT r.id FROM json_to_record($1::json) AS r(id integer)",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT r.id FROM jsonb_populate_record(null::record, $1::jsonb) AS r",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT r.id FROM json_populate_record(null::record, $1::json) AS r",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeExecute(
        "UPDATE plugin_test.members SET role = $1 WHERE id = $2",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeExecute(
        "INSERT INTO plugin_test.members (id, role) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role",
        "plugin_test",
      ),
    ).not.toThrow();
    expect(() =>
      validatePluginRuntimeExecute("SET ROLE postgres", "plugin_test"),
    ).toThrow();
    expect(() =>
      validatePluginRuntimeExecute("SET LOCAL ROLE postgres", "plugin_test"),
    ).toThrow();
  });

  it("rejects XML export function families, TABLE shorthand, inheritance, partition attach, LIKE, and cross-schema COMMENT ON", () => {
    for (const query of [
      "SELECT table_to_xml('public.issues', true, false, '')::text AS x",
      "SELECT schema_to_xml('public', true, false, '')::text AS x",
      "SELECT database_to_xml(true, false, '')::text AS x",
      "SELECT query_to_xml_and_xmlschema('SELECT * FROM public.issues', true, false, '')",
      "SELECT table_to_xmlschema('public.issues', true, false, '')",
      "SELECT table_to_xml_and_xmlschema('public.issues', true, false, '')",
      "SELECT schema_to_xmlschema('public', true, false, '')",
      "SELECT schema_to_xml_and_xmlschema('public', true, false, '')",
      "SELECT database_to_xmlschema(true, false, '')",
      "SELECT database_to_xml_and_xmlschema(true, false, '')",
      "SELECT cursor_to_xml('c'::refcursor, 10, true, false, '')",
      "SELECT cursor_to_xmlschema('c'::refcursor, true, false, '')",
      "SELECT pg_catalog.table_to_xml('public.issues', true, false, '')",
      "SELECT \"table_to_xml\"('public.issues', true, false, '')",
      "SELECT U&\"table_to_xml\"('public.issues', true, false, '')",
      "SELECT dblink_connect('conn', 'dbname=postgres')",
      "SELECT lo_open(1, 262144)",
      "WITH x AS (TABLE public.issues) SELECT * FROM x",
      "SELECT * FROM (TABLE public.issues) t",
    ]) {
      expect(() => validatePluginRuntimeQuery(query, "plugin_test"), query).toThrow();
    }

    // Normal LIKE column comparison remains allowed
    expect(() =>
      validatePluginRuntimeQuery(
        "SELECT a.id FROM plugin_test.a a JOIN plugin_test.b b ON a.name LIKE b.pattern",
        "plugin_test",
      ),
    ).not.toThrow();

    for (const migration of [
      "CREATE TABLE plugin_test.shadow () INHERITS (public.issues)",
      "ALTER TABLE plugin_test.shadow INHERIT public.issues",
      "ALTER TABLE plugin_test.shadow NO INHERIT public.issues",
      "CREATE TABLE plugin_test.part PARTITION OF public.issues DEFAULT",
      "ALTER TABLE plugin_test.parent ATTACH PARTITION public.issues DEFAULT",
      "ALTER TABLE plugin_test.parent DETACH PARTITION public.issues",
      "COMMENT ON TABLE public.issues IS 'tampered'",
      "COMMENT ON COLUMN public.issues.title IS 'tampered'",
      "COMMENT ON INDEX public.issues_pkey IS 'tampered'",
      "COMMENT ON SCHEMA public IS 'tampered'",
      "COMMENT ON DATABASE postgres IS 'tampered'",
      "COMMENT ON TABLE issues IS 'unqualified'",
      "COMMENT ON CONSTRAINT issues_pkey ON public.issues IS 'tampered'",
    ]) {
      expect(() => validatePluginMigrationStatement(migration, "plugin_test"), migration).toThrow();
    }

    // Verify LIKE guards specifically (using a non-banned destination table name)
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.cloned_issues (LIKE public.issues)",
        "plugin_test",
      ),
    ).toThrow(/public\.issues/i);
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.cloned_issues (LIKE issues)",
        "plugin_test",
      ),
    ).toThrow(/fully qualified/i);
    expect(() =>
      validatePluginMigrationStatement(
        "CREATE TABLE plugin_test.cloned_rows (LIKE plugin_test.rows)",
        "plugin_test",
      ),
    ).not.toThrow();

    // Namespace-scoped COMMENT ON (including quoted identifiers) remains allowed
    for (const validMigration of [
      "COMMENT ON TABLE plugin_test.rows IS 'plugin rows table'",
      "COMMENT ON COLUMN plugin_test.rows.id IS 'primary key'",
      "COMMENT ON COLUMN plugin_test.rows.\"display-name\" IS 'label'",
      "COMMENT ON INDEX plugin_test.rows_idx IS 'lookup index'",
      "COMMENT ON CONSTRAINT rows_pkey ON plugin_test.rows IS 'primary key constraint'",
    ]) {
      expect(() => validatePluginMigrationStatement(validMigration, "plugin_test"), validMigration).not.toThrow();
    }
  });
});
