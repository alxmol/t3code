import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type {
  AcpAdapterFlavor,
  AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as AcpErrors from "effect-acp/errors";

const isDroidForm = Schema.is(
  Schema.Struct({
    properties: Schema.Record(Schema.String, Schema.Unknown),
    required: Schema.Array(Schema.String),
  }),
);
const isDroidQuestion = Schema.is(
  Schema.Struct({
    type: Schema.Literal("string"),
    title: TrimmedNonEmptyString,
    description: TrimmedNonEmptyString,
    oneOf: Schema.Array(
      Schema.Struct({
        const: Schema.String.check(Schema.isPattern(/^(?:option_\d+|other)$/)),
        title: TrimmedNonEmptyString,
      }),
    ),
  }),
);
const isDroidCompanion = Schema.is(Schema.Struct({ type: Schema.Literal("string") }));

// Droid pairs each choice with an optional *_other field. The client already
// offers custom answers, so hide the companion and restore it in the response.
export const extractDroidElicitationForm: NonNullable<
  AcpAdapterFlavor["extractElicitationForm"]
> = (request) => {
  if (request.mode !== "form" || !isDroidForm(request.requestedSchema)) return undefined;
  const { properties, required } = request.requestedSchema;
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  for (const [id, field] of Object.entries(properties)) {
    if (!/^question_[1-9]\d*$/.test(id)) continue;
    if (!isDroidQuestion(field) || !isDroidCompanion(properties[`${id}_other`])) return undefined;
    const options = field.oneOf
      .filter((option) => option.const !== "other")
      .map((option) => ({ label: option.title, description: option.title, value: option.const }));
    if (options.length === 0 || !field.oneOf.some((option) => option.const === "other")) {
      return undefined;
    }
    questions.push({ id, header: field.title, question: field.description, options });
  }
  // Recognize only complete forms; leave every other schema to the ACP fallback.
  const requiredIds = new Set(required);
  if (
    questions.length === 0 ||
    Object.keys(properties).length !== questions.length * 2 ||
    requiredIds.size !== questions.length ||
    questions.some((question) => !requiredIds.has(question.id))
  ) {
    return undefined;
  }
  return {
    questions,
    respond: (answers) => {
      const entries: Array<[string, string]> = [];
      for (const question of questions) {
        const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
        if (!Predicate.isString(answer) || answer.trim().length === 0) return { action: "cancel" };
        if (question.options.some((option) => option.value === answer)) {
          entries.push([question.id, answer]);
        } else {
          // Intake appends server attachment references to the selected choice ID.
          const attachmentStart = answer.indexOf("\n\n");
          const selectedOption = question.options.find(
            (option) =>
              option.value === answer.slice(0, attachmentStart) &&
              /^\n\nAttached (?:image|file) "(?:\\.|[^"\\\r\n])*": "/.test(
                answer.slice(attachmentStart),
              ),
          );
          const text = selectedOption
            ? `${selectedOption.label}${answer.slice(attachmentStart)}`
            : answer;
          entries.push([question.id, "other"], [`${question.id}_other`, text]);
        }
      }
      return { action: "accept", content: Object.fromEntries(entries) };
    },
  };
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Local installs launch the `droid` binary directly with no registry id. */
const DROID_REASONING_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Maximum",
};

/** A model's reasoning levels from Droid's `_meta.factory`, in the `_meta` shape Grok uses. */
export function droidModelReasoningMeta(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const factory = meta?.factory;
  if (!Predicate.isReadonlyObject(factory) || !Array.isArray(factory.supportedReasoningEfforts)) {
    return undefined;
  }
  return {
    reasoningEfforts: factory.supportedReasoningEfforts.flatMap((value: unknown) =>
      typeof value === "string" ? [{ value, label: DROID_REASONING_LABELS[value] ?? value }] : [],
    ),
    reasoningEffort: factory.defaultReasoningEffort,
  };
}

export function isDroidAgent(settings: {
  readonly source: string;
  readonly agentId: string;
  readonly commandPath: string;
}): boolean {
  return settings.source === "local"
    ? /^droid(\.exe|\.cmd)?$/i.test(settings.commandPath.split(/[\\/]/).pop() ?? "")
    : settings.agentId === "factory-droid";
}

/**
 * Droid reports no allowance over ACP. "unsupported" keeps the entry out of the usage rows and
 * out of the failed-reading notices, so only the link to Factory's own page shows.
 */
export const droidUsageLimits = (checkedAt: string): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [],
  unavailable: {
    reason: "unsupported",
    message: "Droid does not report its usage to T3 Code. Factory's website shows it.",
  },
  externalUsage: { label: "Droid usage", url: "https://app.factory.ai/settings/usage" },
});

// Droid reports zero tokens before a session's first reply and after a command Claude Code answers itself.
export const isDroidEmptyUsageUpdate: NonNullable<AcpAdapterFlavor["ignoreSessionUpdate"]> = (
  notification,
) => notification.update.sessionUpdate === "usage_update" && notification.update.used === 0;

export const isDroidPlanModeId = (modeId: string) => modeId === "spec";

// Droid 1.7 leaves Spec mode through an ExitSpecMode permission request that carries the spec.
export const droidSpecMarkdown: NonNullable<
  AcpAdapterFlavor["proposedPlanFromPermissionRequest"]
> = (request) => {
  const input = record(request.toolCall.rawInput);
  if (request.toolCall.kind !== "switch_mode" || typeof input?.plan !== "string") return undefined;
  const plan = input.plan.trim();
  if (plan.length === 0) return undefined;
  const title = typeof input.title === "string" ? input.title.trim() : "";
  return title.length > 0 && !plan.startsWith("#") ? `# ${title}\n\n${plan}` : plan;
};

// A spec is the user's to approve. Plan mode keeps it as a plan to implement in a later turn.
export const droidPermissionDisposition: NonNullable<AcpAdapterFlavor["permissionDisposition"]> = (
  policy,
  request,
) =>
  droidSpecMarkdown(request) === undefined
    ? acpPermissionDisposition(policy, request)
    : policy.interactionMode === "plan"
      ? "deny"
      : "ask";

// T3 answers with the first option of a kind, so each choice carries that option's own name:
// Droid's "always" raises its autonomy level, which "Always allow this session" does not say.
export const droidApprovalOptions: NonNullable<AcpAdapterFlavor["approvalOptions"]> = (request) =>
  (
    [
      ["reject_once", "decline"],
      ["allow_always", "acceptForSession"],
      ["allow_once", "accept"],
    ] as const
  ).flatMap(([kind, decision]) => {
    const label = request.options.find((option) => option.kind === kind)?.name.trim();
    return label ? [{ decision, label }] : [];
  });
/**
 * Droid moves a session to its overage model when Standard usage is used up, and back when it
 * resets. Its own app says so in a notice that never reaches ACP; the model option does.
 */
export const droidOwnModelChangeNotice: NonNullable<AcpAdapterFlavor["ownModelChangeNotice"]> = ({
  from,
  to,
  restored,
}) =>
  restored
    ? {
        severity: "info",
        title: `Droid switched this session back to ${to}`,
        description: `It had moved to ${from} by itself.`,
      }
    : {
        severity: "warning",
        title: `Droid switched this session to ${to}`,
        description: `It was on ${from}. Droid changes the model by itself when your Standard usage is used up, and switches back when that resets. Its own app shows your limits under /limits.`,
      };

// An approved spec moves Droid to another autonomy level while the thread still selects Spec.
// Only Spec returns: a level Droid raised for an "always allow" answer is the user's own choice.
export const droidLeftSpec: NonNullable<AcpAdapterFlavor["leftSelectedOption"]> = (
  configOptions,
  selection,
) =>
  selection.options?.some((option) => option.id === "autonomy_level" && option.value === "spec") ===
    true &&
  configOptions.some(
    (option) =>
      option.id === "autonomy_level" && option.type === "select" && option.currentValue !== "spec",
  );

// A Task is a card with a prompt and a result; a delegated child is a thread the user can open.
export const DROID_ORCHESTRATION_INSTRUCTIONS = `Factory Droid subagents: start every subagent with \`delegate_task\`, including one on your own provider and model, so each gets its own T3 thread. This replaces the native-tool rule above. Unless the user names a provider or model, pass no \`target.providerInstanceId\` and no \`target.model\`: the subagent then runs on yours. Your model may carry another provider's name; it is still yours. Use your \`Task\` tool only when the user names it or asks for one of your droids by name.`;

const decodeTaskInput = Schema.decodeUnknownOption(
  Schema.Struct({ prompt: Schema.String, description: Schema.optionalKey(Schema.String) }),
);

// Droid reports a Task's child session id but sends none of that session's updates.
export function extractDroidSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  if (tool.data.name !== "Task") return undefined;
  const input = decodeTaskInput(tool.data.rawInput);
  if (Option.isNone(input)) return undefined;
  const output = record(tool.data.rawOutput)?.text;
  // Droid 1.10 marks a running Task's call completed as the prompt ends; its result follows later.
  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status === "completed" && output !== "Running in background"
        ? "completed"
        : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: input.value.prompt,
    title: input.value.description ?? null,
    model: null,
    status,
    result: status !== "running" && typeof output === "string" ? output : null,
  };
}

const DROID_EXIT_CODE = /\n*\[Process exited with code (-?\d+)\]\s*$/;

function directoryName(value: unknown): string | undefined {
  return typeof value === "string"
    ? value.split(/[\\/]/u).findLast((part) => part.length > 0 && part !== ".")
    : undefined;
}

/**
 * Droid titles a call once, and its later updates carry only output, which the shared
 * summary reduces to "Tool". Its tool names and MCP origin are in `name` and `_meta.factory`.
 */
export function normalizeDroidToolCall(tool: AcpToolCallState): AcpToolCallState {
  const data = tool.data;
  const meta = record(data.meta);
  const factory = record(meta?.factory);
  if (typeof factory?.server === "string" && typeof factory.tool === "string") {
    return meta?.serverId === factory.server && meta.toolName === factory.tool
      ? tool
      : {
          ...tool,
          data: { ...data, meta: { ...meta, serverId: factory.server, toolName: factory.tool } },
        };
  }
  const input = record(data.rawInput);
  const droidTitle = typeof data.title === "string" ? data.title : undefined;
  const title = tool.title === undefined || tool.title === "Tool" ? droidTitle : tool.title;
  switch (data.name) {
    case "Execute": {
      const { title: _summary, ...command } = tool;
      const exit = typeof data.rawOutput === "string" ? DROID_EXIT_CODE.exec(data.rawOutput) : null;
      return exit === null
        ? command
        : {
            ...command,
            data: {
              ...data,
              rawOutput: {
                output: (data.rawOutput as string).slice(0, exit.index),
                exitCode: Number(exit[1]),
              },
            },
          };
    }
    case "Glob": {
      const patterns = Array.isArray(input?.patterns) ? input.patterns.join(", ") : input?.patterns;
      const folder = directoryName(input?.folder);
      return typeof patterns === "string" && patterns.length > 0
        ? {
            ...tool,
            title: `Searched files ${patterns}${folder === undefined ? "" : ` in ${folder}`}`,
          }
        : { ...tool, ...(title === undefined ? {} : { title }) };
    }
    case "LS":
      return {
        ...tool,
        kind: "search",
        title: `Listed ${directoryName(input?.directory_path) ?? "directory"}`,
      };
    case "ToolSearch": {
      // Its "search" kind titles the row as a file search; Droid's own title names the tools.
      const toolSearchTitle = droidTitle ?? title;
      return {
        ...tool,
        kind: "other",
        ...(toolSearchTitle === undefined ? {} : { title: toolSearchTitle }),
      };
    }
    default:
      return title === undefined || title === tool.title ? tool : { ...tool, title };
  }
}

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const decodeUpstreamError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
);

// Droid 1.7 gives up on a rate-limited model with -32603 and the upstream reply inside its message.
export function droidPromptFailure(cause: unknown) {
  if (!isAcpRequestError(cause)) return makeProviderFailure({ cause, class: "provider_error" });
  const body = cause.errorMessage.indexOf("{");
  const upstream = body < 0 ? Option.none() : decodeUpstreamError(cause.errorMessage.slice(body));
  return makeProviderFailure({
    cause,
    message: Option.isSome(upstream) ? upstream.value.error.message : cause.errorMessage,
    code: String(cause.code),
    class: record(cause.data)?.reason === "model_rate_limited" ? "usage_limit" : "provider_error",
  });
}
