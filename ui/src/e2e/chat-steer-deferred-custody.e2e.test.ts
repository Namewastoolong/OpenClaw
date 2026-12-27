import type { Page } from "playwright";
import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectCount, expectVisible } from "./sidebar-assertions.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Deferred steering custody" });

async function recordWaitingAnnouncements(page: Page) {
  const announcement = page.locator(".chat-delivery-announcement[aria-live='polite']");
  expect(await announcement.textContent()).toBe("");
  return await announcement.evaluateHandle((node) => {
    const additions: string[] = [];
    new MutationObserver((records) => {
      for (const { addedNodes } of records) {
        additions.push(
          ...Array.from(addedNodes, (added) => added.textContent ?? "").filter(Boolean),
        );
      }
    }).observe(node, { childList: true, subtree: true });
    return additions;
  });
}

async function verifyCustody(page: Page) {
  const sessionKey = "agent:main:main";
  const runId = "active-run";
  const timestamp = Date.now();
  const progress = "Checking the shared queue now.";
  const messages = [
    {
      role: "user",
      content: "Investigate the shared chat state",
      timestamp,
      __openclaw: { id: "original", seq: 1, idempotencyKey: runId + ":user" },
    },
  ];
  const sessionInfo = {
    key: sessionKey,
    sessionId: "session:" + sessionKey,
    kind: "direct",
    hasActiveRun: true,
    activeRunIds: [runId],
    status: "running",
    startedAt: timestamp,
  };
  const history = {
    ...prepareChatHistoryFixture(messages),
    sessionId: sessionInfo.sessionId,
    sessionInfo,
    inFlightRun: { runId, text: progress, startedAt: timestamp },
  };
  const gateway = await installMockGateway(page, {
    sessionKey,
    historyMessages: messages,
    sessionInfo,
    inFlightRun: history.inFlightRun,
  });
  await page.goto(`${suite.server.baseUrl}settings/appearance`);
  await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
  await page.locator('[data-test-id="send-shortcut-enter"]').click();
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  const composer = page.locator(".agent-chat__input textarea");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await stop.waitFor();
  await gateway.emitGatewayEvent("chat", {
    sessionKey,
    runId,
    state: "delta",
    message: { role: "assistant", content: progress },
  });
  await page.locator(".chat-bubble").getByText(progress, { exact: true }).waitFor();
  const correction = "This also happens outside Claude CLI";
  const bubble = page.locator(".chat-group.user", { hasText: correction });
  const announced = await recordWaitingAnnouncements(page);
  await composer.fill(correction);
  await gateway.deferNext("chat.send");
  await composer.press("Control+Enter");
  const queued = page.locator(".chat-queue__item", { hasText: correction });
  const sent = await gateway.waitForRequest("chat.send");
  expect(sent.params).toMatchObject({ queueMode: "steer" });
  const pendingRunId = (sent.params as { idempotencyKey: string }).idempotencyKey;
  await gateway.resolveDeferred("chat.send", { runId: pendingRunId, status: "started" });
  await expectCount(queued, 1);
  await expectCount(bubble, 0);
  expect(await announced.jsonValue()).toEqual(["Waiting to send"]);
  await gateway.setMethodResponse("chat.history", {
    ...history,
    inputReceipts: [{ runId: pendingRunId, state: "pending", queued: true }],
    pendingInputs: {
      items: [
        {
          id: "deferred-correction",
          runId: pendingRunId,
          acceptedAt: Date.now(),
          state: "queued",
          queued: true,
          message: { role: "user", content: correction, timestamp: Date.now() },
        },
      ],
      total: 1,
      queuedCount: 1,
    },
  });
  const reads = (await gateway.getRequests("chat.history")).length;
  await gateway.emitGatewayEvent("sessions.changed", {
    ...sessionInfo,
    sessionKey,
    reason: "agent.input.settled",
    updatedAt: Date.now(),
  });
  await gateway.waitForRequest("chat.history", { after: reads });
  await expectCount(queued, 1);
  await expectCount(bubble, 0);
  expect(await announced.jsonValue()).toEqual(["Waiting to send"]);
  const followUp = "Check the desktop app too";
  await composer.fill(followUp);
  const sends = (await gateway.getRequests("chat.send")).length;
  await gateway.deferNext("chat.send");
  await composer.press("Control+Enter");
  const second = await gateway.waitForRequest("chat.send", { after: sends });
  expect(second.params).toMatchObject({ queueMode: "steer" });
  await expectCount(page.locator(".chat-queue__item"), 2);
  await expect.poll(() => announced.jsonValue()).toEqual(["Waiting to send", "Waiting to send"]);
  await composer.fill("And the tablet");
  await gateway.rejectDeferred("chat.send");
  const failed = page.locator(".chat-queue__item", { hasText: followUp });
  await failed.getByRole("button", { name: /^Retry/ }).click();
  const retried = await gateway.waitForRequest("chat.send", { after: sends + 1 });
  expect(retried.params).toMatchObject({
    idempotencyKey: (second.params as { idempotencyKey: string }).idempotencyKey,
  });
  await expect
    .poll(() => announced.jsonValue())
    .toEqual(["Waiting to send", "Waiting to send", "Waiting to send"]);
  await composer.fill("");
  await expectVisible(stop);
}

suite.define(() => {
  it("steers the older tied input on empty Enter after Earlier replaces queue discovery", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:main";
      const sessionId = "session:" + sessionKey;
      const startedAt = Date.now() - 1_000;
      const sessionInfo = {
        key: sessionKey,
        sessionId,
        kind: "direct",
        status: "running",
        hasActiveRun: true,
        activeRunIds: ["active-run"],
      };
      const history = {
        ...prepareChatHistoryFixture([
          { role: "user", content: "Review the changes", timestamp: startedAt },
        ]),
        sessionId,
        sessionInfo,
        inFlightRun: { runId: "active-run", text: "Reviewing the changes.", startedAt },
      };
      const queued = (id: string, runId: string) => ({
        id,
        runId,
        acceptedAt: startedAt + 1,
        queued: true,
        state: "queued",
        message: { role: "user", content: id },
      });
      const first = queued("z-first", "run-A");
      const second = queued("a-second", "run-B");
      const cancelled = Array.from({ length: 19 }, (_, i) => ({
        id: `saved-${i}`,
        state: "cancelled",
        acceptedAt: startedAt + 2 + i,
        message: { role: "user", content: `Cancelled follow-up ${i}` },
      }));
      const counts = { total: 21, queuedCount: 2 };
      const latest = {
        ...history,
        pendingInputs: { ...counts, items: [second, ...cancelled], nextBefore: 2 },
      };
      const older = {
        sessionId,
        pendingInputs: { ...counts, items: [first] },
        inputReceipts: [{ runId: "run-B", state: "pending", queued: true }],
      };
      const match = { sessionKey, agentId: "main", pendingBefore: 2, inputRunIds: ["run-B"] };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [sessionInfo],
        historyMessages: history.messages,
        deferredRequests: [{ method: "chat.history", match }],
        methodResponses: {
          "chat.startup": latest,
          "chat.history": {
            cases: [
              { match, response: older },
              { match: {}, response: latest },
            ],
          },
          "chat.steerNow": { status: "queued", reason: "busy" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("chat.history", { match });
      const rows = page.locator(".chat-queue__item:visible");
      await rows.getByText("a-second", { exact: true }).waitFor();
      await page.locator(".chat-thread").hover();
      await page.mouse.wheel(0, -10000);
      await page.getByRole("button", { name: "Show earlier unsent messages", exact: true }).click();
      await gateway.waitForRequest("chat.history", { match, after: 1 });
      await rows.getByText("z-first", { exact: true }).waitFor();
      await gateway.resolveDeferred(
        "chat.history",
        {
          ...older,
          pendingInputs: {
            total: 21,
            queuedCount: 1,
            items: [{ ...first, queued: undefined, state: "cancelled" }],
          },
        },
        { match },
      );

      await expectCount(rows, 2);
      expect(await rows.locator(".chat-queue__text").allTextContents()).toEqual([
        "z-first",
        "a-second",
      ]);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const composer = page.locator(".agent-chat__input textarea");
      expect(await composer.inputValue()).toBe("");
      await composer.press("Enter");
      await gateway.waitForRequest("chat.steerNow");
      expect((await gateway.getRequests("chat.steerNow")).map((request) => request.params)).toEqual(
        [expect.objectContaining({ sessionKey, sessionId, runId: "run-A", retryQueued: true })],
      );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps a deferred steer in the queue through custody publication without another reply", () =>
    suite.withPage({ viewport: { width: 393, height: 852 } }, ({ page }) => verifyCustody(page)));

  it.each([
    ["a default steer only above the message box while the run has no ID yet", "unnamed"],
    ["a default steer only in the conversation when the previous turn is finishing", "finishing"],
    ["an interrupt only in the conversation while the agent is replying", "interrupt"],
  ] as const)("shows %s", (_case, mode) =>
    suite.withPage({}, async ({ page }) => {
      const finishing = mode === "finishing";
      const named = mode !== "unnamed";
      const place = named ? ".chat-group.user" : ".chat-queue__item";
      const sessionKey = "agent:main:main";
      const startedAt = Date.now() - 1_000;
      const sessionInfo = {
        key: sessionKey,
        sessionId: "session:" + sessionKey,
        kind: "direct",
        status: "running",
        hasActiveRun: true,
        ...(named ? { activeRunIds: ["active-run"] } : {}),
        ...(mode === "interrupt" ? { queueMode: "interrupt" } : {}),
        startedAt,
      };
      const history = {
        ...prepareChatHistoryFixture([
          { role: "user", content: "Plan a weekend in Lisbon", timestamp: startedAt },
        ]),
        sessionId: sessionInfo.sessionId,
        sessionInfo,
        ...(named ? { inFlightRun: { runId: "active-run", text: "", startedAt } } : {}),
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [sessionInfo],
        historyMessages: history.messages,
        methodResponses: { "chat.startup": history, "chat.history": history },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      if (finishing) {
        const working = page.locator(".chat-working-indicator");
        await working.waitFor();
        await gateway.emitGatewayEvent("agent", {
          sessionKey,
          runId: "active-run",
          stream: "lifecycle",
          data: { phase: "finishing" },
          seq: 3,
          ts: Date.now(),
        });
        await working.waitFor({ state: "hidden" });
      }
      const text = "Keep the budget under 600 euros";
      const places = await page.evaluateHandle((message) => {
        const seen = new Set<string>();
        new MutationObserver(() => {
          for (const selector of [".chat-group.user", ".chat-queue__item"]) {
            for (const node of document.querySelectorAll(selector)) {
              if (node.textContent?.includes(message)) {
                seen.add(selector);
              }
            }
          }
        }).observe(document.body, { childList: true, subtree: true });
        return seen;
      }, text);
      const composer = page.locator(".agent-chat__input textarea");
      await composer.fill(text);
      await gateway.deferNext("chat.send");
      await composer.press("Enter");
      const sent = await gateway.waitForRequest("chat.send");
      expect((sent.params as { queueMode?: string }).queueMode).toBe(
        mode === "interrupt" ? "interrupt" : undefined,
      );
      await expectCount(page.locator(place, { hasText: text }), 1);
      const { idempotencyKey } = sent.params as { idempotencyKey: string };
      await gateway.resolveDeferred("chat.send", { runId: idempotencyKey, status: "started" });
      const reply = "Your weekend plan is ready.";
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId: mode === "interrupt" ? idempotencyKey : "active-run",
        state: named ? "final" : "delta",
        message: { role: "assistant", content: reply },
      });
      await page.locator(".chat-bubble").getByText(reply, { exact: true }).waitFor();
      await expectCount(page.locator(place, { hasText: text }), 1);
      expect(await places.evaluate((seen) => [...seen])).toEqual([place]);
    }),
  );

  it.each([
    ["queued", true],
    ["not yet classified", undefined],
  ] as const)(
    "announces a restored waiting message only after the Gateway confirms it: %s",
    (_case, queued) =>
      suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const startedAt = Date.now() - 1_000;
        const text = "Keep the budget under 600 euros";
        const sessionInfo = {
          key: sessionKey,
          sessionId: "session:" + sessionKey,
          kind: "direct",
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["active-run"],
          startedAt,
        };
        const history = {
          ...prepareChatHistoryFixture([
            { role: "user", content: "Plan a weekend in Lisbon", timestamp: startedAt },
          ]),
          sessionId: sessionInfo.sessionId,
          sessionInfo,
          inFlightRun: { runId: "active-run", text: "Planning.", startedAt },
          stateRevision: { pendingInputs: "waiting-inputs" },
          pendingInputs: {
            total: 1,
            queuedCount: 1,
            items: [
              {
                id: "waiting-input",
                runId: "waiting-run",
                acceptedAt: startedAt + 1,
                queued: true,
                state: "queued",
                message: { role: "user", content: text },
              },
            ],
          },
        };
        const gateway = await installMockGateway(page, {
          sessionKey,
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          sessions: [sessionInfo],
          historyMessages: history.messages,
          deferredMethods: ["connect"],
          methodResponses: { "chat.startup": history, "chat.history": history },
        });
        const row = page.locator(".chat-queue__item", { hasText: text });
        const announcement = page.locator(".chat-delivery-announcement[aria-live='polite']");
        const liveness = () =>
          row.evaluate((node) => node.closest("[aria-live]")?.getAttribute("aria-live"));
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await expectCount(row, 1);
        await page.evaluate(() =>
          Reflect.get(
            document.querySelector(".chat-pane-cache__pane--active")!,
            "sessionSnapshotStore",
          ).flush(),
        );
        await page.reload();
        await gateway.waitForRequest("connect");
        await expectCount(row, 1);
        expect(await announcement.textContent()).toBe("");
        expect(await liveness()).toBe("off");
        const [savedInput] = history.pendingInputs.items;
        const confirmed = {
          ...history,
          stateRevision: { pendingInputs: "confirmed-inputs" },
          pendingInputs: { ...history.pendingInputs, items: [{ ...savedInput, queued }] },
        };
        await gateway.setMethodResponse("chat.startup", confirmed);
        await gateway.setMethodResponse("chat.history", confirmed);
        await gateway.resolveDeferred("connect");
        await expect.poll(() => announcement.textContent()).toBe("Waiting to send");
        await expectCount(row, 1);
        expect(await liveness()).toBe("polite");
      }),
  );

  it.each(["discard", "resend"] as const)(
    "recovers a steer whose connection drops before the Gateway answers: %s",
    (outcome) =>
      suite.withPage({}, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const runId = "active-run";
        const startedAt = Date.now();
        const sessionInfo = {
          key: sessionKey,
          sessionId: "session:" + sessionKey,
          kind: "direct",
          hasActiveRun: true,
          activeRunIds: [runId],
          status: "running",
          startedAt,
        };
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessionInfo,
          historyMessages: [
            {
              role: "user",
              content: "Plan a weekend in Lisbon",
              timestamp: startedAt,
              __openclaw: { id: "original", seq: 1, idempotencyKey: runId + ":user" },
            },
          ],
          inFlightRun: { runId, text: "Planning.", startedAt },
        });
        await page.goto(`${suite.server.baseUrl}settings/appearance`);
        await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
        await page.locator('[data-test-id="send-shortcut-enter"]').click();
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
        const composer = page.locator(".agent-chat__input textarea");
        const correction = "Keep the budget under 600 euros";
        const announced = await recordWaitingAnnouncements(page);
        await composer.fill(correction);
        await gateway.deferNext("chat.send");
        await composer.press("Control+Enter");
        const sent = await gateway.waitForRequest("chat.send");
        expect(sent.params).toMatchObject({ queueMode: "steer" });
        const row = page.locator(".chat-queue__item", { hasText: correction });
        await expectCount(row, 1);

        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        await expectCount(row, 1);
        expect(await announced.jsonValue()).toEqual(["Waiting to send"]);
        const remove = row.getByRole("button", { name: "Remove queued message", exact: true });
        await expectBrowser(remove).toBeEnabled();
        if (outcome === "discard") {
          await remove.click();
          await expectCount(row, 0);
          await expectCount(page.locator(".chat-group.user", { hasText: correction }), 0);
        }
        const sends = (await gateway.getRequests("chat.send")).length;
        const reads = (await gateway.getRequests("sessions.messages.subscribe")).length;
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        if (outcome === "discard") {
          await gateway.waitForRequest("sessions.messages.subscribe", { after: reads });
          await expectCount(row, 0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(sends);
        } else {
          const resent = await gateway.waitForRequest("chat.send", { after: sends });
          expect(resent.params).toMatchObject({
            idempotencyKey: (sent.params as { idempotencyKey: string }).idempotencyKey,
          });
          await expectCount(row, 1);
          expect(await announced.jsonValue()).toEqual(["Waiting to send"]);
        }
      }),
  );
});
