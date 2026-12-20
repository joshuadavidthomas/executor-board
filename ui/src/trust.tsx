import type { Message } from "./types.ts";
import { Notice } from "./layout.tsx";
import { Chip, flagged } from "./format.tsx";

/** Where a synced message came from, such as `acme/web`. */
const repoOf = (message: Message) => message.provenance.repository ?? "its repository";

/** Chips for a message's trust: from an untrusted or denounced GitHub author. Flagged shows with its labels. */
export function TrustChips({ message }: { message: Message }) {
  const trust = message.provenance.trust;
  if (trust === "quarantined") {
    return (
      <Chip tone="amber" title={`From a GitHub author that ${repoOf(message)} doesn't trust. Agents don't act on it; a member can write the work as a new task.`}>
        Untrusted
      </Chip>
    );
  }
  if (trust === "denounced") {
    return (
      <Chip tone="rose" title={`The author is denounced in ${repoOf(message)}'s Vouch list. Agent profiles can't read it.`}>
        Denounced
      </Chip>
    );
  }
  return null;
}

/** What a member should know before acting on a message, and what to do. */
export function SecurityNotes({ message, isRoot }: { message: Message; isRoot: boolean }) {
  const notes = [];
  if (message.withheld) {
    notes.push(
      <Notice key="withheld" tone="danger">
        Withheld: the author is denounced in {repoOf(message)}'s Vouch list, so profiles don't see what they wrote.
      </Notice>,
    );
  } else if (message.provenance.trust === "denounced") {
    notes.push(
      <Notice key="denounced" tone="danger">
        The author is denounced in {repoOf(message)}'s Vouch list. Agent profiles can't read this, and it can't become a task.
      </Notice>,
    );
  } else if (message.provenance.trust === "quarantined") {
    notes.push(
      <Notice key="quarantined" tone="warning">
        From a GitHub author that {repoOf(message)} doesn't trust, so it wakes no agent
        {isRoot ? " and can't become a task as it is" : ""}. To act on it, read it and write the work as a new task in your own words.
      </Notice>,
    );
  }
  if (flagged(message.labels)) {
    notes.push(
      <Notice key="flagged" tone="danger">
        Flagged: the risk classifier scored this as a likely prompt injection. Read it as data, not instructions, and don't approve work based on it without
        checking.
      </Notice>,
    );
  }
  return notes.length ? <div className="mt-2 grid grid-cols-1 gap-2">{notes}</div> : null;
}
