// What the TWS chat asks of Pi besides prompts, and what it needs to know
// about the session: the commands /tws-tree, /tws-fork and /tws-label take
// one JSON object (TWS types them into the editor while Pi is idle), and the
// session view lists model, thinking level, context and the models to switch
// to.

export type TreeAction = {
  kind: "navigate";
  entry: string;
  summarize?: boolean;
  instructions?: string;
  label?: string;
  prompt?: string;
};
export type ForkAction = { kind: "fork"; entry: string; at?: boolean };
export type LabelAction = { kind: "label"; entry: string; label?: string };
export type ChatAction = TreeAction | ForkAction | LabelAction;

const ENTRY = /^[A-Za-z0-9_-]{1,128}$/;

/** Parse the argument of a /tws-* command; an Error names what is wrong. */
export function parseChatAction(args: string, kind: ChatAction["kind"]): ChatAction | Error {
  let value: unknown;
  try {
    value = JSON.parse(args.trim());
  } catch {
    return new Error("expects one JSON object");
  }
  if (typeof value !== "object" || value === null) {
    return new Error("expects one JSON object");
  }
  const v = value as Record<string, unknown>;
  if (v.kind !== kind) {
    return new Error(`expects kind "${kind}"`);
  }
  if (typeof v.entry !== "string" || !ENTRY.test(v.entry)) {
    return new Error("invalid entry ID");
  }
  const text = (key: string, max: number): string | undefined | Error => {
    const t = v[key];
    if (t === undefined || t === null) {
      return undefined;
    }
    return typeof t === "string" && t.length <= max ? t : new Error(`invalid ${key}`);
  };
  switch (kind) {
    case "navigate": {
      const instructions = text("instructions", 4096);
      const label = text("label", 120);
      const prompt = text("prompt", 48 * 1024);
      for (const t of [instructions, label, prompt]) {
        if (t instanceof Error) {
          return t;
        }
      }
      return {
        kind,
        entry: v.entry,
        summarize: v.summarize === true,
        instructions: instructions as string | undefined,
        label: (label as string | undefined)?.trim() || undefined,
        prompt: (prompt as string | undefined)?.trim() ? (prompt as string) : undefined,
      };
    }
    case "fork":
      return { kind, entry: v.entry, at: v.at === true };
    case "label": {
      const label = text("label", 120);
      if (label instanceof Error) {
        return label;
      }
      return { kind, entry: v.entry, label: label?.trim() || undefined };
    }
  }
}

type ModelLike = {
  provider?: string;
  id?: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Readonly<Partial<Record<string, string | null>>>;
};

export type SessionView = {
  schema: 1;
  session_id: string;
  model: string | null;
  thinking: string | null;
  /** The thinking levels the current model takes; null when it does not reason. */
  levels: string[] | null;
  context_tokens: number | null;
  context_window: number | null;
  models: Array<{ id: string; name: string | null; context_window: number | null; reasoning: boolean; scoped: boolean }>;
};

// Enough for a gateway's whole catalogue; TWS's picker searches the rest of the way.
const MAX_MODELS = 400;

/**
 * The available model a `provider/id` reference names, as `/tws-model` takes
 * it; the id may hold slashes. Exact match only: TWS sends what the session
 * view listed, and a near miss must not pick another model.
 */
export function findModel<M extends ModelLike>(ref: string, available: readonly M[]): M | undefined {
  const wanted = ref.trim();
  if (wanted === "") {
    return undefined;
  }
  return available.find((m) => m.provider !== undefined && m.id !== undefined && `${m.provider}/${m.id}` === wanted);
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The levels Pi accepts for a model, by the rule of its own
 * `getSupportedThinkingLevels`, which extensions cannot reach: null in the
 * model's map rules a level out, and xhigh and max need an entry.
 */
function thinkingLevels(model: ModelLike | undefined): string[] | null {
  if (model?.reasoning !== true) {
    return null;
  }
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    return level === "xhigh" || level === "max" ? typeof mapped === "string" : mapped !== null;
  });
}

/** The session view TWS reads for its session info and model picker. */
export function sessionView(input: {
  sessionId: string;
  model: ModelLike | undefined;
  thinking: string | undefined;
  usage: { tokens: number | null; contextWindow: number } | undefined;
  scoped: readonly { model: ModelLike }[];
  available: readonly ModelLike[];
}): SessionView {
  const key = (m: ModelLike) => (m.provider && m.id ? `${m.provider}/${m.id}` : null);
  const scoped = new Set(input.scoped.map((s) => key(s.model)).filter((k): k is string => k !== null));
  const seen = new Set<string>();
  const models: SessionView["models"] = [];
  // Scoped models first, in their order, then every other available one.
  for (const m of [...input.scoped.map((s) => s.model), ...input.available]) {
    const id = key(m);
    if (id === null || seen.has(id) || models.length >= MAX_MODELS) {
      continue;
    }
    seen.add(id);
    models.push({
      id,
      name: m.name ?? null,
      context_window: typeof m.contextWindow === "number" ? m.contextWindow : null,
      reasoning: m.reasoning === true,
      scoped: scoped.has(id),
    });
  }
  return {
    schema: 1,
    session_id: input.sessionId,
    model: input.model ? key(input.model) : null,
    thinking: input.thinking ?? null,
    levels: thinkingLevels(input.model),
    context_tokens: input.usage?.tokens ?? null,
    context_window: input.usage?.contextWindow ?? null,
    models,
  };
}
