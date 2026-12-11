import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { makeAcpRegistryAdapterV2 } from "@t3tools/provider-acp-registry/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DocumentText from "../../provider/DocumentText.ts";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";

const DROID_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "factory-droid" });
const DRIVER = ProviderDriverKind.make("acpRegistry");

const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const any = "<any>";
const expectRequest = (method: string, params: unknown = any) => ({
  type: "expect_outbound" as const,
  frame: { kind: "request", method, params },
});
const respond = (method: string, result: unknown) => ({
  type: "emit_inbound" as const,
  frame: { kind: "response", method, result },
});
const update = (sessionUpdate: Record<string, unknown>) => ({
  type: "emit_inbound" as const,
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId: "droid-session", update: sessionUpdate },
  },
});

// Factory Droid 1.7.0, trimmed: its modes, and the request that leaves Spec mode.
const DROID_MODES = {
  availableModes: [
    { id: "normal", name: "Auto (Off)" },
    { id: "spec", name: "Spec" },
    { id: "auto-high", name: "Auto (High)" },
  ],
  currentModeId: "auto-high",
};
const autonomyLevel = (currentValue: string) => ({
  configOptions: [
    {
      id: "autonomy_level",
      name: "Autonomy Level",
      category: "mode",
      type: "select",
      currentValue,
      options: DROID_MODES.availableModes.map(({ id, name }) => ({ value: id, name })),
    },
  ],
});
const SET_SPEC = [
  expectRequest("session/set_config_option", {
    sessionId: "droid-session",
    configId: "autonomy_level",
    value: "spec",
  }),
  respond("session/set_config_option", autonomyLevel("spec")),
];
const SPEC_INPUT = { plan: "1. Create spec-ok.txt.\n2. Verify it.", title: "Create spec-ok.txt" };
const SPEC_TOOL = {
  toolCallId: "toolu_spec",
  title: "Approve Spec",
  kind: "switch_mode",
  name: "ExitSpecMode",
  rawInput: SPEC_INPUT,
};
const SPEC_PERMISSION = {
  type: "emit_inbound" as const,
  frame: {
    kind: "request",
    method: "session/request_permission",
    params: {
      sessionId: "droid-session",
      options: [
        { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
        {
          optionId: "proceed_auto_run_low",
          name: "Allow & auto-run (low risk)",
          kind: "allow_always",
        },
        { optionId: "cancel", name: "No, keep iterating on spec", kind: "reject_once" },
      ],
      toolCall: SPEC_TOOL,
    },
  },
};
const specDecision = (optionId: string) => ({
  type: "expect_outbound" as const,
  frame: {
    kind: "response",
    method: "session/request_permission",
    result: { outcome: { outcome: "selected", optionId } },
  },
});

// Factory Droid 1.16.0's replies over its own protocol, trimmed.
const SECOND_DROID_LOADED = {
  session: { messages: [], title: "Store code word ZEBRA-41" },
  settings: { modelId: "custom:haiku", reasoningEffort: "medium", autonomyMode: "auto-high" },
  workingState: "idle",
  cwd: "/private/tmp/droidproto/s1",
  tokenUsage: {
    inputTokens: 8,
    outputTokens: 330,
    cacheCreationTokens: 6411,
    cacheReadTokens: 58929,
    thinkingTokens: 132,
    factoryCredits: 625,
  },
  inclusiveTokenUsage: {
    inputTokens: 8,
    outputTokens: 330,
    cacheCreationTokens: 6411,
    cacheReadTokens: 58929,
    thinkingTokens: 132,
    factoryCredits: 625,
  },
  lastCallTokenUsage: { inputTokens: 360, outputTokens: 4, cacheReadTokens: 21438 },
};
const SECOND_DROID_REPLIES: Record<string, unknown> = {
  "droid.get_context_breakdown": {
    modelId: "claude-haiku-5-5",
    modelDisplayName: "Haiku 5.5",
    contextBudget: 600_000,
    usedTokens: 21_908,
    freeTokens: 578_092,
    categories: [{ name: "Messages", colorKey: "messages", tokens: 6_422 }],
  },
  "droid.list_mcp_servers": {
    servers: [
      { name: "context7", source: "user", status: "connected", serverType: "http" },
      { name: "XcodeBuildMCP", source: "user", status: "connecting", serverType: "stdio" },
    ],
    summary: { total: 2, connected: 1, connecting: 1, failed: 0, disabled: 0 },
  },
  "droid.get_background_work": { backgroundWork: 0 },
  "droid.compact_session": { newSessionId: "droid-session", removedCount: 8 },
};
/** Stands in for the second Droid process: answers each method with its recorded reply. */
const secondDroid = (overrides: Record<string, unknown> = {}) => {
  const requests: Array<readonly [string, unknown]> = [];
  const ask: NonNullable<Parameters<typeof makeAcpRegistryAdapterV2>[0]["askDroidSession"]> = (
    _sessionId,
    use,
  ) =>
    use({
      loaded: SECOND_DROID_LOADED,
      request: (method, params) =>
        Effect.sync(() => {
          requests.push([method, params]);
          return { ...SECOND_DROID_REPLIES, ...overrides }[method];
        }),
    });
  return { ask, requests };
};

const openDroidTurn = Effect.fn("DroidAcpAdapterV2Test.openDroidTurn")(function* (input: {
  readonly scenario: string;
  readonly interactionMode: "default" | "plan";
  /** The Autonomy Level saved on the thread; Droid opens on Auto (High). */
  readonly autonomyLevel?: string;
  /** The model the thread selects; Droid's session offers no model option unless a test sends one. */
  readonly model?: string;
  /** Config options Droid's new session reports, beside its modes. */
  readonly sessionConfigOptions?: ReadonlyArray<unknown>;
  readonly entries: ReadonlyArray<unknown>;
  readonly replayGate?: ReturnType<typeof makeProviderReplayGate>;
  readonly onContinuationOffered?: Effect.Effect<void>;
  readonly message?: { readonly messageText: string };
  readonly askDroidSession?: Parameters<typeof makeAcpRegistryAdapterV2>[0]["askDroidSession"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-droid-acp-" });
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: DRIVER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: input.scenario,
      entries: [
        expectRequest("initialize"),
        respond("initialize", { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
        expectRequest("session/new"),
        respond("session/new", {
          sessionId: "droid-session",
          modes: DROID_MODES,
          ...(input.autonomyLevel === undefined ? {} : autonomyLevel("auto-high")),
          ...(input.sessionConfigOptions === undefined
            ? {}
            : { configOptions: input.sessionConfigOptions }),
        }),
        ...input.entries,
        { type: "runtime_exit", status: "success" },
      ],
    } as Parameters<typeof decodeAcpReplayTranscript>[0],
    DRIVER,
  );
  const instanceId = ProviderInstanceId.make(`droid-${input.scenario}`);
  const adapter = yield* makeAcpRegistryAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    settings: DROID_SETTINGS,
    environment: {},
    ...(input.onContinuationOffered === undefined
      ? {}
      : { continuationRequests: { offer: () => input.onContinuationOffered! } }),
    ...(input.askDroidSession === undefined ? {} : { askDroidSession: input.askDroidSession }),
    makeRuntime: makeAcpReplayRuntime({
      transcript,
      statusPath: path.join(directory, "status.json"),
      fileSystem,
      scriptPath: yield* path.fromFileUrl(
        new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
      ),
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      ...(input.replayGate === undefined ? {} : { replayGate: input.replayGate }),
    }),
  }).pipe(
    Effect.provideService(
      AcpRegistryCatalog,
      AcpRegistryCatalog.of({
        search: () => Effect.die("runtime is injected"),
        prepare: () => Effect.die("runtime is injected"),
        refreshIndex: () => Effect.die("runtime is injected"),
        invalidateIndex: () => Effect.die("runtime is injected"),
        inspect: () => Effect.die("runtime is injected"),
        uninstallManagedBinary: () => Effect.die("runtime is injected"),
        resolve: () => Effect.die("runtime is injected"),
      }),
    ),
  );
  const threadId = ThreadId.make(`droid-${input.scenario}-thread`);
  const modelSelection = {
    instanceId,
    model: input.model ?? "default",
    ...(input.autonomyLevel === undefined
      ? {}
      : { options: [{ id: "autonomy_level", value: input.autonomyLevel }] }),
  };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: input.interactionMode,
    cwd: directory,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    modelSelection,
    runtimePolicy,
    providerSessionId: ProviderSessionId.make(`droid-${input.scenario}-session`),
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = Effect.fnUntraced(function* (
    ordinal: number,
    message?: Pick<
      Parameters<typeof makeTurnInput>[0],
      "messageCreatedBy" | "messageCreationSource" | "messageText"
    >,
  ) {
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        modelSelection,
        ordinal,
        now: yield* DateTime.now,
        ...message,
      }),
    );
  });
  yield* startTurn(1, input.message);
  return { runtime, startTurn };
});

describe("Droid over ACP", () => {
  it.live("asks before leaving Spec mode, even with full access, and shows the spec", () =>
    Effect.gen(function* () {
      const { runtime, startTurn } = yield* openDroidTurn({
        scenario: "spec-approval",
        interactionMode: "default",
        autonomyLevel: "spec",
        entries: [
          ...SET_SPEC,
          expectRequest("session/prompt"),
          update({ sessionUpdate: "tool_call", status: "pending", ...SPEC_TOOL }),
          SPEC_PERMISSION,
          specDecision("proceed_once"),
          // An approved spec moves Droid out of Spec, to the level its option names.
          update({ sessionUpdate: "config_option_update", ...autonomyLevel("normal") }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "toolu_spec",
            name: "ExitSpecMode",
            status: "completed",
          }),
          respond("session/prompt", { stopReason: "end_turn" }),
          ...SET_SPEC,
          expectRequest("session/prompt"),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const untilApproval = yield* runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
        Stream.runCollect,
      );
      const items = untilApproval.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const plan = items.find((item) => item.type === "proposed_plan");
      assert.equal(
        plan?.type === "proposed_plan" ? plan.markdown : undefined,
        "# Create spec-ok.txt\n\n1. Create spec-ok.txt.\n2. Verify it.",
      );
      const approval = items.at(-1);
      if (approval?.type !== "approval_request") return yield* Effect.die("Expected an approval");
      yield* runtime.respondToRuntimeRequest({ requestId: approval.requestId, decision: "accept" });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(Option.getOrThrow(terminal).status, "completed");

      // The thread still selects Spec, so the next turn starts in it again.
      yield* startTurn(2);
      const next = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(Option.getOrThrow(next).status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("uses Spec mode for a plan turn and keeps the spec for a later turn", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openDroidTurn({
        scenario: "spec-plan-mode",
        interactionMode: "plan",
        entries: [
          expectRequest("session/set_mode", { sessionId: "droid-session", modeId: "spec" }),
          respond("session/set_mode", {}),
          expectRequest("session/prompt"),
          SPEC_PERMISSION,
          specDecision("cancel"),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        events.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "proposed_plan",
        ),
      );
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("answers /context from Droid's own figures without a model call", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openDroidTurn({
        scenario: "context-command",
        interactionMode: "default",
        message: { messageText: "/context" },
        askDroidSession: secondDroid().ask,
        // No session/prompt: the replayed Droid rejects one it does not expect.
        entries: [],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const reply = events
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        )
        .at(-1);
      assert.include(reply, "**Context** · Haiku 5.5 · 21.9k of 600k tokens (3.7%)");
      assert.include(reply, "| Messages | 6.4k | 1.1% |");
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("answers /cost and /status from Droid's own session without a model call", () =>
    Effect.gen(function* () {
      const { runtime, startTurn } = yield* openDroidTurn({
        scenario: "cost-and-status",
        interactionMode: "default",
        message: { messageText: "/cost" },
        askDroidSession: secondDroid().ask,
        entries: [],
      });
      const reply = runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.map((events) =>
          events
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
                ? [event.turnItem.text]
                : [],
            )
            .at(-1),
        ),
      );
      const cost = yield* reply;
      assert.include(cost, "**Cost** · 65.7k tokens · 625 Factory credits");
      assert.include(cost, "| Last model call | 360 | 4 | – | 21.4k | – | – |");
      yield* startTurn(2, { messageText: "/status" });
      const status = yield* reply;
      assert.include(status, "| Model | Haiku 5.5 |");
      assert.include(status, "| Autonomy level | Auto (High) |");
      assert.include(status, "| Session | Store code word ZEBRA-41 · droid-session |");
      assert.include(status, "| MCP servers | 2 in Droid's settings: context7, XcodeBuildMCP |");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("compacts in place through a second Droid, without a prompt", () =>
    Effect.gen(function* () {
      const droid = secondDroid();
      const { runtime } = yield* openDroidTurn({
        scenario: "compact-command",
        interactionMode: "default",
        message: { messageText: "/compact" },
        askDroidSession: droid.ask,
        entries: [],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(droid.requests, [
        ["droid.get_background_work", { sessionId: "droid-session" }],
        ["droid.get_context_breakdown", {}],
        ["droid.compact_session", {}],
        ["droid.get_context_breakdown", {}],
      ]);
      const compactions = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "compaction"
          ? [event.turnItem.status]
          : [],
      );
      assert.deepEqual([compactions[0], compactions.at(-1)], ["running", "completed"]);
      // The meter shows Droid's figure for the compacted conversation, not the old one or none.
      const usage = events
        .flatMap((event) =>
          event.type === "provider_thread.updated" ? [event.providerThread.contextUsage] : [],
        )
        .at(-1);
      assert.deepEqual(usage, { usedTokens: 21_908, maxTokens: 600_000 });
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("does not compact while Droid runs background work", () =>
    Effect.gen(function* () {
      const droid = secondDroid({ "droid.get_background_work": { backgroundWork: 1 } });
      const { runtime } = yield* openDroidTurn({
        scenario: "compact-refused",
        interactionMode: "default",
        message: { messageText: "/compact" },
        askDroidSession: droid.ask,
        entries: [],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(
        droid.requests.map(([method]) => method),
        ["droid.get_background_work"],
      );
      const compaction = events
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(compaction?.status, "failed");
      assert.include(compaction?.summary, "Droid is still running background work");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  // Factory Droid 1.9.0 runs a Task in the background and may answer the prompt before it ends.
  it.live("keeps the turn open for a Task that outlives the prompt", () =>
    Effect.gen(function* () {
      const task = { toolCallId: "call_task_1", name: "Task" };
      const gate = makeProviderReplayGate(["task-result"]);
      const { runtime } = yield* openDroidTurn({
        scenario: "background-task",
        interactionMode: "default",
        replayGate: gate,
        entries: [
          expectRequest("session/prompt"),
          update({
            sessionUpdate: "tool_call",
            ...task,
            title: "Explorer: Reply with PONG",
            kind: "other",
            status: "pending",
            rawInput: {
              subagent_type: "explorer",
              description: "Reply with PONG",
              prompt: "Reply with the single word PONG.",
            },
          }),
          update({
            sessionUpdate: "tool_call_update",
            ...task,
            status: "in_progress",
            rawOutput: { text: "Running in background" },
          }),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "It runs in the background." },
          }),
          // Factory Droid 1.10.0 closes the running call as the prompt ends, before its result.
          update({ sessionUpdate: "tool_call_update", ...task, status: "completed", content: [] }),
          respond("session/prompt", { stopReason: "end_turn" }),
          {
            ...update({
              sessionUpdate: "tool_call_update",
              ...task,
              status: "completed",
              rawOutput: { text: "PONG" },
            }),
            label: "task-result",
          },
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The sub-agent replied: PONG" },
          }),
        ],
      });
      // The prompt has been answered once its text is closed; only then does the result arrive.
      yield* runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed",
        ),
        Stream.runDrain,
      );
      gate.release("task-result");
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const subagent = items.findLast((item) => item.type === "subagent");
      assert.deepEqual(
        subagent?.type === "subagent" ? [subagent.status, subagent.result] : undefined,
        ["completed", "PONG"],
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.type === "assistant_message" && item.text.includes("The sub-agent replied: PONG"),
        ),
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("shows what Droid says about a Task after its turn has closed", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["follow-up"]);
      const offered = yield* Deferred.make<void>();
      const { runtime, startTurn } = yield* openDroidTurn({
        scenario: "background-task-follow-up",
        interactionMode: "default",
        replayGate: gate,
        onContinuationOffered: Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
        entries: [
          expectRequest("session/prompt"),
          update({
            sessionUpdate: "tool_call",
            toolCallId: "call_task_1",
            name: "Task",
            kind: "other",
            status: "in_progress",
            rawInput: { description: "Reply with PONG", prompt: "Reply with PONG." },
          }),
          respond("session/prompt", { stopReason: "end_turn" }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_task_1",
            name: "Task",
            status: "completed",
            rawOutput: { text: "PONG" },
          }),
          {
            ...update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "The sub-agent replied: PONG" },
            }),
            label: "follow-up",
          },
        ],
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal(Option.getOrThrow(terminal).status, "completed");
      gate.release("follow-up");
      yield* Deferred.await(offered);
      yield* startTurn(2, {
        messageCreatedBy: "agent",
        messageCreationSource: "provider",
        messageText: "Background task completed.",
      });
      const continued = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("The sub-agent replied: PONG"),
        ),
      );
      const end = continued.at(-1);
      assert.equal(end?.type === "turn.terminal" ? end.status : undefined, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Droid answers, then adds a line when a background job ends: a second message, back to back.
  it.live("keeps an answer and the line Droid adds after it in one message", () =>
    Effect.gen(function* () {
      const chunk = (messageId: string, text: string) =>
        update({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
        });
      const { runtime } = yield* openDroidTurn({
        scenario: "answer-then-follow-up",
        interactionMode: "default",
        entries: [
          expectRequest("session/prompt"),
          chunk("progress", "I'll look at the demo."),
          update({
            sessionUpdate: "tool_call",
            toolCallId: "call_ls",
            name: "LS",
            kind: "search",
            status: "completed",
          }),
          chunk("answer", "My read: keep "),
          chunk("answer", "the design."),
          update({
            sessionUpdate: "agent_thought_chunk",
            messageId: "thought",
            content: { type: "text", text: "The job has ended." },
          }),
          chunk("follow-up", "\n\nThe demo server "),
          chunk("follow-up", "shut down."),
          chunk("closing", "Nothing else is running."),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const messages = new Map<string, string>();
      const phases = new Map<string, unknown>();
      for (const event of events) {
        if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
          messages.set(event.turnItem.id, event.turnItem.text);
          phases.set(event.turnItem.id, event.turnItem.phase);
        }
      }
      // A run's result is its last message, so a split answer would not reach whoever asked.
      assert.deepEqual(
        [...messages.values()],
        [
          "I'll look at the demo.",
          "My read: keep the design.\n\nThe demo server shut down.\n\nNothing else is running.",
        ],
      );
      // The note before the tool call stays open until the answer starts; it is not an answer.
      assert.deepEqual([...phases.values()], [undefined, undefined]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  // A short answer does not look like more than the note, so only the tool call between them
  // tells the two apart.
  it.live("folds a note written before a tool call away, also before a short answer", () =>
    Effect.gen(function* () {
      const chunk = (messageId: string, text: string) =>
        update({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text },
        });
      const { runtime } = yield* openDroidTurn({
        scenario: "note-before-short-answer",
        interactionMode: "default",
        entries: [
          expectRequest("session/prompt"),
          chunk("progress", "Now I'll run the tests."),
          update({
            sessionUpdate: "tool_call",
            toolCallId: "call_test",
            name: "Execute",
            kind: "execute",
            status: "completed",
          }),
          chunk("answer", "All tests pass."),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const phases = new Map<string, unknown>();
      for (const event of events) {
        if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
          phases.set(event.turnItem.text, event.turnItem.phase);
        }
      }
      assert.deepEqual(
        [...phases],
        [
          ["Now I'll run the tests.", undefined],
          ["All tests pass.", undefined],
        ],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  // Droid 1.20.0: out of Standard usage, it moves the session to another model and says so
  // only in its own app; over ACP the change arrives as a `config_option_update`.
  it.live("says in the thread when Droid moves the session to another model", () =>
    Effect.gen(function* () {
      const modelOption = (currentValue: string) => ({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue,
            options: [
              { value: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
              { value: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
            ],
          },
        ],
      });
      const { runtime } = yield* openDroidTurn({
        scenario: "own-model-change",
        interactionMode: "default",
        model: "gpt-6.2-astra",
        entries: [
          expectRequest("session/prompt"),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Working on it." },
          }),
          update(modelOption("kimi-k3.1-pro")),
          update(modelOption("kimi-k3.1-pro")),
          update(modelOption("gpt-6.2-astra")),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const noticeItems = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem]
          : [],
      );
      const notices = noticeItems.map((item) => item.message);
      assert.equal(notices.length, 2);
      assert.include(notices[0], "Droid switched this session to Kimi K3.1 Pro");
      assert.include(notices[0], "It was on GPT-6.2 Astra.");
      assert.include(notices[1], "Droid switched this session back to GPT-6.2 Astra");
      assert.deepEqual(
        noticeItems.map((item) => item.level),
        ["warning", "info"],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  // The session opens on the model Droid stored; the thread's model is then set by T3, which
  // is the model a later change by Droid is told apart from.
  it.live("names the model T3 set as the one Droid moved the session away from", () =>
    Effect.gen(function* () {
      const modelOption = (currentValue: string) => ({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue,
        options: [
          { value: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
          { value: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
        ],
      });
      const reported = (currentValue: string) =>
        update({
          sessionUpdate: "config_option_update",
          configOptions: [modelOption(currentValue)],
        });
      const { runtime } = yield* openDroidTurn({
        scenario: "own-model-change-after-set",
        interactionMode: "default",
        model: "gpt-6.2-astra",
        sessionConfigOptions: [modelOption("kimi-k3.1-pro")],
        entries: [
          reported("kimi-k3.1-pro"),
          expectRequest("session/set_config_option", {
            sessionId: "droid-session",
            configId: "model",
            value: "gpt-6.2-astra",
          }),
          respond("session/set_config_option", { configOptions: [modelOption("gpt-6.2-astra")] }),
          expectRequest("session/prompt"),
          reported("kimi-k3.1-pro"),
          respond("session/prompt", { stopReason: "end_turn" }),
        ],
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const notices = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem.message]
          : [],
      );
      assert.equal(notices.length, 1);
      assert.include(notices[0], "Droid switched this session to Kimi K3.1 Pro");
      assert.include(notices[0], "It was on GPT-6.2 Astra.");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  it.live("fails a rate-limited turn as a usage limit", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openDroidTurn({
        scenario: "rate-limited",
        interactionMode: "default",
        entries: [
          expectRequest("session/prompt"),
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              error: {
                code: -32603,
                message:
                  'Internal error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"The Claude subscription\'s 5-hour usage limit is reached. It resets Tue, 3:00 PM EST."}}',
                data: { sessionId: "droid-session", reason: "model_rate_limited" },
              },
            },
          },
        ],
      });
      const terminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.class, "usage_limit");
      assert.equal(
        terminal.failure?.message,
        "The Claude subscription's 5-hour usage limit is reached. It resets Tue, 3:00 PM EST.",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});
