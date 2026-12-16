import type pg from 'pg';

/** The schemas whose functions are ours: prisma/rls.sql and prisma/migrations create functions nowhere else. */
export const GUARDED_FUNCTION_SCHEMAS = ['public', 'fabrika_private'] as const;

export interface PublicFunction {
  fn: string;
  owner: string;
  definer: boolean;
}

/**
 * NG-571: our functions that PUBLIC may EXECUTE. Expected: none.
 *
 * PostgreSQL grants EXECUTE to PUBLIC on every new function, so a migration that forgets its REVOKE
 * opens the function to every role that can log in (fabrika_jobs included); a SECURITY DEFINER one
 * then runs with its owner's rights. The older check asks only about Supabase's `anon` and
 * `authenticated`, and returns nothing on a database without those roles (live DB-2). This one reads
 * the ACL itself, so it depends on no role. Every owner is covered, not only the owner of "Tenant":
 * identity_create_user belongs to fabrika_system.
 *
 * Extension members are left out. pgvector's functions (the 118 of NG-567) are SECURITY INVOKER,
 * read no table, and fabrika_app reaches `<=>` and `::vector` through exactly that PUBLIC grant.
 *
 * A SECURITY INVOKER trigger function is left out too: it cannot be called directly and runs as the role
 * whose statement fires it, so the grant gives nothing (live tests create such triggers for a moment).
 * A SECURITY DEFINER one is reported: whoever may EXECUTE it can attach it to a table of their own.
 * prisma/rls.sql revokes PUBLIC from both.
 */
export async function publicExecutableFunctions(client: Pick<pg.Client, 'query'>): Promise<PublicFunction[]> {
  const { rows } = await client.query<PublicFunction>(
    `select p.oid::regprocedure::text as fn, pg_get_userbyid(p.proowner)::text as owner, p.prosecdef as definer
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = any($1::text[])
        and (p.prosecdef or p.prorettype <> 'trigger'::regtype)
        and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                     where a.grantee = 0 and a.privilege_type = 'EXECUTE')
        and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      order by 1`,
    [[...GUARDED_FUNCTION_SCHEMAS]]
  );
  return rows;
}
