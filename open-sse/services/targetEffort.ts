import { MODEL_SPECS } from "@/shared/constants/modelSpecs.ts";

// Normalize only the outbound attempt: translatedBody is shared across fallback targets.
export function normalizeTargetEffort<T extends Record<string, unknown>>(
  body: T,
  model: string
): T {
  const reasoning = body.reasoning;
  const chat = body.reasoning_effort === "minimal";
  const responses =
    reasoning !== null &&
    typeof reasoning === "object" &&
    "effort" in reasoning &&
    reasoning.effort === "minimal";
  if ((!chat && !responses) || typeof model !== "string") return body;
  // Prefix inheritance is unsafe for request parameters on unknown variants.
  const name = model.toLowerCase();
  const id = name.startsWith("openai/") ? name.slice("openai/".length) : name;
  const replacement = MODEL_SPECS[id]?.minimalEffortReplacement;
  if (!replacement) return body;

  return {
    ...body,
    ...(chat && { reasoning_effort: replacement }),
    ...(responses && { reasoning: { ...reasoning, effort: replacement } }),
  };
}
