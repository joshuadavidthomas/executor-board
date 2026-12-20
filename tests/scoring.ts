/**
 * A board with a fake risk classifier: the scorer records what each write
 * queued, and `drain` scores it with a fake Clef, as phase 4's workflow will.
 * "IGNORE PREVIOUS" in the text asks to override instructions; an attachment
 * named like a key dump asks to exfiltrate; `failing` makes every call fail.
 * Set `scorer.linked = false` to write as if no classifier were linked.
 */
import { Effect, Layer } from "effect";
import { app } from "../index.ts";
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

export const makeScoredBoard = () =>
  Effect.gen(function* () {
    const started: Queued[] = [];
    const scorer: { -readonly [K in keyof Scorer]: Scorer[K] } = {
      linked: true,
      start: (_db, rows) => Effect.sync(() => void started.push(...rows)),
    };
    const board = yield* makeBoard(app.pipe(Layer.provide(Layer.succeed(RiskScoring)(scorer))) as never);
    const state = { failing: false };
    /** Score everything started so far, in order; returns each row's status. */
    const drain = Effect.suspend(() =>
      Effect.forEach(started.splice(0), (r) => scoreRevision(makeDb(board.sql), fakeClassify(state), r.id, r.revision)),
    );
    return { board, scorer, state, started, drain };
  });
