/*
 * What a `SKILL.md` says of its skill, and what the skill is then called.
 *
 * Pure frontmatter parsing, folder name sanitization, Unicode fallback, and
 * invalid name rejection live in Blood (`native/core/machine_library_skills.blood`).
 */
import {
  skillAsFolderName,
  skillIdentityOf,
  skillReadFrontMatter,
} from "@yuki/native";

export interface Identity {
  /** The skill's name: its folder's name wherever it is placed. */
  name: string;
  description: string;
  frontmatter: "ok" | "unreadable";
}

/** What the front matter gave, for the keys a skill is read by. */
interface FrontMatter {
  readable: boolean;
  name: string | undefined;
  description: string | undefined;
}

export function readFrontMatter(text: string): FrontMatter {
  return skillReadFrontMatter(text);
}

/** A name as a folder's name: every character a folder's name does not take here is a `-`. */
export const asFolderName = (name: string): string => skillAsFolderName(name);

/**
 * What a skill is called and says of itself, from its `SKILL.md` and its folder's name.
 */
export function identityOf(text: string, folder: string): Identity | undefined {
  return skillIdentityOf(text, folder);
}
