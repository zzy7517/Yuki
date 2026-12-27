import { WireError } from "@yuki/client-transport";
import { uiText } from "../i18n";

const REFUSAL_MESSAGES = {
  prompt_slug_invalid: "promptErrorSlugInvalid",
  prompt_name_invalid: "promptErrorNameInvalid",
  prompt_description_invalid: "promptErrorDescriptionInvalid",
  prompt_body_invalid: "promptErrorBodyInvalid",
  prompt_body_too_large: "promptErrorBodyTooLarge",
  prompt_scope_invalid: "promptErrorScopeInvalid",
  prompt_not_found: "promptErrorNotFound",
} as const;

export type PromptRefusalCode =
  | "prompt_slug_conflict"
  | keyof typeof REFUSAL_MESSAGES;

export function promptRefusalCode(
  problem: unknown,
): PromptRefusalCode | undefined {
  const code = problem instanceof WireError ? problem.problem?.code : undefined;
  if (
    code === "prompt_slug_conflict" ||
    (code !== undefined && code !== "" && code in REFUSAL_MESSAGES)
  ) {
    return code as PromptRefusalCode;
  }
  return undefined;
}

export function promptRefusalText(problem: unknown): string | undefined {
  const code = promptRefusalCode(problem);
  if (code === undefined) {
    return undefined;
  }
  if (code === "prompt_slug_conflict") {
    const slug =
      problem instanceof WireError ? problem.problem?.params?.slug : undefined;
    return typeof slug === "string" && slug !== ""
      ? uiText("promptErrorSlugConflict", { slug })
      : uiText("promptErrorSlugConflictGeneric");
  }
  return uiText(REFUSAL_MESSAGES[code]);
}
