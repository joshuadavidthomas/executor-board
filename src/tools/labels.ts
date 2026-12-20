/** Compare-and-set label changes, for `label`. Inside the write's transaction. */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { boardError, pure } from "../errors.ts";
import type { MessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { validateLabelKey, validateLabelValue } from "../validate.ts";

export type LabelChange = {
  set?: Readonly<Record<string, string>> | undefined;
  unset?: readonly string[] | undefined;
  ifEquals?: Readonly<Record<string, string>> | undefined;
  ifUnset?: readonly string[] | undefined;
};

const shown = (current: Map<string, string>, key: string) => (current.has(key) ? `"${current.get(key)}"` : "unset");

const requireExpected = (current: Map<string, string>, change: LabelChange) =>
  pure(() => {
    const wrong = Object.entries(change.ifEquals ?? {}).find(([key, value]) => current.get(key) !== value);
    if (wrong) throw boardError("label_conflict", `${wrong[0]} is ${shown(current, wrong[0])}, not "${wrong[1]}".`);
    const taken = (change.ifUnset ?? []).find((key) => current.has(key));
    if (taken) throw boardError("label_conflict", `${taken} is set to ${shown(current, taken)}.`);
  });

/** Apply `set` and `unset` when `ifEquals` and `ifUnset` hold, and log what changed. */
export const changeLabels = (db: Db, actor: Actor, row: Pick<MessageRow, "id" | "channel" | "re">, change: LabelChange, now: number) =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ key: string; value: string }>("SELECT key, value FROM labels WHERE message_id = ?", row.id);
    const current = new Map(rows.map((l) => [l.key, l.value]));
    yield* requireExpected(current, change);
    const set: Record<string, string> = {};
    for (const [key, value] of Object.entries(change.set ?? {})) {
      yield* pure(() => (validateLabelKey(key), validateLabelValue(key, value)));
      if (current.get(key) === value) continue;
      yield* db.run(
        "INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value",
        row.id,
        key,
        value,
      );
      set[key] = value;
    }
    const unset: string[] = [];
    for (const key of change.unset ?? []) {
      yield* pure(() => validateLabelKey(key));
      if (key in set) return yield* boardError("invalid_label", `${key} is both set and unset.`);
      if (!current.has(key)) continue;
      yield* db.run("DELETE FROM labels WHERE message_id = ? AND key = ?", row.id, key);
      unset.push(key);
    }
    if (!Object.keys(set).length && !unset.length) return;
    // The values these keys had before, so filters match either side of the change.
    const previous = Object.fromEntries([...Object.keys(set), ...unset].filter((k) => current.has(k)).map((k) => [k, current.get(k)!]));
    const event = { type: "labels.changed", actor, channel: row.channel, messageId: row.id, threadId: row.re ?? row.id };
    yield* appendEvent(db, { ...event, payload: { set, unset, previous } }, now);
  });
