/** Validate the wire payload before a place operation can touch a path or start Git. */
import type { MachinePlaceOp } from "@yuki/client-contracts";
import { isRecord } from "@yuki/json";
import { PlaceError } from "./system";

export function decodePlaceOp(value: unknown): MachinePlaceOp {
  if (!isRecord(value) || typeof value.op !== "string") {
    throw new PlaceError("invalid");
  }
  const {
    op,
    path,
    files,
    query,
    limit,
    parent,
    name,
    url,
    target,
    protocol,
    branch,
    shallow,
  } = value;
  switch (op) {
    case "capabilities":
      return { op };
    case "resolve":
      if (typeof path === "string") {
        return { op, path };
      }
      break;
    case "list":
      if (
        (path === undefined || typeof path === "string") &&
        (files === undefined || typeof files === "boolean")
      ) {
        return {
          op,
          ...(path === undefined ? {} : { path }),
          ...(files === undefined ? {} : { files }),
        };
      }
      break;
    case "search":
      if (
        typeof query === "string" &&
        (limit === undefined || typeof limit === "number")
      ) {
        return { op, query, ...(limit === undefined ? {} : { limit }) };
      }
      break;
    case "mkdir":
      if (typeof parent === "string" && typeof name === "string") {
        return { op, parent, name };
      }
      break;
    case "repos":
      if (typeof query === "string") {
        return { op, query };
      }
      break;
    case "clone":
      if (
        typeof url === "string" &&
        typeof target === "string" &&
        (protocol === undefined ||
          protocol === "ssh" ||
          protocol === "https") &&
        (branch === undefined || typeof branch === "string") &&
        (shallow === undefined || typeof shallow === "boolean")
      ) {
        return {
          op,
          url,
          target,
          ...(protocol === undefined ? {} : { protocol }),
          ...(branch === undefined ? {} : { branch }),
          ...(shallow === undefined ? {} : { shallow }),
        };
      }
      break;
    default:
      throw new PlaceError("unsupported", `no such place op: ${op}`);
  }
  throw new PlaceError("invalid");
}
