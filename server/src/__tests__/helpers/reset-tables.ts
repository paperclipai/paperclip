import { sql } from "drizzle-orm";
import type { createDb } from "@paperclipai/db";

type Db = ReturnType<typeof createDb>;

export async function resetTables(db: Db, ...tables: [string, ...string[]]): Promise<void> {
  const roots = tables.map((table) => `'${table.replaceAll("'", "''")}'::regclass`).join(", ");
  await db.execute(sql.raw(`do $reset$
declare
  root regclass;
  target regclass;
  sequence record;
  filled boolean;
  previous_role text := current_setting('session_replication_role');
  reached oid[];
begin
  foreach root in array array[${roots}] loop
    execute format('lock table %s in access exclusive mode', root);
  end loop;
  with recursive reach(id) as (
    select unnest(array[${roots}])::oid
    union
    select c.conrelid from pg_constraint c join reach on c.confrelid = reach.id where c.contype = 'f'
  ) select array_agg(id) into reached from reach;
  perform set_config('session_replication_role', 'replica', true);
  foreach target in array reached::regclass[] loop
    execute format('select exists(select 1 from %s)', target) into filled;
    if filled then execute format('delete from %s', target); end if;
  end loop;
  perform set_config('session_replication_role', previous_role, true);
  for sequence in
    select s.seqrelid::regclass as name, s.seqstart as start
    from pg_sequence s
    join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = s.seqrelid
      and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
    where d.refobjid = any(reached) and pg_sequence_last_value(s.seqrelid) is not null
  loop
    perform setval(sequence.name, sequence.start, false);
  end loop;
end $reset$`));
}
