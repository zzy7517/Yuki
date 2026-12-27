import { isAttachmentView, type AttachmentView } from "@yuki/client-contracts";
import type {
  DocNode,
  legacyDraftToDoc,
} from "@yuki/client-contracts/composer-doc";
import type { StickyTarget } from "@yuki/client-contracts/composer-target";
import { isList, isRecord, isStringArray, parseJson } from "@yuki/json";
import type { Outgoing } from "./outbox";

/** What a chat keeps between visits: the editor's document, its finished uploads, the outbox. */
export interface Draft {
  /** Local choice for a main chat that does not yet exist. */
  pendingAgentId?: string;
  pendingModel?: { agentId: string; model: string };
  doc: DocNode | null;
  /** Uploaded attachments by block id (the document's attachment blocks name them). */
  uploads: Record<string, AttachmentView>;
  sticky?: StickyTarget;
  outgoing: Outgoing[];
}
type SavedDraft = Partial<Draft> & Parameters<typeof legacyDraftToDoc>[0];

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function validNode(value: unknown): value is DocNode {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    optionalString(value.text) &&
    (value.attrs === undefined || isRecord(value.attrs)) &&
    (value.content === undefined ||
      (isList(value.content) &&
        value.content.every((child) => validNode(child))))
  );
}

function validAttachments(value: unknown): boolean {
  return isList(value) && value.every((file) => isAttachmentView(file));
}

function validOutgoing(value: unknown): value is Outgoing {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.text !== "string" ||
    !validAttachments(value.attachments)
  ) {
    return false;
  }
  const { mentions, waitsFor, artifactRefs, blocks, mode, at } = value;
  return (
    optionalString(value.expectedAgentId) &&
    optionalString(value.failure) &&
    (mode === undefined || mode === "steer" || mode === "queue") &&
    (at === undefined || typeof at === "number") &&
    (mentions === undefined || isStringArray(mentions)) &&
    (waitsFor === undefined || isStringArray(waitsFor)) &&
    (artifactRefs === undefined ||
      (isList(artifactRefs) &&
        artifactRefs.every(
          (ref) =>
            isRecord(ref) &&
            typeof ref.artifactId === "string" &&
            optionalString(ref.title) &&
            (ref.version === undefined || typeof ref.version === "number"),
        ))) &&
    (blocks === undefined ||
      (isList(blocks) &&
        blocks.every(
          (block) =>
            isList(block) &&
            block.length === 2 &&
            block.every((offset) => typeof offset === "number"),
        )))
  );
}

function validDraft(value: unknown): value is SavedDraft {
  if (!isRecord(value)) {
    return false;
  }
  const { doc, uploads, outgoing, prefix, attachments, sticky, pendingModel } =
    value;
  return (
    (doc === undefined ||
      doc === null ||
      (validNode(doc) && doc.type === "doc")) &&
    (uploads === undefined ||
      (isRecord(uploads) &&
        Object.values(uploads).every((file) => isAttachmentView(file)))) &&
    (outgoing === undefined ||
      (isList(outgoing) &&
        outgoing.every((message) => validOutgoing(message)))) &&
    (sticky === undefined || sticky === "everyone" || isStringArray(sticky)) &&
    optionalString(value.pendingAgentId) &&
    (pendingModel === undefined ||
      (isRecord(pendingModel) &&
        typeof pendingModel.agentId === "string" &&
        typeof pendingModel.model === "string")) &&
    optionalString(value.text) &&
    (prefix === undefined || isList(prefix)) &&
    (attachments === undefined || validAttachments(attachments))
  );
}

/** Missing optional fields belong to older versions. Bad storage must stay intact for retry. */
export function parseDraft(raw: string): SavedDraft {
  const saved = parseJson(raw);
  if (!validDraft(saved)) {
    throw new TypeError("Unreadable composer draft");
  }
  return saved;
}
