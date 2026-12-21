import { Storage } from "nsh";

export async function readStored(key: string): Promise<string | null> {
  return Storage.getItem(key);
}

export async function storedKeys(): Promise<string[]> {
  return Storage.keys();
}
