import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { OpenCodeServerDriver } from "./opencode-server-driver.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";

const COMPACTION_SUMMARY = [
  "Objective",
  "- Continue security assessment and answer the latest user comment.",
  "",
  "Important Details",
  "- Workspace cwd: /tasks/example/work",
  "- Constraints: read-only assessment",
].join("\n");

async function runControlledOpenCodeTurn(
  onPrompt: (ctx: {
    sessionID: string;
    promptNumber: number;
    emit: (value: unknown) => void;
  }) => void,
  options?: {
    model?: string;
    environment?: NodeJS.ProcessEnv;
    beforeStartTurn?: () => void;
    whileRunning?: () => Promise<void>;
  },
): Promise<{ events: PrpEvent[]; promptCount: number }> {
  const root = await mkdtemp(join(tmpdir(), "opencode-compaction-summary-"));
  const command = join(root, "fake-opencode.mjs");
  await copyFile(resolve("test/fixtures/fake-opencode-server.mjs"), command);
  await chmod(command, 0o755);

  let promptCount = 0;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamOpened!: () => void;
  const opened = new Promise<void>((resolveOpened) => {
    streamOpened = resolveOpened;
  });
  const queued: Uint8Array[] = [];
  const emit = (value: unknown) => {
    const frame = new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
    if (stream) stream.enqueue(frame);
    else queued.push(frame);
  };

  const driver = new OpenCodeServerDriver({
    model: options?.model ?? "openrouter/controlled-model",
    runtimeDirectory: join(root, "runtime"),
    command,
    environment: {
      PATH: process.env.PATH,
      OPENROUTER_API_KEY: "controlled-fixture-key",
      ...options?.environment,
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              for (const frame of queued.splice(0)) controller.enqueue(frame);
              streamOpened();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.pathname.endsWith("/prompt_async")) {
        promptCount += 1;
        const sessionID = decodeURIComponent(url.pathname.split("/")[2]!);
        const currentPrompt = promptCount;
        queueMicrotask(() => {
          onPrompt({ sessionID, promptNumber: currentPrompt, emit });
        });
        return new Response(null, { status: 204 });
      }
      return fetch(input, init);
    },
  });

  const session = await driver.openSession({
    runId: "run-compaction-test",
    normalizedSessionId: "session-compaction-test",
    workingDirectory: root,
  });
  const observed: PrpEvent[] = [];
  const collector = (async () => {
    for await (const event of session.events()) {
      observed.push(event);
      if (
        event.eventType === "turn.completed" ||
        event.eventType === "turn.failed" ||
        event.eventType === "turn.cancelled"
      ) {
        break;
      }
    }
  })();

  try {
    await opened;
    options?.beforeStartTurn?.();
    await session.startTurn({
      message: { role: "user", text: "Did you get access?" },
    });
    if (options?.whileRunning) {
      await options.whileRunning();
    }
    await collector;
    return { events: observed, promptCount };
  } finally {
    vi.useRealTimers();
    try {
      stream?.close();
    } catch {
      // Stream may already be closed.
    }
    await session.close({ reason: "test_complete" });
    await rm(root, { recursive: true, force: true });
  }
}

it("suppresses OpenCode compaction summary assistant messages and emits one context.compacted event", async () => {
  const { events } = await runControlledOpenCodeTurn(({ sessionID, emit }) => {
    // 1. User compaction marker message
    emit({
      type: "message.updated",
      properties: { info: { id: "msg-user-compact-1", sessionID, role: "user" } },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-user-compact-1",
          messageID: "msg-user-compact-1",
          sessionID,
          type: "compaction",
          auto: true,
        },
      },
    });

    // 2. Internal compaction summary assistant message
    emit({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-asst-compact-1",
          parentID: "msg-user-compact-1",
          sessionID,
          role: "assistant",
          summary: true,
          mode: "compaction",
          agent: "compaction",
        },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-compact-reasoning-1",
          messageID: "msg-asst-compact-1",
          sessionID,
          type: "reasoning",
          text: "Summarizing prior steps for compaction.",
          time: { start: 1, end: 2 },
        },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-compact-text-1",
          messageID: "msg-asst-compact-1",
          sessionID,
          type: "text",
          text: "",
          time: { start: 2 },
        },
      },
    });
    emit({
      type: "message.part.delta",
      properties: {
        sessionID,
        messageID: "msg-asst-compact-1",
        partID: "part-compact-text-1",
        field: "text",
        delta: COMPACTION_SUMMARY.slice(0, 40),
      },
    });
    emit({
      type: "message.part.delta",
      properties: {
        sessionID,
        messageID: "msg-asst-compact-1",
        partID: "part-compact-text-1",
        field: "text",
        delta: COMPACTION_SUMMARY.slice(40),
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-compact-text-1",
          messageID: "msg-asst-compact-1",
          sessionID,
          type: "text",
          text: COMPACTION_SUMMARY,
          time: { start: 2, end: 3 },
        },
      },
    });
    emit({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-asst-compact-1",
          parentID: "msg-user-compact-1",
          sessionID,
          role: "assistant",
          summary: true,
          mode: "compaction",
          agent: "compaction",
          finish: "stop",
          time: { created: 1, completed: 3 },
          tokens: { input: 110_000, output: 450 },
          cost: 0.02,
        },
      },
    });
    emit({ type: "session.compacted", properties: { sessionID } });

    // 3. Normal assistant reply after compaction
    emit({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-asst-reply-1",
          sessionID,
          role: "assistant",
          finish: "stop",
          time: { created: 4, completed: 5 },
          tokens: { input: 24_000, output: 120 },
          cost: 0.005,
        },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-reply-1",
          messageID: "msg-asst-reply-1",
          sessionID,
          type: "text",
          text: "No, I have not gained board access yet.",
          time: { start: 4, end: 5 },
        },
      },
    });
    emit({ type: "session.idle", properties: { sessionID } });
  });

  const assistantTextEvents = events.filter(
    (event) =>
      (event.eventType === "item.delta" || event.eventType === "item.completed") &&
      (event.payload.kind === "agentMessage" || event.payload.kind === "reasoning"),
  );
  const leaked = assistantTextEvents.filter((event) => {
    const text = typeof event.payload.text === "string" ? event.payload.text : "";
    return text.includes("Objective") || text.includes("Important Details") || text.includes("Summarizing prior steps");
  });
  expect(leaked).toEqual([]);

  const finalMessages = events.filter(
    (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage",
  );
  expect(finalMessages).toHaveLength(1);
  expect(finalMessages[0]?.payload.text).toBe("No, I have not gained board access yet.");

  const compactions = events.filter((event) => event.eventType === "context.compacted");
  expect(compactions).toHaveLength(1);
  expect(compactions[0]?.payload).toMatchObject({
    schema: "paperclip.context.compacted.v1",
    reason: "provider",
    sameSession: true,
  });

  // Pre-compaction usage from the compaction call is recorded before context.compacted,
  // and post-compaction usage from the reply is recorded after it.
  const usageIndices = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.eventType === "item.completed" && event.payload.kind === "usage");
  const compactionIndex = events.findIndex((event) => event.eventType === "context.compacted");
  expect(usageIndices).toHaveLength(2);
  expect(usageIndices[0]!.index).toBeLessThan(compactionIndex);
  expect(usageIndices[1]!.index).toBeGreaterThan(compactionIndex);
});

it("drops buffered parts when message.part.updated arrives before a compaction message.updated header", async () => {
  const { events } = await runControlledOpenCodeTurn(({ sessionID, emit }) => {
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-early-compact",
          messageID: "msg-early-compact",
          sessionID,
          type: "text",
          text: COMPACTION_SUMMARY,
          time: { start: 1, end: 2 },
        },
      },
    });
    emit({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-early-compact",
          sessionID,
          role: "assistant",
          mode: "compaction",
          finish: "stop",
          time: { created: 1, completed: 2 },
        },
      },
    });
    emit({
      type: "message.part.delta",
      properties: {
        sessionID,
        messageID: "msg-early-compact",
        partID: "part-early-compact",
        field: "text",
        delta: "\nTrailing compaction chunk",
      },
    });
    emit({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-reply-after-early",
          sessionID,
          role: "assistant",
          finish: "stop",
          time: { created: 3, completed: 4 },
        },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-reply-after-early",
          messageID: "msg-reply-after-early",
          sessionID,
          type: "text",
          text: "Actual answer after early compaction.",
          time: { start: 3, end: 4 },
        },
      },
    });
    emit({ type: "session.idle", properties: { sessionID } });
  });

  const allAssistantText = events
    .filter(
      (event) =>
        (event.eventType === "item.delta" || event.eventType === "item.completed") &&
        event.payload.kind === "agentMessage",
    )
    .map((event) => String(event.payload.text ?? ""));
  expect(allAssistantText.join("")).toBe("Actual answer after early compaction.Actual answer after early compaction.");
  expect(events.filter((event) => event.eventType === "context.compacted")).toHaveLength(1);
});

it("records two distinct context.compacted events across repeated compactions without leaking either summary", async () => {
  const { events } = await runControlledOpenCodeTurn(({ sessionID, emit }) => {
    for (const index of [1, 2]) {
      emit({
        type: "message.updated",
        properties: {
          info: {
            id: `msg-compact-${index}`,
            parentID: `msg-user-compact-${index}`,
            sessionID,
            role: "assistant",
            agent: "compaction",
          },
        },
      });
      emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: `part-compact-${index}`,
            messageID: `msg-compact-${index}`,
            sessionID,
            type: "text",
            text: `${COMPACTION_SUMMARY}\n# Pass ${index}`,
            time: { start: index * 10, end: index * 10 + 1 },
          },
        },
      });
      emit({
        type: "message.updated",
        properties: {
          info: {
            id: `msg-compact-${index}`,
            parentID: `msg-user-compact-${index}`,
            sessionID,
            role: "assistant",
            agent: "compaction",
            finish: "stop",
            time: { created: index * 10, completed: index * 10 + 1 },
          },
        },
      });
      emit({ type: "session.compacted", properties: { sessionID } });
    }
    emit({
      type: "message.updated",
      properties: {
        info: { id: "msg-final", sessionID, role: "assistant", finish: "stop", time: { created: 30, completed: 31 } },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-final",
          messageID: "msg-final",
          sessionID,
          type: "text",
          text: "Finished after two compactions.",
          time: { start: 30, end: 31 },
        },
      },
    });
    emit({ type: "session.idle", properties: { sessionID } });
  });

  const compactions = events.filter((event) => event.eventType === "context.compacted");
  expect(compactions).toHaveLength(2);
  expect(compactions[0]?.payload.compactionId).not.toBe(compactions[1]?.payload.compactionId);
  expect(
    events.some(
      (event) =>
        (event.eventType === "item.delta" || event.eventType === "item.completed") &&
        typeof event.payload.text === "string" &&
        event.payload.text.includes("Important Details"),
    ),
  ).toBe(false);
});

it("does not treat a compaction summary as a final reply when OpenCode becomes idle right after compaction", async () => {
  const { events, promptCount } = await runControlledOpenCodeTurn(({ sessionID, promptNumber, emit }) => {
    if (promptNumber === 1) {
      emit({
        type: "message.updated",
        properties: {
          info: {
            id: "msg-only-compact",
            sessionID,
            role: "assistant",
            summary: true,
            mode: "compaction",
            finish: "stop",
            time: { created: 1, completed: 2 },
          },
        },
      });
      emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-only-compact",
            messageID: "msg-only-compact",
            sessionID,
            type: "text",
            text: COMPACTION_SUMMARY,
            time: { start: 1, end: 2 },
          },
        },
      });
      emit({ type: "session.idle", properties: { sessionID } });
      return;
    }
    emit({
      type: "message.updated",
      properties: {
        info: { id: "msg-recovered-reply", sessionID, role: "assistant", finish: "stop", time: { created: 3, completed: 4 } },
      },
    });
    emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-recovered-reply",
          messageID: "msg-recovered-reply",
          sessionID,
          type: "text",
          text: "Recovered final answer.",
          time: { start: 3, end: 4 },
        },
      },
    });
    emit({ type: "session.idle", properties: { sessionID } });
  });

  expect(promptCount).toBe(2);
  const finalMessages = events.filter(
    (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage",
  );
  expect(finalMessages).toHaveLength(1);
  expect(finalMessages[0]?.payload.text).toBe("Recovered final answer.");
});

it("keeps empty-response recovery alive across a slow compaction triggered by the correction prompt", async () => {
  let slowCompactionTimer: ReturnType<typeof setTimeout> | undefined;
  let compactionStarted!: () => void;
  const compactionStartedPromise = new Promise<void>((resolveStarted) => {
    compactionStarted = resolveStarted;
  });
  try {
    const { events, promptCount } = await runControlledOpenCodeTurn(
      ({ sessionID, promptNumber, emit }) => {
        if (promptNumber === 1) {
          emit({
            type: "message.updated",
            properties: {
              info: { id: "msg-empty-1", sessionID, role: "assistant", finish: "stop", time: { created: 1, completed: 2 } },
            },
          });
          emit({ type: "session.idle", properties: { sessionID } });
          return;
        }
        // Correction prompt triggers a compaction lasting > 20s before the final reply starts.
        emit({
          type: "message.updated",
          properties: {
            info: {
              id: "msg-recovery-compact",
              parentID: "msg-user-recovery-compact",
              sessionID,
              role: "assistant",
              summary: true,
              mode: "compaction",
              agent: "compaction",
            },
          },
        });
        emit({
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-recovery-compact",
              messageID: "msg-recovery-compact",
              sessionID,
              type: "text",
              text: COMPACTION_SUMMARY,
              time: { start: 3 },
            },
          },
        });
        compactionStarted();
        slowCompactionTimer = setTimeout(() => {
          emit({
            type: "message.updated",
            properties: {
              info: {
                id: "msg-recovery-compact",
                parentID: "msg-user-recovery-compact",
                sessionID,
                role: "assistant",
                summary: true,
                mode: "compaction",
                agent: "compaction",
                finish: "stop",
                time: { created: 3, completed: 25 },
              },
            },
          });
          emit({ type: "session.compacted", properties: { sessionID } });
          emit({
            type: "message.updated",
            properties: {
              info: { id: "msg-recovery-answer", sessionID, role: "assistant", finish: "stop", time: { created: 26, completed: 27 } },
            },
          });
          emit({
            type: "message.part.updated",
            properties: {
              part: {
                id: "part-recovery-answer",
                messageID: "msg-recovery-answer",
                sessionID,
                type: "text",
                text: "Answer after slow compaction during recovery.",
                time: { start: 26, end: 27 },
              },
            },
          });
          emit({ type: "session.idle", properties: { sessionID } });
        }, 25_000);
      },
      {
        beforeStartTurn: () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        },
        whileRunning: async () => {
          await compactionStartedPromise;
          // Advance past the 20s empty-response ack timer while compaction is running.
          await vi.advanceTimersByTimeAsync(25_500);
        },
      },
    );

    expect(promptCount).toBe(2);
    expect(events.some((event) => event.eventType === "turn.failed")).toBe(false);
    expect(events.some((event) => event.eventType === "turn.completed")).toBe(true);
    const finalMessages = events.filter(
      (event) => event.eventType === "item.completed" && event.payload.kind === "agentMessage",
    );
    expect(finalMessages).toHaveLength(1);
    expect(finalMessages[0]?.payload.text).toBe("Answer after slow compaction during recovery.");
    expect(events.filter((event) => event.eventType === "context.compacted")).toHaveLength(1);
  } finally {
    if (slowCompactionTimer) clearTimeout(slowCompactionTimer);
    vi.useRealTimers();
  }
});

it("emits usage.context occupancy from OpenCode message tokens and configured context window", async () => {
  const { events } = await runControlledOpenCodeTurn(
    ({ emit, sessionID }) => {
      emit({
        type: "session.created",
        properties: {
          info: {
            id: `${sessionID}-child`,
            parentID: sessionID,
          },
        },
      });
      emit({
        type: "message.updated",
        properties: {
          info: {
            id: "msg-ctx-child-1",
            sessionID: `${sessionID}-child`,
            role: "assistant",
            finish: "stop",
            time: { created: 1, completed: 2 },
            tokens: { input: 4_000, output: 200, cache: { read: 1_000, write: 0 } },
            cost: 0.002,
          },
        },
      });
      emit({
        type: "message.updated",
        properties: {
          info: {
            id: "msg-ctx-1",
            sessionID,
            role: "assistant",
            finish: "stop",
            time: { created: 1, completed: 2 },
            tokens: { input: 20_532, output: 1_200, reasoning: 400, cache: { read: 36_352, write: 128 } },
            cost: 0.01,
          },
        },
      });
      emit({
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-ctx-1",
            messageID: "msg-ctx-1",
            sessionID,
            type: "text",
            text: "Done.",
            time: { start: 1, end: 2 },
          },
        },
      });
      emit({ type: "session.idle", properties: { sessionID } });
    },
    {
      model: "paperclip/boundless/deepseek-v4.1-flash-1214-abliterated",
      environment: {
        PAPERCLIP_AI_PROVIDER_URL: "https://api.inference.boundless.network/v1",
        PAPERCLIP_AI_PROVIDER_KEY: "fixture-key",
        PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "1048576",
      },
    },
  );
  const usageEvents = events.filter(
    (event) => event.eventType === "item.completed" && event.payload.kind === "usage",
  );
  const childUsage = usageEvents.find((event) => event.payload.usageMessageId === "msg-ctx-child-1");
  expect(childUsage?.payload.usage).toMatchObject({ input: 4_000, output: 200 });
  expect((childUsage?.payload.usage as Record<string, unknown> | undefined)?.context).toBeUndefined();
  const mainUsage = usageEvents.find((event) => event.payload.usageMessageId === "msg-ctx-1");
  expect(mainUsage?.payload.usage).toMatchObject({
    context: {
      usedTokens: 20_532 + 36_352 + 128,
      windowTokens: 1_048_576,
    },
  });
});
