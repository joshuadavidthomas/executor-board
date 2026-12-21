/**
 * AWS Signature Version 4, as R2's S3-compatible API checks it. The board
 * signs its own requests because R2's bucket-scoped keys (Object Read &
 * Write on one bucket) work only with the S3 API, not Cloudflare's REST API,
 * whose R2 permission reaches every bucket in the account.
 *
 * Only what the nightly copy sends: a path, optional query, the headers to
 * sign and the payload's SHA-256. Tested against AWS's published example
 * (tests/backup.test.ts).
 */
const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** The SHA-256 of `data`, as lowercase hex. */
export const sha256Hex = async (data: Uint8Array | string) =>
  hex(await crypto.subtle.digest("SHA-256", (typeof data === "string" ? encoder.encode(data) : data) as BufferSource));

const hmac = async (key: Uint8Array, data: string) => {
  const imported = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(data)));
};

/** RFC 3986 encoding, as S3 wants a path segment or query part. */
export const uriEncode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  readonly method: string;
  /** Already encoded, segment by segment: `/bucket/board/2026-12-22.json.gz`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  /** Every header to sign, `host` included. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly service: string;
  /** `20130524T000000Z`. */
  readonly amzDate: string;
}

/** The `Authorization` header for a request. */
export const authorization = async (input: SignInput): Promise<string> => {
  const headers = Object.entries(input.headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = headers.map(([name]) => name).join(";");
  const query = Object.entries(input.query ?? {})
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .sort()
    .join("&");
  const canonical = [input.method, input.path, query, headers.map(([n, v]) => `${n}:${v}\n`).join(""), signedHeaders, input.payloadHash].join("\n");
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, await sha256Hex(canonical)].join("\n");
  let key = await hmac(encoder.encode(`AWS4${input.secretAccessKey}`), date);
  for (const part of [input.region, input.service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
};

/** `20130524T000000Z` for a time. */
export const amzDateOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
