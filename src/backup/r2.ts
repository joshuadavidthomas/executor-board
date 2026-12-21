/**
 * The nightly copy: the board's archive (archive.ts), put in an R2 bucket
 * every night, and on demand from the page. The bucket is an `app` account,
 * linked once by an admin in Executor with an R2 key scoped to that one
 * bucket (Object Read & Write), which works through R2's S3-compatible API,
 * so the board signs its requests itself (sigv4.ts).
 *
 * Each copy is a new object, `board/<time>.json.gz`; the bucket keeps them
 * as long as its lifecycle rule says (30 days, set on the bucket, so old
 * copies go even if the app doesn't run). Every run is recorded in
 * `backup_runs`, so the page can say when the last copy landed and why one
 * failed. Linking checks the key by writing `board/.linked`.
 */
import { Accounts, Provider } from "apps";
import { Clock, Effect, FileSystem, Redacted } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { Db } from "../db.ts";
import { exportArchive, packArchive } from "./archive.ts";
import { amzDateOf, authorization, sha256Hex, uriEncode } from "./sigv4.ts";

export const R2 = Provider.apiKey({
  name: "Cloudflare R2",
  label: "R2 API token",
  guide: `Every night the board puts a copy of itself (every channel, thread, task and attachment, as gzipped JSON) in this R2 bucket, as a new object under \`board/\`. Anyone who can read the bucket can read every private channel, so keep it private. Give the bucket a lifecycle rule that deletes objects under \`board/\` after 30 days.`,
  fields: {
    accountId: {
      label: "Account ID",
      plain: true,
      description:
        "Your Cloudflare account ID: open the [Cloudflare dashboard](https://dash.cloudflare.com/), choose the account, and copy **Account ID** from the account home page (32 hexadecimal characters).",
    },
    bucket: { label: "Bucket", plain: true, description: "The R2 bucket's name, such as `board-backups`." },
    accessKeyId: {
      label: "Access Key ID",
      plain: true,
      description:
        "Under **R2 object storage**, **Manage API tokens**, create an Account API token with **Object Read & Write**, applied to this bucket only, and copy its **Access Key ID**.",
    },
    secretAccessKey: { label: "Secret Access Key", description: "The same token's **Secret Access Key**, shown once when you create it." },
  },
  check: (account) =>
    Effect.gen(function* () {
      const target = yield* Effect.catch(targetOf(account), (error: { message: string }) => Provider.fail("unauthorized", error.message));
      yield* Effect.flatMap(putObject(target, ".linked", new TextEncoder().encode("The board's nightly copies go here.\n"), "text/plain"), Provider.checkStatus);
      return { displayName: target.bucket };
    }),
});

export const accounts = Accounts.declare({ app: { backups: Provider.many(R2) } });

/** Where copies go, from the linked account's fields. */
interface Target {
  readonly accountId: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: Redacted.Redacted<string>;
}

const targetOf = (account: Accounts.Account) =>
  Effect.flatMap(account.credential, ({ fields }) => {
    const plain = (name: string) => (fields[name] ? Redacted.value(fields[name]).trim() : "");
    const target = { accountId: plain("accountId"), bucket: plain("bucket"), accessKeyId: plain("accessKeyId") };
    const secret = fields["secretAccessKey"];
    const missing = Object.entries(target).find(([, v]) => !v)?.[0] ?? (secret ? undefined : "secretAccessKey");
    return missing
      ? Effect.fail({ message: `The linked R2 account has no ${missing}; link it again with one.` })
      : Effect.succeed<Target>({ ...target, secretAccessKey: secret! });
  });

/** PUT an object under `board/` in the bucket; the response, whatever its status. */
const putObject = (target: Target, name: string, body: Uint8Array, contentType: string) =>
  Effect.gen(function* () {
    const host = `${target.accountId}.r2.cloudflarestorage.com`;
    const path = `/${uriEncode(target.bucket)}/board/${uriEncode(name)}`;
    const payloadHash = yield* Effect.promise(() => sha256Hex(body));
    const amzDate = amzDateOf(yield* Clock.currentTimeMillis);
    const signed = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    const auth = yield* Effect.promise(() =>
      authorization({
        method: "PUT",
        path,
        headers: signed,
        payloadHash,
        accessKeyId: target.accessKeyId,
        secretAccessKey: Redacted.value(target.secretAccessKey),
        region: "auto",
        service: "s3",
        amzDate,
      }),
    );
    const request = HttpClientRequest.put(`https://${host}${path}`).pipe(
      HttpClientRequest.setHeaders({ "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, authorization: auth }),
      HttpClientRequest.bodyUint8Array(body, contentType),
    );
    return yield* Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(request));
  });

/** The linked bucket's account, or undefined when none is. Fails when Executor can't say. */
export const backupAccount = Effect.map(accounts.app.backups, (linked) => linked[0]);

/** A run as the page shows it. */
export interface Run {
  readonly trigger: "nightly" | "manual";
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly key: string | null;
  readonly bytes: number | null;
  readonly error: string | null;
}

type RunRow = { trigger: Run["trigger"]; started_at: number; finished_at: number | null; object_key: string | null; bytes: number | null; error: string | null };

const toRun = (r: RunRow): Run => ({ trigger: r.trigger, startedAt: r.started_at, finishedAt: r.finished_at, key: r.object_key, bytes: r.bytes, error: r.error });

/** How long runs stay recorded. */
const KEEP_RUNS_MS = 90 * 24 * 60 * 60 * 1000;

/** The object a copy made at `now` goes to, under `board/`. */
export const copyName = (now: number) => `${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-")}.json.gz`;

/**
 * Make one copy now: record the run, export the board, put the archive in the
 * bucket, and record how it went. Never fails: a failure is the run's `error`.
 */
export const copyBoard = (db: Db, fs: FileSystem.FileSystem, account: Accounts.Account, trigger: Run["trigger"]) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { id } = yield* db.one<{ id: number }>("INSERT INTO backup_runs (trigger, started_at) VALUES (?, ?) RETURNING id", trigger, now);
    const name = copyName(now);
    const outcome = yield* Effect.gen(function* () {
      const target = yield* targetOf(account);
      const bytes = yield* packArchive(yield* exportArchive(db, fs, "board", now));
      const response = yield* putObject(target, name, bytes, "application/gzip");
      if (response.status < 200 || response.status >= 300) {
        const text = yield* Effect.orElseSucceed(response.text, () => "");
        const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
        return yield* Effect.fail({ message: `R2 answered ${response.status}${code ? ` (${code})` : ""}.` });
      }
      return { key: `board/${name}`, bytes: bytes.byteLength };
    }).pipe(
      Effect.map((landed) => ({ ...landed, error: null })),
      Effect.catch((error: { message?: string }) => Effect.succeed({ key: null, bytes: null, error: error.message ?? String(error) })),
    );
    const finished = yield* Clock.currentTimeMillis;
    yield* db.transaction(
      Effect.gen(function* () {
        yield* db.run("UPDATE backup_runs SET finished_at = ?, object_key = ?, bytes = ?, error = ? WHERE id = ?", finished, outcome.key, outcome.bytes, outcome.error, id);
        yield* db.run("DELETE FROM backup_runs WHERE started_at < ?", finished - KEEP_RUNS_MS);
      }),
    );
    if (outcome.error) yield* Effect.logWarning(`The board's ${trigger} copy failed: ${outcome.error}`);
    return toRun(yield* db.one<RunRow>("SELECT * FROM backup_runs WHERE id = ?", id));
  });

/** The latest run, and the latest that landed. */
export const lastRuns = (db: Db) =>
  Effect.gen(function* () {
    const last = yield* db.first<RunRow>("SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT 1");
    const landed = yield* db.first<RunRow>("SELECT * FROM backup_runs WHERE object_key IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1");
    return { last: last && toRun(last), landed: landed && toRun(landed) };
  });
