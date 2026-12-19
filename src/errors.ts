/**
 * An error with a stable code, such as `revision_conflict`, that agents can
 * branch on. The code leads the message, as in Board's CLI.
 */
export class BoardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "BoardError";
    this.code = code;
  }
}
