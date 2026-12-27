import { describe, expect, it } from "vitest";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isSteerableQueuedMessage } from "./chat-queue.ts";
import { projectChatInputs } from "./chat-waiting-inputs.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

type PendingInput = ChatPendingInputsPage["items"][number] &
  Pick<ChatPendingInputsPage, "waitingFor">;

function accepted(runId: string, fields: Partial<PendingInput> = {}): PendingInput {
  return {
    id: `input-${runId}`,
    runId,
    acceptedAt: 10,
    state: "queued",
    message: { role: "user", content: `Text ${runId}` },
    ...fields,
  };
}

function queued(id: string, fields: Partial<ChatQueueItem> = {}): ChatQueueItem {
  return { id, text: `Text ${id}`, createdAt: 20, sendRunId: id, ...fields };
}

const persisted = (runId: string) => ({
  role: "user",
  content: `Text ${runId}`,
  __openclaw: { id: `entry-${runId}`, seq: 4, idempotencyKey: `${runId}:user` },
});

describe("projectChatInputs", () => {
  it.each([
    ["queued behind the reply", { queued: true }, undefined],
    ["steering the reply", { steerNow: { status: "blocked", tools: [] } }, undefined],
    ["accepted before the Gateway reports how it waits", {}, true],
  ] satisfies [string, Partial<PendingInput>, true | undefined][])(
    "keeps an input %s out of the transcript until its message is saved",
    (_case, fields, settling) => {
      const input = accepted("next", fields);
      const waiting = projectChatInputs({
        messages: [],
        queue: [],
        pendingInputs: [input],
        runId: "current",
      });
      expect(waiting.pendingInputs).toEqual([]);
      expect(waiting.waiting).toMatchObject([{ pendingRunId: "next", settling }]);

      const read = projectChatInputs({
        messages: [persisted("next")],
        queue: [],
        pendingInputs: [input],
        runId: "current",
      });
      expect(read.waiting).toEqual([]);
      expect(read.messages).toEqual([persisted("next")]);
    },
  );

  it("keeps an input visible when the Gateway lists it without a run ID", () => {
    const input = accepted("next", { runId: undefined });
    const { pendingInputs, waiting } = projectChatInputs({
      messages: [],
      queue: [],
      pendingInputs: [input],
      runId: "current",
    });
    expect(pendingInputs).toEqual([]);
    expect(waiting).toMatchObject([
      { id: "pending-input:input-next", text: "Text next", settling: true },
    ]);
    expect(waiting.some(isSteerableQueuedMessage)).toBe(false);

    const saved = { role: "user", content: "Text next", __openclaw: { id: input.id, seq: 4 } };
    const read = projectChatInputs({
      messages: [saved],
      queue: [],
      pendingInputs: [input],
      runId: "current",
    });
    expect(read.waiting).toEqual([]);
    expect(read.messages).toEqual([saved]);
  });

  it("shows a saved input without confirming it or replacing what this browser holds", () => {
    const savedInputs = [
      accepted("waiting", { queued: true, waitingFor: "background" }),
      accepted("steer", { steerNow: { status: "available", tools: [] } }),
      accepted("unknown"),
      accepted("failed", { queued: true }),
      accepted("read", { queued: true }),
    ];
    const failed = queued("failed", { sendState: "failed" });
    const shown = projectChatInputs({
      messages: [persisted("read")],
      queue: [failed],
      savedInputs,
    });
    expect(shown.messages).toEqual([persisted("read")]);
    const [first, second, ...local] = shown.waiting;
    expect(local).toEqual([failed]);
    expect([first?.pendingRunId, second?.pendingRunId]).toEqual(["steer", "waiting"]);
    for (const row of [first!, second!]) {
      expect(row).toMatchObject({ serverQueued: true, settling: true, unconfirmed: true });
      expect(row).toMatchObject({ steering: undefined, sendNow: undefined, waitingFor: undefined });
      expect(isSteerableQueuedMessage(row)).toBe(false);
    }
  });

  it("shows an input in the transcript once its own turn is current", () => {
    const input = accepted("own");
    const source = { messages: [], queue: [], pendingInputs: [input] };
    expect(projectChatInputs({ ...source, runId: "own" })).toMatchObject({
      waiting: [],
      pendingInputs: [input],
    });
    expect(projectChatInputs({ ...source, activeRunIds: ["own"] }).waiting).toEqual([]);
    expect(projectChatInputs({ ...source, activeRunIds: ["other", "own"] }).waiting).toHaveLength(
      1,
    );
  });

  it("holds a follow-up behind an earlier one that still waits", () => {
    const pendingInputs = [
      accepted("later", { acceptedAt: 2 }),
      accepted("earlier", { acceptedAt: 1, queued: true }),
    ];
    const { waiting } = projectChatInputs({
      messages: [],
      queue: [],
      pendingInputs,
      activeRunIds: ["later"],
    });
    expect(waiting.map((row) => row.pendingRunId)).toEqual(["earlier", "later"]);
  });

  it("moves one steer from the browser to the Gateway without a second row", () => {
    const local = buildLocalUserMessage({
      text: "Text steer",
      createdAt: 5,
      runId: "steer",
      queueMode: "steer",
      waitingForInjection: true,
      attachments: [
        { id: "photo", mimeType: "image/png", fileName: "hotel.png", previewUrl: "blob:hotel" },
        { id: "pdf", mimeType: "application/pdf", fileName: "plan.pdf", previewUrl: "blob:plan" },
      ],
    });
    const source = { messages: [local], queue: [], runId: "current" };
    const onlyActive = projectChatInputs({
      messages: [local],
      queue: [],
      pendingInputs: [accepted("steer", { queued: true })],
      activeRunIds: ["steer"],
    });
    expect(onlyActive.messages).toEqual([]);
    expect(onlyActive.waiting).toHaveLength(1);
    const before = projectChatInputs(source);
    const after = projectChatInputs({
      ...source,
      pendingInputs: [accepted("steer", { steerNow: { status: "available", tools: [] } })],
    });
    expect(before.messages).toEqual([]);
    expect(after.messages).toEqual([]);
    for (const { waiting } of [before, after]) {
      expect(waiting).toMatchObject([
        {
          pendingRunId: "steer",
          steering: true,
          attachments: [
            { previewUrl: "blob:hotel" },
            { fileName: "plan.pdf", mimeType: "application/pdf" },
          ],
        },
      ]);
    }
    expect(after.waiting[0]).toMatchObject({ serverQueued: true, sendNow: true });
  });

  it.each(["first", "second"])(
    "keeps the order of two steers once the Gateway lists the %s",
    (listed) => {
      const [first, second] = ["first", "second"].map((runId, index) =>
        buildLocalUserMessage({
          text: runId,
          createdAt: index,
          runId,
          queueMode: "steer",
          waitingForInjection: true,
        }),
      );
      const { waiting } = projectChatInputs({
        messages: [first, second],
        queue: [],
        pendingInputs: [accepted(listed)],
        runId: "current",
      });
      expect(waiting).toMatchObject([
        { pendingRunId: "first", steering: true },
        { pendingRunId: "second", steering: true },
      ]);
    },
  );

  it.each([
    ["queued again", { queued: true }],
    ["refused", { steerOutcome: { status: "queued", reason: "unavailable" } }],
  ] satisfies [string, Partial<PendingInput>][])(
    "treats a steer that was %s as an ordinary follow-up",
    (_case, fields) => {
      const { waiting } = projectChatInputs({
        messages: [],
        queue: [],
        pendingInputs: [
          accepted("first", { queued: true, acceptedAt: 1 }),
          accepted("returned", {
            steerNow: { status: "blocked", tools: [] },
            acceptedAt: 2,
            ...fields,
          }),
        ],
        runId: "current",
      });
      expect(waiting.map((row) => [row.pendingRunId, row.steering])).toEqual([
        ["first", undefined],
        ["returned", undefined],
      ]);
    },
  );

  it("lists rows in the order the agent will read them", () => {
    const { waiting } = projectChatInputs({
      messages: [],
      queue: [queued("local", { sendState: "waiting-idle" })],
      pendingInputs: [
        accepted("followup", { queued: true, acceptedAt: 1 }),
        accepted("steer", { steerNow: { status: "blocked", tools: [] }, acceptedAt: 2 }),
      ],
      runId: "current",
    });
    expect(waiting.map((row) => row.pendingRunId ?? row.id)).toEqual([
      "steer",
      "followup",
      "local",
    ]);
  });

  it("keeps later follow-ups waiting while an earlier one opens its turn", () => {
    const opening = buildLocalUserMessage({ text: "Text first", createdAt: 1, runId: "first" });
    const next = queued("second", { sendState: "sending", sendSubmittedAtMs: 1 });
    const starting = projectChatInputs({ messages: [opening], queue: [next] });
    expect(starting.messages).toEqual([opening]);
    expect(starting.waiting.map(({ id }) => id)).toEqual(["second"]);

    const behindQueued = projectChatInputs({
      messages: [],
      queue: [next],
      pendingInputs: [accepted("first", { queued: true })],
    });
    expect(behindQueued.waiting.map((row) => row.sendRunId ?? row.pendingRunId)).toEqual([
      "first",
      "second",
    ]);
    expect(projectChatInputs({ messages: [persisted("first")], queue: [next] }).waiting).toEqual(
      [],
    );

    const sent = buildLocalUserMessage({ text: "Text second", createdAt: 2, runId: "second" });
    const reply = { role: "assistant", content: "Done", __openclaw: { runId: "first" } };
    expect(projectChatInputs({ messages: [opening, reply, sent], queue: [] }).waiting).toEqual([]);

    const running = projectChatInputs({
      messages: [persisted("first"), sent],
      queue: [],
      runId: "first",
      activeRunIds: ["first", "second"],
    });
    expect(running.messages).toEqual([persisted("first")]);
    expect(running.waiting).toMatchObject([{ pendingRunId: "second", steering: undefined }]);
  });

  it.each([
    ["sending", { sendState: "sending" }],
    ["waiting to reconnect", { sendState: "waiting-reconnect" }],
    ["failed", { sendState: "failed", sendError: "Not accepted" }],
  ] satisfies [string, Partial<ChatQueueItem>][])(
    "keeps a steer in the strip while %s, even after its run ends",
    (_case, state) => {
      for (const steer of [
        { queueMode: "steer", waitingForInjection: true, displayTargetRunId: null },
        { displayTargetRunId: "ended" },
      ] as const) {
        const item = queued("steer", { sendAttempts: 2, ...state, ...steer });
        const { waiting, queue } = projectChatInputs({ messages: [], queue: [item] });
        expect(waiting.map(({ id }) => id)).toEqual(["steer"]);
        expect(queue).toEqual([]);
      }
    },
  );

  it("keeps the current prompt in the transcript when a follow-up queues before it is saved", () => {
    const opening = buildLocalUserMessage({ text: "Text first", createdAt: 1, runId: "first" });
    const result = projectChatInputs({
      messages: [opening],
      queue: [],
      pendingInputs: [accepted("next", { queued: true })],
      runId: "first",
    });
    expect(result.messages).toEqual([opening]);
    expect(result.waiting.map((row) => row.pendingRunId)).toEqual(["next"]);
  });

  it("keeps a follow-up waiting when the current prompt is saved below it", () => {
    const next = buildLocalUserMessage({ text: "Text next", createdAt: 2, runId: "next" });
    const reply = { role: "assistant", content: "Earlier", __openclaw: { id: "reply", seq: 2 } };
    const result = projectChatInputs({
      messages: [reply, next, persisted("current")],
      queue: [],
      runId: "current",
      activeRunIds: ["current", "next"],
    });
    expect(result.messages).toEqual([reply, persisted("current")]);
    expect(result.waiting.map((row) => row.pendingRunId)).toEqual(["next"]);
  });

  it("releases answered turns whose replies carry no run ID", () => {
    const turn = (runId: string, createdAt: number) => [
      buildLocalUserMessage({ text: `Text ${runId}`, createdAt, runId }),
      { role: "assistant", content: `Reply ${runId}`, timestamp: createdAt + 1 },
    ];
    const messages = [...turn("first", 1), ...turn("second", 3)];
    const result = projectChatInputs({ messages, queue: [] });
    expect(result.waiting).toEqual([]);
    expect(result.messages).toEqual(messages);
  });

  it("keeps a message sent to an idle chat in the transcript while it recovers", () => {
    const failed = queued("opener", { sendState: "failed", sendAttempts: 1 });
    expect(projectChatInputs({ messages: [], queue: [failed], runId: "later" }).waiting).toEqual(
      [],
    );
    for (const sendState of ["submitting", "sending", "waiting-reconnect", "failed"] as const) {
      const item = queued("opener", { sendState, sendAttempts: 1, sendSubmittedAtMs: 1 });
      const { waiting, queue } = projectChatInputs({ messages: [], queue: [item] });
      expect(waiting).toEqual([]);
      expect(queue).toEqual([item]);
    }
  });

  it.each([
    ["an explicit steer", "steer"],
    ["a default steer", undefined],
    ["an interrupt", "interrupt"],
  ] as const)("keeps %s that opens the next turn in the transcript", (_case, queueMode) => {
    const steer = { queueMode, displayTargetRunId: null, sendSubmittedAtMs: 1 } as const;
    const finishing = { activeRunIds: ["previous"], runActive: true, runFinishing: true };
    const submitted = queued("next", { ...steer, sendState: "submitting" });
    const sending = queued("next", {
      ...steer,
      sendState: "sending",
      sendAttempts: 1,
    });
    for (const item of [submitted, sending]) {
      const { waiting, queue } = projectChatInputs({ messages: [], queue: [item], ...finishing });
      expect(waiting).toEqual([]);
      expect(queue).toEqual([item]);
    }
    const delivered = buildLocalUserMessage({
      text: "Text next",
      createdAt: 20,
      runId: "next",
      queueMode,
      displayTargetRunId: null,
    });
    const source = { messages: [delivered], queue: [], ...finishing };
    expect(projectChatInputs(source).waiting).toEqual([]);
    expect(projectChatInputs({ ...source, pendingInputs: [accepted("next")] }).waiting).toEqual([]);
    const held = projectChatInputs({
      ...source,
      pendingInputs: [accepted("next", { queued: true })],
    });
    expect(held.messages).toEqual([]);
    expect(held.waiting.map((row) => row.pendingRunId)).toEqual(["next"]);

    const replayed = queued("next", { ...sending, sendState: "waiting-reconnect" });
    expect(projectChatInputs({ messages: [], queue: [replayed], runId: "later" }).waiting).toEqual(
      [],
    );
  });

  it("offers Steer only for inputs the Gateway reports as queued", () => {
    const { waiting } = projectChatInputs({
      messages: [],
      queue: [],
      pendingInputs: [
        accepted("queued", { queued: true }),
        accepted("unclassified"),
        accepted("returned", {
          steerNow: { status: "blocked", tools: [] },
          steerOutcome: { status: "queued", reason: "unavailable" },
        }),
      ],
      runId: "current",
    });
    expect(waiting.map((row) => [row.pendingRunId, isSteerableQueuedMessage(row)])).toEqual([
      ["queued", true],
      ["unclassified", false],
      ["returned", false],
    ]);
  });

  it("reuses the filtered transcript while only the reply changes", () => {
    const local = buildLocalUserMessage({
      text: "a",
      createdAt: 1,
      runId: "a",
      queueMode: "steer",
      waitingForInjection: true,
    });
    const source = { messages: [persisted("b"), local], queue: [], runId: "current" };
    expect(projectChatInputs(source).messages).toBe(projectChatInputs(source).messages);
  });
});
