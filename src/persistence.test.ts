import { mock } from "node:test";

import assert from "assert";

import { insertSlashEvents } from "./chain-processor";
import * as database from "./database";
import { BlockEvent, SlashEvent } from "./types";

const event: BlockEvent = {
  type: "slash",
  attributes: [
    { key: "address", value: "fixturevalcons1address" },
    { key: "power", value: "10" },
    { key: "reason", value: "missing_signature" },
  ],
};

describe("insertSlashEvents", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("awaits every event across multiple block heights", async () => {
    const calls: string[] = [];
    mock.method(database, "upsertValidator", async () => {
      calls.push("validator");
    });
    mock.method(
      database,
      "upsertBlock",
      async (_chain: number, height: number) => {
        calls.push(`block:${height}`);
      },
    );
    mock.method(
      database,
      "insertSlashEvent",
      async (_chain: number, slash: SlashEvent) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        calls.push(`event:${slash.blockHeight}`);
      },
    );

    await insertSlashEvents(1, { 11: [event], 10: [event, event] });

    assert.deepStrictEqual(calls, [
      "validator",
      "block:10",
      "event:10",
      "validator",
      "block:10",
      "event:10",
      "validator",
      "block:11",
      "event:11",
    ]);
  });

  it("propagates a failed write to the caller", async () => {
    const failure = new Error("Slash write failed");
    mock.method(database, "upsertValidator", async () => {});
    mock.method(database, "upsertBlock", async () => {});
    mock.method(database, "insertSlashEvent", async () => {
      throw failure;
    });

    await assert.rejects(insertSlashEvents(1, { 10: [event] }), failure);
  });
});
