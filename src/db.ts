/**
 * The SQL the board's domain code uses: the same statements it ran on
 * today's format (`?` placeholders, bindings after the text), as Effects over
 * apps 2's `SqlClient`.
 *
 *   sql.exec<R>(q, ...b).toArray()      →  yield* db.all<R>(q, ...b)
 *   sql.exec<R>(q, ...b).toArray()[0]   →  yield* db.first<R>(q, ...b)
 *   sql.exec<R>(q, ...b).one()          →  yield* db.one<R>(q, ...b)
 *   sql.exec(q, ...b)                   →  yield* db.run(q, ...b)
 *   sql.exec(q, ...b).rowsWritten       →  yield* db.changed(q, ...b)
 *   ctx.sql.transaction(work)           →  db.transaction(effect)
 *
 * A statement that fails is a defect: it ends the transaction it is in, which
 * rolls back, and reaches the caller as an internal error. The board's own
 * refusals are BoardErrors (errors.ts), never SQL errors.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { SqlError } from "effect/sql/SqlError";

export type Param = string | number | null;
export type Row = Record<string, unknown>;

export interface Db {
  /** The client itself, for what reads it from the context, such as an event's `emit`. */
  readonly sql: SqlClient.SqlClient;
  readonly all: <R extends object = Row>(query: string, ...params: ReadonlyArray<Param>) => Effect.Effect<Array<R>>;
  readonly first: <R extends object = Row>(query: string, ...params: ReadonlyArray<Param>) => Effect.Effect<R | undefined>;
  /** Exactly one row, or a defect: for aggregates such as COUNT. */
  readonly one: <R extends object = Row>(query: string, ...params: ReadonlyArray<Param>) => Effect.Effect<R>;
  readonly run: (query: string, ...params: ReadonlyArray<Param>) => Effect.Effect<void>;
  /** Run a write and count the rows it changed. Inside a transaction, where nothing runs in between. */
  readonly changed: (query: string, ...params: ReadonlyArray<Param>) => Effect.Effect<number>;
  /** Run `effect` in one transaction: it commits when `effect` succeeds and rolls back when it fails or dies. */
  readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const makeDb = (sql: SqlClient.SqlClient): Db => {
  const all = <R extends object>(query: string, ...params: ReadonlyArray<Param>) =>
    Effect.map(Effect.orDie(sql.unsafe<R>(query, params)), (rows) => rows as Array<R>);
  return {
    sql,
    all,
    first: <R extends object>(query: string, ...params: ReadonlyArray<Param>) =>
      Effect.map(all<R>(query, ...params), (rows) => rows[0]),
    one: <R extends object>(query: string, ...params: ReadonlyArray<Param>) =>
      Effect.flatMap(all<R>(query, ...params), (rows) =>
        rows.length === 1 ? Effect.succeed(rows[0]!) : Effect.die(new Error(`Expected one row, got ${rows.length}: ${query}`)),
      ),
    run: (query, ...params) => Effect.asVoid(all(query, ...params)),
    changed: (query, ...params) =>
      Effect.andThen(all(query, ...params), Effect.map(all<{ n: number }>("SELECT changes() AS n"), (rows) => rows[0]!.n)),
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql.withTransaction(effect).pipe(
        Effect.catch((error) => (error instanceof SqlError ? Effect.die(error) : Effect.fail(error as E))),
      ),
  };
};

/** The database, from the app's `SqlClient`. */
export const Db = Effect.map(SqlClient.SqlClient, makeDb);
