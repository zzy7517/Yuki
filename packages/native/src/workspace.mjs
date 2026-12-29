const REF_BATCH_ROWS = 512;
const REF_BATCH_WORDS = REF_BATCH_ROWS * 5;
const REF_PREFIX_BYTES = 16 + REF_BATCH_WORDS * 4;

function writeOffsets(view, items) {
  let at = 0;
  for (let i = 0; i < items.length; i++) {
    view[i] = at;
    at += items[i].length;
  }
  view[items.length] = at;
  return at;
}

/**
 * Blood Wasm adapter for workspace comparison and worktree-base pure rules (`native/core/comparison.blood`).
 * Uses single-copy contiguous UTF-16 buffers with prefix-sum offsets and explicit return-code validation.
 */
export function createWorkspace({ withText }) {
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

  return {
    parseRemoteRefs,
    selectAutomaticComparisonTarget,
    splitRemoteShortName,
    resolveDefaultRemoteCandidate,
    selectFallbackNonTaskRemote,
  };
}
