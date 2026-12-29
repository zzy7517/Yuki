const REF_BATCH_ROWS = 512;
const REF_BATCH_WORDS = REF_BATCH_ROWS * 5;
const REF_PREFIX_BYTES = 16 + REF_BATCH_WORDS * 4;

const FRESHNESS_CODES = {
  cached: 0,
  fetched: 1,
  failed: 2,
};

const COMPARISON_STATES = [
  "error",
  "detached",
  "same",
  "merged",
  "ahead",
  "equivalent",
  "diverged",
];

const BASE_SYNC_KINDS = [
  "default",
  "task_branch",
  "tag_ref",
  "local_ref",
  "remote_ref",
  "unqualified",
];

const LOCAL_ANCESTRY = [
  "up_to_date",
  "fast_forwarded",
  "local_ahead",
  "diverged",
];

function writeOffsets(view, items) {
  let at = 0;
  for (let i = 0; i < items.length; i++) {
    view[i] = at;
    at += items[i].length;
  }
  view[items.length] = at;
  return at;
}

function asBoolFlag(value) {
  return value === true ? 1 : 0;
}

/**
 * Blood Wasm adapter for workspace comparison, worktree-base, worktree-lifecycle,
 * ignored-file filtering/ranking, and cleanup counting rules (`native/core/comparison.blood` & `git.blood`).
 * Uses single-copy contiguous UTF-16 buffers with prefix-sum offsets and fail-closed return validation.
 */
export function createWorkspace({ shared, withText }) {
  function parseRemoteRefs(text) {
    const refs = new Map();
    const defaults = new Map();
    if (text.length === 0) {
      return { refs, defaults };
    }
    withText(REF_PREFIX_BYTES, text, "", (api, ptr, input) => {
      let state = new Uint32Array(api.memory.buffer, ptr, 1);
      state[0] = 0;
      let rows = new Uint32Array(api.memory.buffer, ptr + 16, REF_BATCH_WORDS);
      for (;;) {
        const n = api.yuki_remote_refs(
          input.byteOffset,
          text.length,
          ptr,
          1,
          ptr + 16,
          REF_BATCH_WORDS,
        );
        if (rows.byteLength === 0) {
          rows = new Uint32Array(api.memory.buffer, ptr + 16, REF_BATCH_WORDS);
          state = new Uint32Array(api.memory.buffer, ptr, 1);
        }
        for (let i = 0; i < n; i += 5) {
          const kind = rows[i];
          const name = text.slice(rows[i + 1], rows[i + 2]);
          const value = text.slice(rows[i + 3], rows[i + 4]);
          if (kind === 1) {
            refs.set(name, value);
          } else if (kind === 2) {
            defaults.set(name, value);
          } else {
            throw new RangeError(`Unexpected remote ref kind: ${String(kind)}`);
          }
        }
        if (n < REF_BATCH_WORDS || state[0] >= text.length) {
          return;
        }
      }
    });
    return { refs, defaults };
  }

  function selectAutomaticComparisonTarget(available, options) {
    const refNames = [...available.refs.keys()];
    const defaultEntries = [...available.defaults.entries()];
    const items = [...refNames];
    for (const [key, target] of defaultEntries) {
      items.push(key, target);
    }
    items.push(
      options?.remoteName ?? "",
      options?.defaultBranch ?? "",
      options?.base ?? "",
      options?.taskBranchPrefix ?? "",
    );
    const joined = items.join("");
    const offsetCount = items.length + 1;
    const prefix = offsetCount * 4;
    const flags =
      (options?.explicitBase === true ? 1 : 0) |
      (options?.remoteName === undefined ? 2 : 0);

    return withText(prefix, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(api.memory.buffer, ptr, offsetCount);
      writeOffsets(offsets, items);
      const idx = api.yuki_compare_target(
        data.byteOffset,
        joined.length,
        ptr,
        offsetCount,
        refNames.length,
        defaultEntries.length,
        flags,
      );
      if (idx === -1) {
        return null;
      }
      if (idx >= 0 && idx < refNames.length) {
        return refNames[idx];
      }
      throw new RangeError(`Unexpected comparison target code: ${String(idx)}`);
    });
  }

  function runWorktreeBase(
    remotes,
    refNames,
    defaultEntries,
    arg,
    taskBranchPrefix,
    mode,
  ) {
    const items = [...remotes, ...refNames];
    for (const [key, target] of defaultEntries) {
      items.push(key, target);
    }
    items.push(arg, taskBranchPrefix);
    const joined = items.join("");
    const offsetCount = items.length + 1;
    const prefix = 16 + offsetCount * 4;

    return withText(prefix, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(api.memory.buffer, ptr + 16, offsetCount);
      writeOffsets(offsets, items);
      const res = api.yuki_worktree_base(
        data.byteOffset,
        joined.length,
        ptr + 16,
        offsetCount,
        remotes.length,
        refNames.length,
        defaultEntries.length,
        mode,
        ptr,
        3,
      );
      if (res === 0) {
        return;
      }
      if (res !== 1) {
        throw new RangeError(`Unexpected worktree base code: ${String(res)}`);
      }
      const out = new Uint32Array(api.memory.buffer, ptr, 3);
      const remoteIdx = out[0];
      const bStart = out[1];
      const bEnd = out[2];
      if (
        remoteIdx >= remotes.length ||
        bStart >= bEnd ||
        bEnd > joined.length
      ) {
        throw new RangeError(
          `Out-of-bounds worktree base result: [${String(remoteIdx)}, ${String(bStart)}, ${String(bEnd)}]`,
        );
      }
      const remote = remotes[remoteIdx];
      const remoteBranch = joined.slice(bStart, bEnd);
      return {
        remote,
        remoteBranch,
        trackingRef: `refs/remotes/${remote}/${remoteBranch}`,
        shortName: `${remote}/${remoteBranch}`,
      };
    });
  }

  function splitRemoteShortName(remotes, shortName) {
    return runWorktreeBase(remotes, [], [], shortName, "", 2);
  }

  function resolveDefaultRemoteCandidate(
    remotes,
    refs,
    defaults,
    configuredDefaultBranch,
    taskBranchPrefix,
  ) {
    // Only `<remote>/(main|master)` refs are ever consulted by mode 0 after configured/HEAD defaults.
    const mainOrMaster = [];
    for (const ref of refs.keys()) {
      if (ref.endsWith("/main") || ref.endsWith("/master")) {
        mainOrMaster.push(ref);
      }
    }
    return runWorktreeBase(
      remotes,
      mainOrMaster,
      [...defaults.entries()],
      configuredDefaultBranch ?? "",
      taskBranchPrefix ?? "",
      0,
    );
  }

  function selectFallbackNonTaskRemote(remotes, refs, taskBranchPrefix) {
    return runWorktreeBase(
      remotes,
      [...refs.keys()],
      [],
      "",
      taskBranchPrefix ?? "",
      1,
    );
  }

  function classifyComparisonDecision(input) {
    if (!Object.hasOwn(FRESHNESS_CODES, input.freshness)) {
      throw new RangeError(
        `Invalid comparison freshness: ${String(input.freshness)}`,
      );
    }
    const freshness = FRESHNESS_CODES[input.freshness];
    const items = [
      input.branch ?? "",
      input.target,
      input.base,
      input.head,
      input.oid,
    ];
    const joined = items.join("");
    const flags =
      freshness |
      (input.branch !== null ? 4 : 0) |
      (input.hasCommittedChanges === true ? 8 : 0) |
      (input.treesEqual === true ? 16 : 0);
    return withText(6 * 4, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(api.memory.buffer, ptr, 6);
      writeOffsets(offsets, items);
      const packed = api.yuki_compare_state(
        data.byteOffset,
        joined.length,
        ptr,
        6,
        flags,
      );
      if (packed < 0) {
        throw new RangeError(
          `Unexpected comparison state code: ${String(packed)}`,
        );
      }
      const state = COMPARISON_STATES[packed & 255];
      const needsFlag = packed >>> 8;
      if (state === undefined || needsFlag > 1) {
        throw new RangeError(
          `Out-of-range comparison state payload: ${String(packed)}`,
        );
      }
      return { state, needsTree: needsFlag === 1 };
    });
  }

  function runCompareRange(items, mode, flags, onResult) {
    const joined = items.join("");
    const offsetCount = items.length + 1;
    const prefix = 16 + offsetCount * 4;
    return withText(prefix, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(api.memory.buffer, ptr + 16, offsetCount);
      writeOffsets(offsets, items);
      const res = api.yuki_compare_range(
        data.byteOffset,
        joined.length,
        ptr + 16,
        offsetCount,
        mode,
        flags,
        ptr,
        4,
      );
      if (res < 0) {
        throw new RangeError(`Unexpected compare range code: ${String(res)}`);
      }
      const out = new Uint32Array(api.memory.buffer, ptr, 4);
      return onResult(res, out, joined);
    });
  }

  function classifyComparisonHead(reply) {
    return runCompareRange(
      [reply.stdout, reply.said],
      0,
      asBoolFlag(reply.ok),
      (res, out) => {
        if (res === 0) {
          if (out[0] > out[1] || out[1] > reply.stdout.length) {
            throw new RangeError("Out-of-bounds comparison head span");
          }
          return { ok: true, head: reply.stdout.slice(out[0], out[1]) };
        }
        if (res === 1) {
          return { ok: false, state: "unborn" };
        }
        if (res === 3) {
          return { ok: false, state: "error" };
        }
        throw new RangeError(`Unexpected comparison head code: ${String(res)}`);
      },
    );
  }

  function classifyMergeBaseOutput(reply) {
    return runCompareRange(
      [reply.stdout, reply.said],
      1,
      asBoolFlag(reply.ok),
      (res, out) => {
        if (res === 0) {
          if (out[0] > out[1] || out[1] > reply.stdout.length) {
            throw new RangeError("Out-of-bounds merge-base span");
          }
          return { ok: true, base: reply.stdout.slice(out[0], out[1]) };
        }
        if (res === 1) {
          return { ok: false, state: "unrelated" };
        }
        if (res === 2) {
          return { ok: false, state: "error", cause: "crossed" };
        }
        if (res === 3) {
          return { ok: false, state: "error" };
        }
        throw new RangeError(`Unexpected merge-base code: ${String(res)}`);
      },
    );
  }

  function selectFetchRemote(remotesStdout, target, remoteName) {
    const flags =
      (target !== null && target !== "" ? 1 : 0) |
      (remoteName !== undefined && remoteName !== "" ? 2 : 0);
    return runCompareRange(
      [remotesStdout, target ?? "", remoteName ?? ""],
      2,
      flags,
      (res, out, joined) => {
        if (res === 4) {
          return;
        }
        if (res !== 0 && res !== 5) {
          throw new RangeError(`Unexpected fetch remote code: ${String(res)}`);
        }
        if (out[0] >= out[1] || out[1] > remotesStdout.length) {
          throw new RangeError("Out-of-bounds fetch remote span");
        }
        const remote = joined.slice(out[0], out[1]);
        if (res === 5) {
          return { remote, safeBranch: null };
        }
        if (out[2] >= out[3] || out[3] > joined.length) {
          throw new RangeError("Out-of-bounds fetch branch span");
        }
        return { remote, safeBranch: joined.slice(out[2], out[3]) };
      },
    );
  }

  function runWorktreeRule(items, mode, flags, outWords = 0) {
    const joined = items.join("");
    const offsetCount = items.length + 1;
    const outBytes = outWords > 0 ? 16 : 0;
    const prefix = outBytes + offsetCount * 4;
    return withText(prefix, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(
        api.memory.buffer,
        ptr + outBytes,
        offsetCount,
      );
      writeOffsets(offsets, items);
      const res = api.yuki_worktree_rule(
        data.byteOffset,
        joined.length,
        ptr + outBytes,
        offsetCount,
        mode,
        flags,
        ptr,
        outWords,
      );
      if (res < 0) {
        throw new RangeError(`Unexpected worktree rule code: ${String(res)}`);
      }
      const out =
        outWords > 0
          ? new Uint32Array(api.memory.buffer, ptr, outWords).slice()
          : null;
      return { res, out, joined };
    });
  }

  function isValidBranchRef(branch) {
    if (typeof branch !== "string" || branch.length === 0) {
      return false;
    }
    const { res } = runWorktreeRule([branch], 0, 0);
    if (res !== 0 && res !== 1) {
      throw new RangeError(`Unexpected branch ref code: ${String(res)}`);
    }
    return res === 1;
  }

  function isValidRemoteFetchTarget(target) {
    const { res } = runWorktreeRule(
      [target.remote, target.remoteBranch, target.trackingRef],
      1,
      0,
    );
    if (res !== 0 && res !== 1) {
      throw new RangeError(
        `Unexpected remote fetch target code: ${String(res)}`,
      );
    }
    return res === 1;
  }

  function isTaskBranchName(name, prefix) {
    const { res } = runWorktreeRule([name, prefix ?? ""], 2, 0);
    if (res !== 0 && res !== 1) {
      throw new RangeError(`Unexpected task branch code: ${String(res)}`);
    }
    return res === 1;
  }

  function classifyBaseSyncKind(from, baseTaskNumber) {
    const flags =
      (from !== undefined ? 1 : 0) | (baseTaskNumber !== undefined ? 2 : 0);
    const { res } = runWorktreeRule([from ?? ""], 3, flags);
    const kind = BASE_SYNC_KINDS[res];
    if (kind === undefined) {
      throw new RangeError(`Unexpected base sync kind code: ${String(res)}`);
    }
    return kind;
  }

  function parseUpstreamTrackingRef(stdout, localBranch, remote, remoteBranch) {
    const { res, out } = runWorktreeRule([stdout, localBranch], 4, 0, 2);
    if (res === 0) {
      return `refs/remotes/${remote}/${remoteBranch}`;
    }
    if (
      res !== 1 ||
      out === null ||
      out[0] >= out[1] ||
      out[1] > stdout.length
    ) {
      throw new RangeError(
        `Unexpected upstream tracking ref code: ${String(res)}`,
      );
    }
    return stdout.slice(out[0], out[1]);
  }

  function classifyLocalBranchAncestry(input) {
    const code = shared.yuki_local_branch_ancestry(
      input.localOid === input.remoteOid ? 1 : 0,
      asBoolFlag(input.localIsAncestorOfRemote),
      asBoolFlag(input.remoteIsAncestorOfLocal),
    );
    const ancestry = LOCAL_ANCESTRY[code];
    if (ancestry === undefined) {
      throw new RangeError(`Unexpected local ancestry code: ${String(code)}`);
    }
    return ancestry;
  }

  function filterIgnoredFiles(stdout, maxRows) {
    if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > 1_000_000) {
      throw new RangeError(`Invalid ignored-file maxRows: ${String(maxRows)}`);
    }
    if (stdout.length === 0) {
      return { rows: [], truncated: false };
    }
    const prefix = 16 + maxRows * 8;
    return withText(prefix, stdout, "", (api, ptr, data) => {
      const res = api.yuki_ignored_filter(
        data.byteOffset,
        stdout.length,
        ptr,
        0,
        0,
        maxRows,
        ptr,
        2,
        ptr + 16,
        maxRows * 2,
      );
      if (res !== 0) {
        throw new RangeError(`Unexpected ignored filter code: ${String(res)}`);
      }
      const meta = new Uint32Array(api.memory.buffer, ptr, 2);
      const emitted = meta[0];
      const truncated = meta[1];
      if (emitted > maxRows || truncated > 1) {
        throw new RangeError(
          `Out-of-bounds ignored filter metadata: [${String(emitted)}, ${String(truncated)}]`,
        );
      }
      const spans = new Uint32Array(api.memory.buffer, ptr + 16, emitted * 2);
      const rows = [];
      for (let i = 0; i < emitted * 2; i += 2) {
        const s = spans[i];
        const e = spans[i + 1];
        if (s >= e || e > stdout.length) {
          throw new RangeError(
            `Out-of-bounds ignored span: [${String(s)}, ${String(e)}]`,
          );
        }
        rows.push(stdout.slice(s, e));
      }
      return { rows, truncated: truncated === 1 };
    });
  }

  function isRegenerableIgnoredEntry(name, parent, isDirectory) {
    const items = [name, parent ?? ""];
    const joined = items.join("");
    const flags =
      (isDirectory === true ? 1 : 0) | (parent !== undefined ? 2 : 0);
    return withText(12, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(api.memory.buffer, ptr, 3);
      writeOffsets(offsets, items);
      const res = api.yuki_ignored_filter(
        data.byteOffset,
        joined.length,
        ptr,
        3,
        1,
        flags,
        ptr,
        0,
        ptr,
        0,
      );
      if (res !== 0 && res !== 1) {
        throw new RangeError(
          `Unexpected regenerable entry code: ${String(res)}`,
        );
      }
      return res === 1;
    });
  }

  function rankAtRiskPaths(paths, sampleLimit) {
    if (!Number.isInteger(sampleLimit) || sampleLimit < 0) {
      throw new RangeError(
        `Invalid at-risk sampleLimit: ${String(sampleLimit)}`,
      );
    }
    const emit = Math.min(paths.length, sampleLimit);
    if (emit === 0) {
      return [];
    }
    const items = [...paths, ...paths.map((p) => p.toLowerCase())];
    const joined = items.join("");
    const offsetCount = items.length + 1;
    const outBytes = Math.ceil((emit * 4) / 16) * 16;
    const prefix = outBytes + offsetCount * 4;
    return withText(prefix, joined, "", (api, ptr, data) => {
      const offsets = new Uint32Array(
        api.memory.buffer,
        ptr + outBytes,
        offsetCount,
      );
      writeOffsets(offsets, items);
      const count = api.yuki_rank_at_risk(
        data.byteOffset,
        joined.length,
        ptr + outBytes,
        offsetCount,
        paths.length,
        emit,
        ptr,
        emit,
      );
      if (count !== emit) {
        throw new RangeError(`Unexpected at-risk rank count: ${String(count)}`);
      }
      const indices = new Uint32Array(api.memory.buffer, ptr, emit);
      const out = [];
      for (let i = 0; i < emit; i++) {
        const idx = indices[i];
        if (idx >= paths.length) {
          throw new RangeError(
            `Out-of-bounds ranked path index: ${String(idx)}`,
          );
        }
        out.push(paths[idx]);
      }
      return out;
    });
  }

  function gitCleanupCounts(status) {
    if (status.length === 0) {
      return { staged: 0, unstaged: 0, untracked: 0 };
    }
    return withText(16, status, "", (api, ptr, data) => {
      const res = api.yuki_cleanup_counts(
        data.byteOffset,
        status.length,
        ptr,
        3,
      );
      if (res !== 0) {
        throw new RangeError(`Unexpected cleanup counts code: ${String(res)}`);
      }
      const out = new Uint32Array(api.memory.buffer, ptr, 3);
      return { staged: out[0], unstaged: out[1], untracked: out[2] };
    });
  }

  return {
    parseRemoteRefs,
    selectAutomaticComparisonTarget,
    splitRemoteShortName,
    resolveDefaultRemoteCandidate,
    selectFallbackNonTaskRemote,
    classifyComparisonDecision,
    classifyComparisonHead,
    classifyMergeBaseOutput,
    selectFetchRemote,
    isValidBranchRef,
    isValidRemoteFetchTarget,
    isTaskBranchName,
    classifyBaseSyncKind,
    parseUpstreamTrackingRef,
    classifyLocalBranchAncestry,
    filterIgnoredFiles,
    isRegenerableIgnoredEntry,
    rankAtRiskPaths,
    gitCleanupCounts,
  };
}
