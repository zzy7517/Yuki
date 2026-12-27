import {
  ARTIFACT_TEMPLATES,
  type ArtifactCapability,
  type ArtifactTemplate,
} from "@yuki/client-contracts";
import { readFile } from "node:fs/promises";
import { Refusal } from "@yuki/host-core/wire";

const starters: Record<ArtifactTemplate, [string, string]> = {
  docs: [
    "Project brief",
    "A working draft of the plan, milestones and decisions.",
  ],
  slides: [
    "Quarterly review",
    "Product highlights and the next steps for the team.",
  ],
  motion: ["Motion studio", "Animate layers with keyframes."],
  design: [
    "Design canvas",
    "Select a layer to edit its content, size and color.",
  ],
  sheets: ["Project budget", ""],
  data: ["Performance dashboard", ""],
  whiteboard: ["Whiteboard", ""],
  "3d": ["3D scene", ""],
};

/** Substitute once so a title cannot inject a placeholder, an element, or a script terminator. */
export async function artifactTemplate(
  type: ArtifactTemplate,
  requestedTitle?: string,
): Promise<{
  title: string;
  html: string;
  capabilities: ArtifactCapability[];
}> {
  if (!ARTIFACT_TEMPLATES.includes(type)) {
    throw new Refusal("bad_args", "Unknown artifact template");
  }
  const [name, description] = starters[type];
  const title = (requestedTitle?.trim() ?? "") || name;
  const raw = await readFile(
    new URL(`./${type}.html`, import.meta.url),
    "utf8",
  );
  const html = raw.replaceAll(
    /\{\{(TITLE|DESC)(_JS)?\}\}/gu,
    (_match, key: string, script?: string) => {
      const text = key === "TITLE" ? title : description;
      return script !== undefined && script !== ""
        ? JSON.stringify(text).replaceAll("<", String.raw`\u003c`)
        : text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
    },
  );
  return { title, html, capabilities: type === "3d" ? [] : ["db"] };
}
