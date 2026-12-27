import { isRecord, parseJson } from "@yuki/json";

/** Both review plugins accept a JSON object surrounded by prose or a fenced code block. */
export function extractJsonObject(
  text: string,
): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  try {
    const parsed = parseJson(candidate.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
