import type { PrismaClient } from '@prisma/client';
import ts from 'typescript';

/** Thrown after a probe statement that was accepted. Its absence from a refusal message proves the statement ran. */
export const ROLLED_BACK_SENTINEL = 'ROLLED_BACK_PROBE_ACCEPTED';

/**
 * Runs one raw statement a test expects to be refused. The statement runs inside a transaction that always
 * throws, so it is rolled back even when the database accepts it. The returned promise ALWAYS rejects:
 * with the database's refusal, or with ROLLED_BACK_SENTINEL when the statement was accepted.
 *
 * The live-suite scanners exempt a filterless statement (TRUNCATE, DELETE without WHERE) only when it is
 * the `sql` argument of a `rolledBack(...)` call. The same text written anywhere else is flagged (NG-126 Ö-1).
 */
export function rolledBack(client: PrismaClient, sql: string): Promise<unknown> {
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(sql);
    throw new Error(ROLLED_BACK_SENTINEL);
  });
}

/** True when `node` (a string literal) is the `sql` argument of a `rolledBack(client, sql)` call. */
export function isRolledBackSqlArgument(node: ts.Node): boolean {
  const call = node.parent;
  if (!call || !ts.isCallExpression(call)) return false;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== 'rolledBack') return false;
  return call.arguments[1] === node;
}
