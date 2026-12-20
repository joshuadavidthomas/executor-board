/**
 * Invoker commands (`command`, `commandfor`): a button opens or closes a
 * dialog or popover by id, with no script. Baseline since Safari 26.2; React's
 * types don't list them yet, and React passes the lowercase attributes through.
 */
import "react";

declare module "react" {
  interface ButtonHTMLAttributes<T> {
    command?: "show-modal" | "close" | "request-close" | "show-popover" | "hide-popover" | "toggle-popover" | undefined;
    commandfor?: string | undefined;
  }
}
