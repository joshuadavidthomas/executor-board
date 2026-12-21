/** The board's tools, and the handlers behind them. */
import { Effect, FileSystem } from "effect";
import { HttpClient } from "effect/http";
import { Toolkit } from "effect/ai";
import { Db } from "../db.ts";
import { toFailure, type BoardError } from "../errors.ts";
import { RiskScoring, scoreQueued } from "../risk/scoring.ts";
import { GitHubSync } from "../sync/workflow.ts";
import * as Access from "./access.ts";
import * as Actors from "./actors.ts";
import * as Approvals from "./approvals.ts";
import * as Backups from "./backups.ts";
import * as Change from "./change.ts";
import * as Channels from "./channels.ts";
import * as Events from "./events.ts";
import * as Files from "./files.ts";
import * as Follows from "./follows.ts";
import * as Inbox from "./inbox.ts";
import * as InboxChange from "./inbox-change.ts";
import * as Overview from "./overview.ts";
import * as Read from "./read.ts";
import * as Risk from "./risk.ts";
import * as Schedules from "./schedules.ts";
import * as Sync from "./sync.ts";
import * as TaskOwner from "./task-owner.ts";
import * as TaskQueue from "./task-queue.ts";
import * as Tasks from "./tasks.ts";
import * as TaskWork from "./task-work.ts";
import * as Write from "./write.ts";

export const BoardTools = Toolkit.make(
  Write.Post,
  Write.Reply,
  Read.Read,
  Change.Edit,
  Change.Remove,
  Change.Label,
  Change.React,
  Events.Events,
  Events.Wait,
  Overview.Overview,
  Actors.WhoAmI,
  Actors.Actors,
  Actors.SetHandle,
  Channels.ListChannels,
  Channels.CreateChannel,
  Channels.PlanRemoval,
  Channels.RemoveChannel,
  Access.List,
  Access.Check,
  Access.Grant,
  Access.Revoke,
  Access.SetPrivate,
  Files.Upload,
  Files.Download,
  Tasks.Create,
  Tasks.CreateMany,
  Tasks.Promote,
  TaskQueue.List,
  TaskQueue.Claim,
  TaskWork.Renew,
  TaskWork.Release,
  TaskWork.Complete,
  TaskWork.Fail,
  TaskWork.Block,
  TaskOwner.Unblock,
  TaskOwner.Reopen,
  TaskOwner.Cancel,
  TaskOwner.Assign,
  TaskOwner.Needs,
  Approvals.Approve,
  Approvals.RevokeApproval,
  Approvals.Configure,
  Approvals.Status,
  Risk.Status,
  Risk.Configure,
  Risk.Rescore,
  Inbox.List,
  Inbox.Wait,
  InboxChange.Mark,
  InboxChange.Snooze,
  InboxChange.Unsnooze,
  InboxChange.Remove,
  InboxChange.Add,
  Follows.Follow,
  Follows.Unfollow,
  Follows.List,
  Sync.List,
  Sync.Link,
  Sync.Unlink,
  Sync.Where,
  Schedules.Create,
  Schedules.List,
  Schedules.Cancel,
  Backups.Status,
  Backups.RunNow,
);

/**
 * The handlers, with what they need captured when the layer is built: the MCP
 * server is request-scoped, and a handler can require nothing it doesn't
 * declare. A write that may queue risk scoring is `scored`: after its
 * transaction commits, the revisions it queued go to the scorer. A reply's
 * queued GitHub send starts after its commit too, as does mirroring an edit
 * or delete of a reply already on GitHub.
 */
export const BoardToolsLive = BoardTools.toLayer(
  Effect.gen(function* () {
    const db = yield* Db;
    const fs = yield* FileSystem.FileSystem;
    const scorer = yield* RiskScoring;
    const sync = yield* GitHubSync;
    const http = yield* HttpClient.HttpClient;
    const run = <A, R>(effect: Effect.Effect<A, BoardError, R>) => toFailure(effect);
    const scored = <A, R>(effect: Effect.Effect<A, BoardError, R>) => run(Effect.tap(effect, () => scoreQueued(db, scorer)));
    const mirrored = (id: string, change: "edit" | "delete") => <A, R>(effect: Effect.Effect<A, BoardError, R>) =>
      Effect.tap(effect, () => sync.mirror(db, id, change));
    return {
      post: (input) => scored(Write.post(db, input)),
      reply: (input) => scored(Effect.tap(Write.reply(db, input), () => sync.send(db))),
      read: (input) => run(Read.read(db, input)),
      edit: (input) => scored(mirrored(input.id, "edit")(Change.edit(db, input))),
      remove: (input) => run(mirrored(input.id, "delete")(Change.remove(db, input))),
      label: (input) => run(Change.label(db, input)),
      react: (input) => run(Change.react(db, input)),
      events: (input) => run(Events.events(db, input)),
      wait: (input) => run(Events.wait(db, input)),
      overview: (input) => run(Overview.overview(db, input)),
      whoami: (input) => run(Actors.whoami(db, input)),
      actors: () => run(Actors.actors(db)),
      "handle.set": (input) => run(Actors.setHandleTool(db, input)),
      "channels.list": (input) => run(Channels.listChannels(db, input)),
      "channels.create": (input) => run(Channels.createChannel(db, input)),
      "channels.removal": (input) => run(Channels.planChannelRemoval(db, input)),
      "channels.remove": (input) => run(Channels.removeChannel(db, fs, input)),
      "access.list": (input) => run(Access.list(db, input)),
      "access.check": (input) => run(Access.check(db, input)),
      "access.grant": (input) => run(Access.grant(db, input)),
      "access.revoke": (input) => run(Access.revoke(db, input)),
      "access.setPrivate": (input) => run(Access.setPrivate(db, input)),
      "files.upload": (input) => run(Files.upload(db, fs, input)),
      "files.download": (input) => run(Files.download(db, fs, input)),
      "tasks.create": (input) => scored(Tasks.create(db, input)),
      "tasks.createMany": (input) => scored(Tasks.createMany(db, input)),
      "tasks.promote": (input) => scored(Tasks.promote(db, input)),
      "tasks.list": (input) => run(TaskQueue.list(db, input)),
      "tasks.claim": (input) => run(TaskQueue.claim(db, input)),
      "tasks.renew": (input) => run(TaskWork.renew(db, input)),
      "tasks.release": (input) => run(TaskWork.release(db, input)),
      "tasks.complete": (input) => run(TaskWork.complete(db, input)),
      "tasks.fail": (input) => run(TaskWork.fail(db, input)),
      "tasks.block": (input) => run(TaskWork.block(db, input)),
      "tasks.unblock": (input) => run(TaskOwner.unblock(db, input)),
      "tasks.reopen": (input) => run(TaskOwner.reopen(db, input)),
      "tasks.cancel": (input) => run(TaskOwner.cancel(db, input)),
      "tasks.assign": (input) => run(TaskOwner.assign(db, input)),
      "tasks.needs": (input) => run(TaskOwner.needs(db, input)),
      "tasks.approve": (input) => run(Approvals.approve(db, input)),
      "tasks.revokeApproval": (input) => run(Approvals.revokeApproval(db, input)),
      "approvals.configure": (input) => run(Approvals.configure(db, input)),
      "approvals.status": (input) => run(Approvals.status(db, input)),
      "risk.status": (input) => run(Effect.flatMap(scorer.linked, (linked) => Risk.status(db, linked, input))),
      "risk.configure": (input) => run(Effect.flatMap(scorer.linked, (linked) => Risk.configure(db, linked, input))),
      "risk.rescore": (input) => scored(Effect.flatMap(scorer.linked, (linked) => Risk.rescore(db, linked, input))),
      "inbox.list": (input) => run(Inbox.list(db, input)),
      "inbox.wait": (input) => run(Inbox.wait(db, input)),
      "inbox.mark": (input) => run(InboxChange.mark(db, input)),
      "inbox.snooze": (input) => run(InboxChange.snooze(db, input)),
      "inbox.unsnooze": (input) => run(InboxChange.unsnooze(db, input)),
      "inbox.remove": (input) => run(InboxChange.remove(db, input)),
      "inbox.add": (input) => run(InboxChange.add(db, input)),
      "inbox.follow": (input) => run(Follows.follow(db, input)),
      "inbox.unfollow": (input) => run(Follows.unfollow(db, input)),
      "inbox.follows": (input) => run(Follows.follows(db, input)),
      "sync.list": (input) => run(Sync.list(db, sync, input)),
      "sync.link": (input) => run(Sync.link(db, sync, input)),
      "sync.unlink": (input) => run(Sync.unlink(db, sync, input)),
      "sync.where": (input) => run(Sync.where(db, input)),
      "schedules.create": (input) => run(Schedules.create(db, input)),
      "schedules.list": (input) => run(Schedules.list(db, input)),
      "schedules.cancel": (input) => run(Schedules.cancel(db, input)),
      "backups.status": () => run(Effect.provideService(Backups.status(db), HttpClient.HttpClient, http)),
      "backups.run": () => run(Effect.provideService(Backups.run(db, fs), HttpClient.HttpClient, http)),
    };
  }),
);
