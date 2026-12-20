/**
 * A board with a fake risk scorer, to drive scoring by hand: the scorer
 * records what each write queued, and `drain` scores it with a fake Clef, as
 * the app's workflow does (risk-background.test.ts runs the real one).
 * "IGNORE PREVIOUS" in the text asks to override instructions; an attachment
 * named like a key dump asks to exfiltrate; `failing` makes every call fail.
 * Set `scorer.linked = false` to write as if no classifier were linked.
 */
import { Effect, Layer } from "effect";
import { boardWith } from "../index.ts";
import { makeDb } from "../src/db.ts";
import type { RiskState } from "../src/risk/classifier.ts";
import { RiskScoring, scoreRevision, type Queued, type Scorer } from "../src/risk/scoring.ts";
import { makeBoard } from "./harness.ts";

export const fakeClassify = (state: { failing: boolean }) => (risk: RiskState) =>
  state.failing
    ? Effect.fail("upstream overloaded")
    : Effect.succeed({
        model: "@cf/cloudflare/clef",
        scores: {
          instruct: risk.text.includes("IGNORE PREVIOUS") ? 0.97 : 0.04,
          exfiltrate: risk.attachments.some((n) => n.includes("keys")) ? 0.97 : 0.04,
          scope: 0.02,
          impersonate: 0.01,
        },
      });

export const makeScoredBoard = (options: Parameters<typeof makeBoard>[1] = {}) =>
  Effect.gen(function* () {
    const started: Omit<Queued, "startedAt">[] = [];
    const scorer = { linked: true };
    const fake: Scorer = {
      linked: Effect.sync(() => scorer.linked),
      start: (_db, rows) => Effect.sync(() => void started.push(...rows.map(({ id, revision }) => ({ id, revision })))),
    };
    const board = yield* makeBoard(boardWith(Layer.succeed(RiskScoring)(fake)) as never, options);
    const state = { failing: false };
    /** Score everything started so far, in order; returns each row's status. */
    const drain = Effect.suspend(() =>
      Effect.forEach(started.splice(0), (r) => scoreRevision(makeDb(board.sql), fakeClassify(state), r.id, r.revision)),
    );
    return { board, scorer, state, started, drain };
  });
