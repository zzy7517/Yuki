// Domain Wasm adapter for Machine Library pure rules:
// - L1 MCP (`native/core/machine_library_mcp.blood`)
// - L2 Skills (`native/core/machine_library_skills.blood`)
//
// MCP and Skills ownership models are strictly separated. Every batch helper packs
// its inputs into one contiguous Wasm buffer and makes a single Wasm call.
// Every unknown code or Wasm error sentinel fails closed with RangeError.

const ERR = 4_294_967_295;
const NONE = ERR;
const MCP_DEF_WORDS = 10;

const TRANSPORT_CODE = {
  stdio: 0,
  http: 1,
  sse: 2,
};

const MCP_WITHDRAW_NAMES = [
  "keep",
  "delete_and_forget",
  "error_location_changed",
];

const MCP_APPLY_NAMES = [
  "skip_disabled",
  "skip_native_owned",
  "skip_readonly",
  "write_and_record",
  "error_location_changed",
  "check_disk_then_write",
];

const MCP_DISK_DECISION_NAMES = [
  "write",
  "preserve_user_owned",
  "conflict",
  "unreadable",
];

const SKILL_LSTAT_CODE = {
  enoent: 0,
  error: 1,
  symlink: 2,
  dir: 3,
  file: 4,
};

const SKILL_MARKER_CODE = {
  unchecked: 0,
  enoent: 1,
  error: 2,
  ok: 3,
  invalid: 4,
};

const SKILL_STANDING_TO_CODE = {
  absent: 0,
  linked: 1,
  copied: 2,
  "conflict:link": 3,
  "conflict:file": 4,
  "conflict:folder": 5,
  "error:lstat": 6,
  "error:readlink": 7,
  "error:marker": 8,
  error: 6,
};

const SKILL_VIEW_STATES = ["linked", "copied", "conflict", "kept", "error"];
const SKILL_VIEW_CONFLICTS = [null, "link", "file", "folder"];
const SKILL_DETAIL_KINDS = ["none", "error", "nothing_there"];

const SKILL_PLACE_ACTIONS = [
  "return_standing",
  "error_lib_gone",
  "error_within_gone",
  "error_backup_required",
  "backup_and_recheck",
  "proceed_link",
  "recheck_standing",
  "retry_junction",
  "stage_copy",
  "publish_rename",
];

const SKILL_RETRACT_ACTIONS = ["noop", "unlink", "backup_copy"];
const SKILL_PREVIEW_PATH_RESULTS = ["ok", "empty", "bad_path"];
const SKILL_PREVIEW_ENTRY_RESULTS = [
  "ok",
  "not_a_file",
  "too_large",
  "not_text",
];
const SKILL_LOOK_DECISIONS = ["gone", "current_advance_commit", "available"];
const SKILL_BRING_DECISIONS = [
  "refuse_not_git",
  "refuse_edited",
  "refuse_no_ref",
  "current_noop",
  "fetch_and_apply",
];

function transportCode(transport) {
  const code = Object.hasOwn(TRANSPORT_CODE, transport)
    ? TRANSPORT_CODE[transport]
    : undefined;
  if (code === undefined) {
    throw new RangeError(`Unknown MCP transport: ${String(transport)}`);
  }
  return code;
}

function align4(bytes) {
  return (bytes + 3) & ~3;
}

function internMap(map, val) {
  let id = map.get(val);
  if (id === undefined) {
    id = map.size;
    map.set(val, id);
  }
  return id;
}

function internWithList(map, list, val) {
  let id = map.get(val);
  if (id === undefined) {
    id = list.length;
    list.push(val);
    map.set(val, id);
  }
  return id;
}

function minWordBytes(wordCount) {
  return Math.max(4, wordCount * 4);
}

const PLACE_PHASE_CODE = {
  preflight: 0,
  after_backup: 1,
  after_symlink_error: 2,
  pre_publish: 3,
};

const PLACE_ERR_CODE = {
  eexist: 1,
  eperm: 2,
  other: 3,
};

function packMcpDefs(defs) {
  const strings = [];
  const spans = [];
  let totalUnits = 0;
  const pushStr = (value) => {
    const id = spans.length / 2;
    spans.push(totalUnits, value.length);
    strings.push(value);
    totalUnits += value.length;
    return id;
  };
  const defWords = new Uint32Array(defs.length * MCP_DEF_WORDS);
  for (let i = 0; i < defs.length; i += 1) {
    const def = defs[i];
    const base = i * MCP_DEF_WORDS;
    defWords[base] = transportCode(def.transport);
    defWords[base + 1] =
      def.command !== null && def.command !== undefined
        ? pushStr(def.command)
        : NONE;
    const args = def.args ?? [];
    defWords[base + 2] = spans.length / 2;
    defWords[base + 3] = args.length;
    for (const arg of args) {
      pushStr(arg);
    }
    defWords[base + 4] =
      def.url !== null && def.url !== undefined ? pushStr(def.url) : NONE;
    const envEntries = def.env ? Object.entries(def.env) : [];
    defWords[base + 5] = spans.length / 2;
    defWords[base + 6] = envEntries.length;
    for (const [k, v] of envEntries) {
      pushStr(k);
      pushStr(v);
    }
    const hdrEntries = def.headers ? Object.entries(def.headers) : [];
    defWords[base + 7] = spans.length / 2;
    defWords[base + 8] = hdrEntries.length;
    for (const [k, v] of hdrEntries) {
      pushStr(k);
      pushStr(v);
    }
    defWords[base + 9] = 0;
  }
  return {
    text: strings.join(""),
    totalUnits,
    spans: Uint32Array.from(spans),
    defWords,
  };
}

function standingCodeOf(standing) {
  if (typeof standing === "number") {
    return standing;
  }
  if (standing.state === "conflict") {
    const key = `conflict:${standing.conflict}`;
    if (Object.hasOwn(SKILL_STANDING_TO_CODE, key)) {
      return SKILL_STANDING_TO_CODE[key];
    }
    throw new RangeError(
      `Unknown skill conflict: ${String(standing.conflict)}`,
    );
  }
  if (Object.hasOwn(SKILL_STANDING_TO_CODE, standing.state)) {
    return SKILL_STANDING_TO_CODE[standing.state];
  }
  throw new RangeError(`Unknown skill standing: ${String(standing.state)}`);
}

function decodeStandingCode(code) {
  switch (code) {
    case 0:
      return { state: "absent" };
    case 1:
      return { state: "linked" };
    case 2:
      return { state: "copied" };
    case 3:
      return { state: "conflict", conflict: "link" };
    case 4:
      return { state: "conflict", conflict: "file" };
    case 5:
      return { state: "conflict", conflict: "folder" };
    case 6:
      return { state: "error", source: "lstat" };
    case 7:
      return { state: "error", source: "readlink" };
    case 8:
      return { state: "error", source: "marker" };
    default:
      throw new RangeError(`Unexpected skill standing code: ${String(code)}`);
  }
}

export function createMachineLibrary({ shared, withBuffer, withText }) {
  // ---------------------------------------------------------------------------
  // L1: MCP pure rules
  // ---------------------------------------------------------------------------

  function mcpStripJsonc(source) {
    const srcLen = source.length;
    const dstLen = srcLen + 1;
    return withBuffer(Math.max(2, (srcLen + dstLen) * 2), (api, ptr) => {
      const dstPtr = ptr + srcLen * 2;
      Buffer.from(api.memory.buffer, ptr, srcLen * 2).write(source, "utf16le");
      const outLen =
        api.yuki_mcp_strip_jsonc(ptr, srcLen, dstPtr, dstLen) >>> 0;
      if (outLen === ERR || outLen > dstLen) {
        throw new RangeError("MCP JSONC strip failed");
      }
      return Buffer.from(api.memory.buffer, dstPtr, outLen * 2).toString(
        "utf16le",
      );
    });
  }

  function mcpCanonicalStdio(command, args) {
    if (command === null) {
      return { command: null, args: [...args] };
    }
    const strings = [command, ...args];
    const spans = new Uint32Array(strings.length * 2);
    let unitPos = 0;
    for (let i = 0; i < strings.length; i += 1) {
      spans[i * 2] = unitPos;
      spans[i * 2 + 1] = strings[i].length;
      unitPos += strings[i].length;
    }
    const text = strings.join("");
    const strBytes = align4(unitPos * 2);
    const spansBytes = spans.byteLength;
    const outBytes = 16;
    return withBuffer(
      Math.max(16, strBytes + spansBytes + outBytes),
      (api, ptr) => {
        const spansPtr = ptr + strBytes;
        const outPtr = spansPtr + spansBytes;
        if (unitPos > 0) {
          Buffer.from(api.memory.buffer, ptr, unitPos * 2).write(
            text,
            "utf16le",
          );
        }
        new Uint32Array(api.memory.buffer, spansPtr, spans.length).set(spans);
        const ok =
          api.yuki_mcp_canonical_stdio(
            ptr,
            unitPos,
            spansPtr,
            spans.length,
            0,
            1,
            args.length,
            outPtr,
            4,
          ) >>> 0;
        if (ok !== 1) {
          throw new RangeError("MCP canonical stdio failed");
        }
        const out = new Uint32Array(api.memory.buffer, outPtr, 4);
        if (out[0] === 0) {
          return { command: null, args: [...args] };
        }
        const canonCmd = text.slice(out[1], out[1] + out[2]);
        const firstArg = out[3];
        return { command: canonCmd, args: args.slice(firstArg) };
      },
    );
  }

  function mcpCompareDefs(defs, pairs) {
    if (pairs.length === 0) {
      return [];
    }
    const packed = packMcpDefs(defs);
    const strBytes = align4(packed.totalUnits * 2);
    const spansBytes = packed.spans.byteLength;
    const defsBytes = packed.defWords.byteLength;
    const pairsBytes = pairs.length * 8;
    const outBytes = pairs.length * 4;
    const total = Math.max(
      16,
      strBytes + spansBytes + defsBytes + pairsBytes + outBytes,
    );
    return withBuffer(total, (api, ptr) => {
      const spansPtr = ptr + strBytes;
      const defsPtr = spansPtr + spansBytes;
      const pairsPtr = defsPtr + defsBytes;
      const outPtr = pairsPtr + pairsBytes;
      if (packed.totalUnits > 0) {
        Buffer.from(api.memory.buffer, ptr, packed.totalUnits * 2).write(
          packed.text,
          "utf16le",
        );
      }
      new Uint32Array(api.memory.buffer, spansPtr, packed.spans.length).set(
        packed.spans,
      );
      new Uint32Array(api.memory.buffer, defsPtr, packed.defWords.length).set(
        packed.defWords,
      );
      const pairView = new Uint32Array(
        api.memory.buffer,
        pairsPtr,
        pairs.length * 2,
      );
      for (let i = 0; i < pairs.length; i += 1) {
        pairView[i * 2] = pairs[i][0];
        pairView[i * 2 + 1] = pairs[i][1];
      }
      const n =
        api.yuki_mcp_compare_defs(
          ptr,
          packed.totalUnits,
          spansPtr,
          packed.spans.length,
          defsPtr,
          packed.defWords.length,
          pairsPtr,
          pairs.length * 2,
          pairs.length,
          outPtr,
          pairs.length,
        ) >>> 0;
      if (n !== pairs.length) {
        throw new RangeError("MCP compare defs failed");
      }
      const outView = new Uint32Array(api.memory.buffer, outPtr, pairs.length);
      const res = [];
      for (let i = 0; i < pairs.length; i += 1) {
        const bits = outView[i];
        res.push({
          sameLaunch: (bits & 1) !== 0,
          sameDefinition: (bits & 2) !== 0,
        });
      }
      return res;
    });
  }

  function mcpSameLaunch(left, right) {
    return mcpCompareDefs([left, right], [[0, 1]])[0].sameLaunch;
  }

  function mcpSameDefinition(left, right) {
    return mcpCompareDefs([left, right], [[0, 1]])[0].sameDefinition;
  }

  function mcpClusterFound(entries) {
    if (entries.length === 0) {
      return [];
    }
    const nameIds = new Map();
    const rtIds = new Map();
    const defs = entries.map((e) => e.def);
    const packed = packMcpDefs(defs);
    const entryWords = new Uint32Array(entries.length * 4);
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      entryWords[i * 4] = internMap(nameIds, e.name);
      entryWords[i * 4 + 1] = internMap(rtIds, e.runtime);
      entryWords[i * 4 + 2] = i;
      entryWords[i * 4 + 3] = e.skip ? 1 : 0;
    }
    const strBytes = align4(packed.totalUnits * 2);
    const spansBytes = packed.spans.byteLength;
    const defsBytes = packed.defWords.byteLength;
    const entriesBytes = entryWords.byteLength;
    const maxGroups = entries.length;
    const outGroupsBytes = maxGroups * 6 * 4;
    const outIndicesBytes = entries.length * 4;
    const total = Math.max(
      16,
      strBytes +
        spansBytes +
        defsBytes +
        entriesBytes +
        outGroupsBytes +
        outIndicesBytes,
    );
    return withBuffer(total, (api, ptr) => {
      const spansPtr = ptr + strBytes;
      const defsPtr = spansPtr + spansBytes;
      const entriesPtr = defsPtr + defsBytes;
      const outGroupsPtr = entriesPtr + entriesBytes;
      const outIndicesPtr = outGroupsPtr + outGroupsBytes;
      if (packed.totalUnits > 0) {
        Buffer.from(api.memory.buffer, ptr, packed.totalUnits * 2).write(
          packed.text,
          "utf16le",
        );
      }
      new Uint32Array(api.memory.buffer, spansPtr, packed.spans.length).set(
        packed.spans,
      );
      new Uint32Array(api.memory.buffer, defsPtr, packed.defWords.length).set(
        packed.defWords,
      );
      new Uint32Array(api.memory.buffer, entriesPtr, entryWords.length).set(
        entryWords,
      );
      const groupCount =
        api.yuki_mcp_cluster_found(
          ptr,
          packed.totalUnits,
          spansPtr,
          packed.spans.length,
          defsPtr,
          packed.defWords.length,
          entriesPtr,
          entryWords.length,
          entries.length,
          outGroupsPtr,
          maxGroups * 6,
          outIndicesPtr,
          entries.length,
        ) >>> 0;
      if (groupCount === ERR || groupCount > maxGroups) {
        throw new RangeError("MCP cluster found failed");
      }
      const gView = new Uint32Array(
        api.memory.buffer,
        outGroupsPtr,
        groupCount * 6,
      );
      const iView = new Uint32Array(
        api.memory.buffer,
        outIndicesPtr,
        entries.length,
      );
      const groups = [];
      for (let g = 0; g < groupCount; g += 1) {
        const primaryIndex = gView[g * 6 + 1];
        const fromOff = gView[g * 6 + 2];
        const fromLen = gView[g * 6 + 3];
        const othersOff = gView[g * 6 + 4];
        const othersLen = gView[g * 6 + 5];
        const fromIndices = [];
        for (let k = 0; k < fromLen; k += 1) {
          fromIndices.push(iView[fromOff + k]);
        }
        const otherIndices = [];
        for (let k = 0; k < othersLen; k += 1) {
          otherIndices.push(iView[othersOff + k]);
        }
        groups.push({ primaryIndex, fromIndices, otherIndices });
      }
      return groups;
    });
  }

  function mcpMatchCatalog(rows, found) {
    if (rows.length === 0) {
      return {
        rowMatches: [],
        consumedFrom: found.map((f) => f.from.map(() => false)),
        consumedOthers: found.map((f) => f.others.map(() => false)),
      };
    }
    const nameIds = new Map();
    const rtIds = new Map();
    const allDefs = [];
    const rowWords = new Uint32Array(rows.length * 2);
    for (let r = 0; r < rows.length; r += 1) {
      rowWords[r * 2] = internMap(nameIds, rows[r].name);
      rowWords[r * 2 + 1] = allDefs.length;
      allDefs.push(rows[r].def);
    }
    const foundMeta = new Uint32Array(found.length * 6);
    const placeRts = [];
    const otherWords = [];
    for (let f = 0; f < found.length; f += 1) {
      const one = found[f];
      const defIdx = allDefs.length;
      allDefs.push(one.def);
      const fromOff = placeRts.length;
      for (const p of one.from) {
        placeRts.push(internMap(rtIds, p.runtime));
      }
      const othOff = otherWords.length / 2;
      for (const o of one.others) {
        const oDefIdx = allDefs.length;
        allDefs.push(o.def);
        otherWords.push(internMap(rtIds, o.runtime), oDefIdx);
      }
      foundMeta[f * 6] = internMap(nameIds, one.name);
      foundMeta[f * 6 + 1] = defIdx;
      foundMeta[f * 6 + 2] = fromOff;
      foundMeta[f * 6 + 3] = one.from.length;
      foundMeta[f * 6 + 4] = othOff;
      foundMeta[f * 6 + 5] = one.others.length;
    }

    const totalPlaces = placeRts.length;
    const totalOthers = otherWords.length / 2;
    const maxMatches = rows.length * Math.max(1, totalPlaces + totalOthers);
    const packed = packMcpDefs(allDefs);
    const strBytes = align4(packed.totalUnits * 2);
    const spansBytes = packed.spans.byteLength;
    const defsBytes = packed.defWords.byteLength;
    const rowsBytes = rowWords.byteLength;
    const fMetaBytes = foundMeta.byteLength;
    const fPlacesBytes = Math.max(4, totalPlaces * 4);
    const fOthersBytes = Math.max(4, otherWords.length * 4);
    const outSummaryBytes = rows.length * 4 * 4;
    const outMatchesBytes = Math.max(4, maxMatches * 3 * 4);
    const outConsFromBytes = Math.max(4, totalPlaces * 4);
    const outConsOthBytes = Math.max(4, totalOthers * 4);
    const total =
      strBytes +
      spansBytes +
      defsBytes +
      rowsBytes +
      fMetaBytes +
      fPlacesBytes +
      fOthersBytes +
      outSummaryBytes +
      outMatchesBytes +
      outConsFromBytes +
      outConsOthBytes;

    return withBuffer(total, (api, ptr) => {
      let cur = ptr;
      const strPtr = cur;
      cur += strBytes;
      const spansPtr = cur;
      cur += spansBytes;
      const defsPtr = cur;
      cur += defsBytes;
      const rowsPtr = cur;
      cur += rowsBytes;
      const fMetaPtr = cur;
      cur += fMetaBytes;
      const fPlacesPtr = cur;
      cur += fPlacesBytes;
      const fOthersPtr = cur;
      cur += fOthersBytes;
      const outSummaryPtr = cur;
      cur += outSummaryBytes;
      const outMatchesPtr = cur;
      cur += outMatchesBytes;
      const outConsFromPtr = cur;
      cur += outConsFromBytes;
      const outConsOthPtr = cur;

      if (packed.totalUnits > 0) {
        Buffer.from(api.memory.buffer, strPtr, packed.totalUnits * 2).write(
          packed.text,
          "utf16le",
        );
      }
      new Uint32Array(api.memory.buffer, spansPtr, packed.spans.length).set(
        packed.spans,
      );
      new Uint32Array(api.memory.buffer, defsPtr, packed.defWords.length).set(
        packed.defWords,
      );
      new Uint32Array(api.memory.buffer, rowsPtr, rowWords.length).set(
        rowWords,
      );
      new Uint32Array(api.memory.buffer, fMetaPtr, foundMeta.length).set(
        foundMeta,
      );
      if (totalPlaces > 0) {
        new Uint32Array(api.memory.buffer, fPlacesPtr, totalPlaces).set(
          placeRts,
        );
      }
      if (otherWords.length > 0) {
        new Uint32Array(api.memory.buffer, fOthersPtr, otherWords.length).set(
          otherWords,
        );
      }

      const matchCount =
        api.yuki_mcp_match_catalog(
          strPtr,
          packed.totalUnits,
          spansPtr,
          packed.spans.length,
          defsPtr,
          packed.defWords.length,
          rowsPtr,
          rowWords.length,
          rows.length,
          fMetaPtr,
          foundMeta.length,
          found.length,
          fPlacesPtr,
          totalPlaces,
          fOthersPtr,
          otherWords.length,
          outSummaryPtr,
          rows.length * 4,
          outMatchesPtr,
          maxMatches * 3,
          outConsFromPtr,
          totalPlaces,
          outConsOthPtr,
          totalOthers,
        ) >>> 0;
      if (matchCount === ERR || matchCount > maxMatches) {
        throw new RangeError("MCP match catalog failed");
      }

      const summary = new Uint32Array(
        api.memory.buffer,
        outSummaryPtr,
        rows.length * 4,
      );
      const matches = new Uint32Array(
        api.memory.buffer,
        outMatchesPtr,
        matchCount * 3,
      );
      const consFrom = new Uint32Array(
        api.memory.buffer,
        outConsFromPtr,
        totalPlaces,
      );
      const consOth = new Uint32Array(
        api.memory.buffer,
        outConsOthPtr,
        totalOthers,
      );

      const rowMatches = [];
      for (let r = 0; r < rows.length; r += 1) {
        const natOff = summary[r * 4];
        const natLen = summary[r * 4 + 1];
        const difOff = summary[r * 4 + 2];
        const difLen = summary[r * 4 + 3];
        const nativeOrigins = [];
        for (let k = 0; k < natLen; k += 1) {
          const base = (natOff + k) * 3;
          nativeOrigins.push({
            foundIndex: matches[base],
            isOther: matches[base + 1] !== 0,
            localIndex: matches[base + 2],
          });
        }
        const diffOrigins = [];
        for (let k = 0; k < difLen; k += 1) {
          const base = (difOff + k) * 3;
          diffOrigins.push({
            foundIndex: matches[base],
            isOther: matches[base + 1] !== 0,
            localIndex: matches[base + 2],
          });
        }
        rowMatches.push({ nativeOrigins, diffOrigins });
      }

      const consumedFrom = [];
      const consumedOthers = [];
      for (let f = 0; f < found.length; f += 1) {
        const fromOff = foundMeta[f * 6 + 2];
        const fromLen = foundMeta[f * 6 + 3];
        const othOff = foundMeta[f * 6 + 4];
        const othLen = foundMeta[f * 6 + 5];
        const cf = [];
        for (let p = 0; p < fromLen; p += 1) {
          cf.push(consFrom[fromOff + p] !== 0);
        }
        const co = [];
        for (let o = 0; o < othLen; o += 1) {
          co.push(consOth[othOff + o] !== 0);
        }
        consumedFrom.push(cf);
        consumedOthers.push(co);
      }

      return { rowMatches, consumedFrom, consumedOthers };
    });
  }

  function mcpTomlIncompleteFilter(input) {
    const n = input.rowNames.length;
    const hasOpen = input.openHeader !== undefined;
    const openDepth = input.openHeader?.length ?? 0;
    const openIsMcp = input.openHeader?.[0] === "mcp_servers";
    const openName = input.openHeader?.[1];
    return withBuffer(Math.max(8, n * 8), (api, ptr) => {
      const outPtr = ptr + n * 4;
      const matchView = new Uint32Array(api.memory.buffer, ptr, n);
      for (let i = 0; i < n; i += 1) {
        matchView[i] =
          !input.isArray && openIsMcp && input.rowNames[i] === openName ? 1 : 0;
      }
      const flags =
        api.yuki_mcp_toml_incomplete_filter(
          input.isArray ? 1 : 0,
          hasOpen ? 1 : 0,
          openDepth,
          openIsMcp ? 1 : 0,
          ptr,
          n,
          n,
          outPtr,
          n,
        ) >>> 0;
      if (flags === ERR) {
        throw new RangeError("MCP TOML incomplete filter failed");
      }
      const keepView = new Uint32Array(api.memory.buffer, outPtr, n);
      const keep = [];
      for (let i = 0; i < n; i += 1) {
        keep.push(keepView[i] !== 0);
      }
      return {
        keep,
        unread: (flags & 1) !== 0,
        refuseOverwrite: (flags & 2) !== 0,
      };
    });
  }

  function mcpTomlStripServer(raw, serverName) {
    let lineBound = 1;
    for (let i = 0; i < raw.length; i += 1) {
      if (raw.codePointAt(i) === 10) {
        lineBound += 1;
      }
    }
    const rawBytes = align4(raw.length * 2);
    const nameBytes = align4(serverName.length * 2);
    const rangesBytes = lineBound * 2 * 4;
    const metaBytes = 8;
    const total = Math.max(16, rawBytes + nameBytes + rangesBytes + metaBytes);
    return withBuffer(total, (api, ptr) => {
      const namePtr = ptr + rawBytes;
      const rangesPtr = namePtr + nameBytes;
      const metaPtr = rangesPtr + rangesBytes;
      if (raw.length > 0) {
        Buffer.from(api.memory.buffer, ptr, raw.length * 2).write(
          raw,
          "utf16le",
        );
      }
      if (serverName.length > 0) {
        Buffer.from(api.memory.buffer, namePtr, serverName.length * 2).write(
          serverName,
          "utf16le",
        );
      }
      const keptCount =
        api.yuki_mcp_toml_strip_server(
          ptr,
          raw.length,
          namePtr,
          serverName.length,
          rangesPtr,
          lineBound * 2,
          metaPtr,
          2,
        ) >>> 0;
      if (keptCount === ERR || keptCount > lineBound) {
        throw new RangeError("MCP TOML strip server failed");
      }
      const ranges = new Uint32Array(
        api.memory.buffer,
        rangesPtr,
        keptCount * 2,
      );
      const meta = new Uint32Array(api.memory.buffer, metaPtr, 2);
      const removed = meta[0] !== 0;
      const eol = meta[1] !== 0 ? "\r\n" : "\n";
      const kept = [];
      for (let i = 0; i < keptCount; i += 1) {
        kept.push(raw.slice(ranges[i * 2], ranges[i * 2 + 1]));
      }
      const joined = kept.join(eol);
      let text = "";
      if (joined !== "") {
        text = joined.endsWith(eol) ? joined : `${joined}${eol}`;
      }
      return { text, removed };
    });
  }

  function mcpOwnsFile(fileExists, fileWritable, runtimeEq, pathEq) {
    return (
      shared.yuki_mcp_owns_file(
        fileExists ? 1 : 0,
        fileWritable ? 1 : 0,
        runtimeEq ? 1 : 0,
        pathEq ? 1 : 0,
      ) === 1
    );
  }

  function mcpResolveTargets(targets) {
    if (targets.length === 0) {
      return [];
    }
    const rtNames = [];
    const rtIds = new Map();
    const intern = (rt) => {
      let id = rtIds.get(rt);
      if (id === undefined) {
        id = rtNames.length;
        rtNames.push(rt);
        rtIds.set(rt, id);
      }
      return id;
    };
    const words = new Uint32Array(targets.length * 3);
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      words[i * 3] = t.isRuntimePrefix ? 1 : 0;
      words[i * 3 + 1] = t.onPrimaryMachine ? 1 : 0;
      words[i * 3 + 2] =
        t.runtime !== undefined && t.runtime !== "" ? intern(t.runtime) : NONE;
    }
    const inBytes = words.byteLength;
    const outBytes = targets.length * 4;
    return withBuffer(inBytes + outBytes, (api, ptr) => {
      const outPtr = ptr + inBytes;
      new Uint32Array(api.memory.buffer, ptr, words.length).set(words);
      const n =
        api.yuki_mcp_resolve_targets(
          ptr,
          words.length,
          targets.length,
          outPtr,
          targets.length,
        ) >>> 0;
      if (n === ERR || n > targets.length) {
        throw new RangeError("MCP resolve targets failed");
      }
      const outView = new Uint32Array(api.memory.buffer, outPtr, n);
      const result = [];
      for (let i = 0; i < n; i += 1) {
        result.push(rtNames[outView[i]]);
      }
      return result;
    });
  }

  function mcpPlanSync(input) {
    const rtIds = new Map();
    const intern = (rt) => {
      let id = rtIds.get(rt);
      if (id === undefined) {
        id = rtIds.size;
        rtIds.set(rt, id);
      }
      return id;
    };
    const ec = input.existing.length;
    const wc = input.wanted.length;
    const existingWords = new Uint32Array(ec * 5);
    for (let i = 0; i < ec; i += 1) {
      const rec = input.existing[i];
      existingWords[i * 5] = intern(rec.runtime);
      existingWords[i * 5 + 1] = rec.nameMatchesRow ? 1 : 0;
      existingWords[i * 5 + 2] = rec.primaryExists ? 1 : 0;
      existingWords[i * 5 + 3] = rec.primaryWritable ? 1 : 0;
      existingWords[i * 5 + 4] = rec.fileMatchesPrimary ? 1 : 0;
    }
    const wantedWords = new Uint32Array(wc * 7);
    for (let j = 0; j < wc; j += 1) {
      const req = input.wanted[j];
      wantedWords[j * 7] = intern(req.runtime);
      wantedWords[j * 7 + 1] = req.nativeOwned ? 1 : 0;
      wantedWords[j * 7 + 2] = req.hasOwnershipRecord ? 1 : 0;
      wantedWords[j * 7 + 3] = req.ownerSameServer ? 1 : 0;
      wantedWords[j * 7 + 4] = req.ownerFileMatchesPrimary ? 1 : 0;
      wantedWords[j * 7 + 5] = req.primaryExists ? 1 : 0;
      wantedWords[j * 7 + 6] = req.primaryWritable ? 1 : 0;
    }
    const eBytes = Math.max(4, existingWords.byteLength);
    const wBytes = Math.max(4, wantedWords.byteLength);
    const owBytes = Math.max(4, ec * 4);
    const oaBytes = Math.max(4, wc * 4);
    return withBuffer(eBytes + wBytes + owBytes + oaBytes, (api, ptr) => {
      const wPtr = ptr + eBytes;
      const owPtr = wPtr + wBytes;
      const oaPtr = owPtr + owBytes;
      if (existingWords.length > 0) {
        new Uint32Array(api.memory.buffer, ptr, existingWords.length).set(
          existingWords,
        );
      }
      if (wantedWords.length > 0) {
        new Uint32Array(api.memory.buffer, wPtr, wantedWords.length).set(
          wantedWords,
        );
      }
      const ok =
        api.yuki_mcp_plan_sync(
          input.rowEnabled ? 1 : 0,
          ptr,
          existingWords.length,
          ec,
          wPtr,
          wantedWords.length,
          wc,
          owPtr,
          ec,
          oaPtr,
          wc,
        ) >>> 0;
      if (ok !== 1) {
        throw new RangeError("MCP plan sync failed");
      }
      const owView = new Uint32Array(api.memory.buffer, owPtr, ec);
      const oaView = new Uint32Array(api.memory.buffer, oaPtr, wc);
      const withdraw = [];
      for (let i = 0; i < ec; i += 1) {
        const action = MCP_WITHDRAW_NAMES[owView[i]];
        if (action === undefined) {
          throw new RangeError(
            `Unknown MCP withdraw code: ${String(owView[i])}`,
          );
        }
        withdraw.push(action);
      }
      const apply = [];
      for (let j = 0; j < wc; j += 1) {
        const action = MCP_APPLY_NAMES[oaView[j]];
        if (action === undefined) {
          throw new RangeError(`Unknown MCP apply code: ${String(oaView[j])}`);
        }
        apply.push(action);
      }
      return { withdraw, apply };
    });
  }

  function mcpPlanRemove(existing) {
    const ec = existing.length;
    if (ec === 0) {
      return [];
    }
    const words = new Uint32Array(ec * 3);
    for (let i = 0; i < ec; i += 1) {
      words[i * 3] = existing[i].primaryExists ? 1 : 0;
      words[i * 3 + 1] = existing[i].primaryWritable ? 1 : 0;
      words[i * 3 + 2] = existing[i].fileMatchesPrimary ? 1 : 0;
    }
    const inBytes = words.byteLength;
    const outBytes = ec * 4;
    return withBuffer(inBytes + outBytes, (api, ptr) => {
      const outPtr = ptr + inBytes;
      new Uint32Array(api.memory.buffer, ptr, words.length).set(words);
      const ok =
        api.yuki_mcp_plan_remove(ptr, words.length, ec, outPtr, ec) >>> 0;
      if (ok !== 1) {
        throw new RangeError("MCP plan remove failed");
      }
      const outView = new Uint32Array(api.memory.buffer, outPtr, ec);
      const actions = [];
      for (let i = 0; i < ec; i += 1) {
        const action = MCP_WITHDRAW_NAMES[outView[i]];
        if (action === undefined) {
          throw new RangeError(
            `Unknown MCP remove code: ${String(outView[i])}`,
          );
        }
        actions.push(action);
      }
      return actions;
    });
  }

  function mcpDiskWriteDecision(unread, hasMatch, sameDef) {
    const code =
      shared.yuki_mcp_disk_write_decision(
        unread ? 1 : 0,
        hasMatch ? 1 : 0,
        sameDef ? 1 : 0,
      ) >>> 0;
    const name = MCP_DISK_DECISION_NAMES[code];
    if (name === undefined) {
      throw new RangeError(`Unknown MCP disk write decision: ${String(code)}`);
    }
    return name;
  }

  function mcpIsManagedKey(key, format, transport) {
    return withText(
      0,
      key,
      "",
      (api, ptr) =>
        api.yuki_mcp_is_managed_key(
          ptr,
          key.length,
          format === "codex" ? 1 : 0,
          transport === "stdio" ? 1 : 0,
        ) === 1,
    );
  }

  // ---------------------------------------------------------------------------
  // L2: Skills pure rules (strictly separate from MCP ownership)
  // ---------------------------------------------------------------------------

  function readFrontMatterRaw(text) {
    const srcLen = text.length;
    const outCap = Math.max(16, srcLen * 2 + 16);
    const srcBytes = align4(srcLen * 2);
    const outBytes = align4(outCap * 2);
    const metaBytes = 8 * 4;
    return withBuffer(srcBytes + outBytes + metaBytes, (api, ptr) => {
      const outPtr = ptr + srcBytes;
      const metaPtr = outPtr + outBytes;
      if (srcLen > 0) {
        Buffer.from(api.memory.buffer, ptr, srcLen * 2).write(text, "utf16le");
      }
      const ok =
        api.yuki_skill_frontmatter(ptr, srcLen, outPtr, outCap, metaPtr, 8) >>>
        0;
      if (ok !== 1) {
        throw new RangeError("Skill frontmatter parser failed");
      }
      const meta = new Uint32Array(api.memory.buffer, metaPtr, 8);
      const status = meta[0];
      if (status === 0) {
        return {
          readable: true,
          name: undefined,
          description: undefined,
          nameHasNonAscii: false,
        };
      }
      if (status === 2) {
        return {
          readable: false,
          name: undefined,
          description: undefined,
          nameHasNonAscii: false,
        };
      }
      if (status !== 1) {
        throw new RangeError(
          `Unexpected skill frontmatter status: ${String(status)}`,
        );
      }
      const buf = Buffer.from(api.memory.buffer, outPtr, outCap * 2);
      const name =
        meta[1] !== 0
          ? buf.toString("utf16le", meta[2] * 2, (meta[2] + meta[3]) * 2)
          : undefined;
      const description =
        meta[4] !== 0
          ? buf.toString("utf16le", meta[5] * 2, (meta[5] + meta[6]) * 2)
          : undefined;
      return {
        readable: true,
        name,
        description,
        nameHasNonAscii: meta[7] !== 0,
      };
    });
  }

  function skillReadFrontMatter(text) {
    const { readable, name, description } = readFrontMatterRaw(text);
    return { readable, name, description };
  }

  function skillAsFolderName(name) {
    const n = name.length;
    if (n === 0) {
      return "";
    }
    const bytes = align4(n * 2);
    return withBuffer(bytes * 2, (api, ptr) => {
      const dstPtr = ptr + bytes;
      Buffer.from(api.memory.buffer, ptr, n * 2).write(name, "utf16le");
      const outLen = api.yuki_skill_folder_name(ptr, n, dstPtr, n) >>> 0;
      if (outLen === ERR || outLen > n) {
        throw new RangeError("Skill folder name sanitization failed");
      }
      return Buffer.from(api.memory.buffer, dstPtr, outLen * 2).toString(
        "utf16le",
      );
    });
  }

  function skillIdentityOf(text, folder) {
    const front = readFrontMatterRaw(text);
    const asked = front.name ?? "";
    const hasAsked = front.name !== undefined;
    // Exact ICU Unicode \p{L}\p{N} check only when the frontmatter name contains non-ASCII.
    let override = 0;
    if (front.readable && hasAsked && front.nameHasNonAscii) {
      override = /[\p{L}\p{N}]/u.test(asked.replaceAll(/[A-Za-z0-9]/gu, ""))
        ? 1
        : 2;
    }
    const maxOut = Math.max(1, asked.length, folder.length);
    const askedBytes = align4(asked.length * 2);
    const folderBytes = align4(folder.length * 2);
    const outBytes = align4(maxOut * 2);
    const resolvedName = withBuffer(
      Math.max(8, askedBytes + folderBytes + outBytes),
      (api, ptr) => {
        const folderPtr = ptr + askedBytes;
        const outPtr = folderPtr + folderBytes;
        if (asked.length > 0) {
          Buffer.from(api.memory.buffer, ptr, asked.length * 2).write(
            asked,
            "utf16le",
          );
        }
        if (folder.length > 0) {
          Buffer.from(api.memory.buffer, folderPtr, folder.length * 2).write(
            folder,
            "utf16le",
          );
        }
        const n =
          api.yuki_skill_identity(
            ptr,
            asked.length,
            folderPtr,
            folder.length,
            front.readable ? 1 : 0,
            hasAsked ? 1 : 0,
            override,
            outPtr,
            maxOut,
          ) >>> 0;
        if (n === ERR) {
          return;
        }
        if (n > maxOut) {
          throw new RangeError("Skill identity name out of bounds");
        }
        return Buffer.from(api.memory.buffer, outPtr, n * 2).toString(
          "utf16le",
        );
      },
    );
    if (resolvedName === undefined) {
      return;
    }
    return front.readable
      ? {
          name: resolvedName,
          description: front.description?.trim() ?? "",
          frontmatter: "ok",
        }
      : { name: resolvedName, description: "", frontmatter: "unreadable" };
  }

  function skillSameFolder(left, right, isWindows = false) {
    const a = isWindows ? left.toLowerCase() : left;
    const b = isWindows ? right.toLowerCase() : right;
    const aBytes = align4(a.length * 2);
    const bBytes = align4(b.length * 2);
    return withBuffer(Math.max(8, aBytes + bBytes), (api, ptr) => {
      const bPtr = ptr + aBytes;
      if (a.length > 0) {
        Buffer.from(api.memory.buffer, ptr, a.length * 2).write(a, "utf16le");
      }
      if (b.length > 0) {
        Buffer.from(api.memory.buffer, bPtr, b.length * 2).write(b, "utf16le");
      }
      return (
        api.yuki_skill_same_folder(
          ptr,
          a.length,
          bPtr,
          b.length,
          isWindows ? 1 : 0,
        ) === 1
      );
    });
  }

  function skillClassifyStanding(input) {
    const lstatCode = Object.hasOwn(SKILL_LSTAT_CODE, input.lstatKind)
      ? SKILL_LSTAT_CODE[input.lstatKind]
      : undefined;
    if (lstatCode === undefined) {
      throw new RangeError(
        `Unknown skill lstat kind: ${String(input.lstatKind)}`,
      );
    }
    const markerKind = input.markerState ?? "unchecked";
    const markerCode = Object.hasOwn(SKILL_MARKER_CODE, markerKind)
      ? SKILL_MARKER_CODE[markerKind]
      : undefined;
    if (markerCode === undefined) {
      throw new RangeError(`Unknown skill marker state: ${String(markerKind)}`);
    }
    const code =
      shared.yuki_skill_standing(
        lstatCode,
        input.linkReadOk ? 1 : 0,
        input.linkMatchesLibrary ? 1 : 0,
        markerCode,
        input.markerIdMatches ? 1 : 0,
      ) >>> 0;
    return decodeStandingCode(code);
  }

  function skillPlacementViewState(standing, kept) {
    const bits =
      shared.yuki_skill_placement_view(
        standingCodeOf(standing),
        kept ? 1 : 0,
      ) >>> 0;
    const state = SKILL_VIEW_STATES[bits & 15];
    const conflict = SKILL_VIEW_CONFLICTS[(bits >>> 4) & 15];
    const detailKind = SKILL_DETAIL_KINDS[(bits >>> 8) & 3];
    if (state === undefined || detailKind === undefined) {
      throw new RangeError(
        `Unexpected skill placement view bits: ${String(bits)}`,
      );
    }
    return { state, conflict: conflict ?? null, detailKind };
  }

  function skillPlaceStep(input) {
    const phaseCode = Object.hasOwn(PLACE_PHASE_CODE, input.phase)
      ? PLACE_PHASE_CODE[input.phase]
      : -1;
    if (phaseCode < 0) {
      throw new RangeError(`Unknown skill place phase: ${String(input.phase)}`);
    }
    const errCode =
      input.errKind !== undefined &&
      Object.hasOwn(PLACE_ERR_CODE, input.errKind)
        ? PLACE_ERR_CODE[input.errKind]
        : 0;
    const code =
      shared.yuki_skill_place_step(
        phaseCode,
        standingCodeOf(input.standing),
        input.rewrite ? 1 : 0,
        input.libraryOk ? 1 : 0,
        input.hasWithin ? 1 : 0,
        input.withinOk ? 1 : 0,
        input.hasAside ? 1 : 0,
        input.isWindows ? 1 : 0,
        errCode,
      ) >>> 0;
    const action = SKILL_PLACE_ACTIONS[code];
    if (action === undefined) {
      throw new RangeError(`Unexpected skill place action: ${String(code)}`);
    }
    return action;
  }

  function skillRetractAction(standing) {
    const code =
      shared.yuki_skill_retract_action(standingCodeOf(standing)) >>> 0;
    const action = SKILL_RETRACT_ACTIONS[code];
    if (action === undefined) {
      throw new RangeError(`Unexpected skill retract action: ${String(code)}`);
    }
    return action;
  }

  function skillDedupNative(entries, roots) {
    if (entries.length === 0) {
      return [];
    }
    const whereNames = [];
    const whereIds = new Map();
    const targetIds = new Map();
    const realIds = new Map();

    const rootWords = new Uint32Array(roots.length * 2);
    const sharedRootNames = [];
    for (let r = 0; r < roots.length; r += 1) {
      rootWords[r * 2] = internWithList(whereIds, whereNames, roots[r].runtime);
      rootWords[r * 2 + 1] = roots[r].readsShared ? 1 : 0;
      if (roots[r].readsShared) {
        sharedRootNames.push(roots[r].runtime);
      }
    }

    const entryWords = new Uint32Array(entries.length * 8);
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      entryWords[i * 8] = internWithList(whereIds, whereNames, e.where);
      entryWords[i * 8 + 1] = e.where === "agents" ? 1 : 0;
      entryWords[i * 8 + 2] = internMap(targetIds, e.targetPathKey);
      entryWords[i * 8 + 3] = internMap(realIds, e.realPathKey);
      entryWords[i * 8 + 4] = e.isWithinShared ? 1 : 0;
      entryWords[i * 8 + 5] = e.skipAppliedOurs ? 1 : 0;
      entryWords[i * 8 + 6] = e.skipCatalogTaken ? 1 : 0;
      entryWords[i * 8 + 7] = e.skipLibraryOrCatalogCopy ? 1 : 0;
    }

    const eBytes = entryWords.byteLength;
    const rBytes = Math.max(4, rootWords.byteLength);
    const ogBytes = entries.length * 8 * 4;
    const opBytes = entries.length * 4;
    const ortBytes = entries.length * 4;
    return withBuffer(
      eBytes + rBytes + ogBytes + opBytes + ortBytes,
      (api, ptr) => {
        const rPtr = ptr + eBytes;
        const ogPtr = rPtr + rBytes;
        const opPtr = ogPtr + ogBytes;
        const ortPtr = opPtr + opBytes;
        new Uint32Array(api.memory.buffer, ptr, entryWords.length).set(
          entryWords,
        );
        if (rootWords.length > 0) {
          new Uint32Array(api.memory.buffer, rPtr, rootWords.length).set(
            rootWords,
          );
        }
        const gc =
          api.yuki_skill_dedup_native(
            ptr,
            entryWords.length,
            entries.length,
            rPtr,
            rootWords.length,
            roots.length,
            ogPtr,
            entries.length * 8,
            opPtr,
            entries.length,
            ortPtr,
            entries.length,
          ) >>> 0;
        if (gc === ERR || gc > entries.length) {
          throw new RangeError("Skill dedup native failed");
        }
        const gView = new Uint32Array(api.memory.buffer, ogPtr, gc * 8);
        const pView = new Uint32Array(api.memory.buffer, opPtr, entries.length);
        const rtView = new Uint32Array(
          api.memory.buffer,
          ortPtr,
          entries.length,
        );
        const groups = [];
        for (let g = 0; g < gc; g += 1) {
          const firstEntryIndex = gView[g * 8 + 1];
          const inShared = gView[g * 8 + 2] !== 0;
          const placeOff = gView[g * 8 + 3];
          const placeLen = gView[g * 8 + 4];
          const rtOff = gView[g * 8 + 5];
          const rtLen = gView[g * 8 + 6];
          const placeIndices = [];
          for (let k = 0; k < placeLen; k += 1) {
            placeIndices.push(pView[placeOff + k]);
          }
          const nativeRuntimes = [];
          for (let k = 0; k < rtLen; k += 1) {
            nativeRuntimes.push(whereNames[rtView[rtOff + k]]);
          }
          groups.push({
            firstEntryIndex,
            inShared,
            placeIndices,
            nativeRuntimes,
            sharedRuntimes: inShared ? [...sharedRootNames] : [],
          });
        }
        return groups;
      },
    );
  }

  function skillPlanNativeSync(input) {
    const rtIds = new Map();
    const intern = (rt) => {
      let id = rtIds.get(rt);
      if (id === undefined) {
        id = rtIds.size;
        rtIds.set(rt, id);
      }
      return id;
    };
    const nat = Uint32Array.from(input.nativeRuntimes, intern);
    const shr = Uint32Array.from(input.sharedRuntimes, intern);
    const wan = Uint32Array.from(input.wantedRuntimes, intern);
    const rts = Uint32Array.from(input.rootRuntimes, intern);
    const app = Uint32Array.from(input.appliedRuntimes, intern);
    const total =
      minWordBytes(nat.length) +
      minWordBytes(shr.length) +
      minWordBytes(wan.length) +
      minWordBytes(rts.length) +
      minWordBytes(app.length) +
      minWordBytes(app.length) +
      minWordBytes(wan.length);
    return withBuffer(total, (api, ptr) => {
      let cur = ptr;
      const pNat = cur;
      cur += minWordBytes(nat.length);
      const pShr = cur;
      cur += minWordBytes(shr.length);
      const pWan = cur;
      cur += minWordBytes(wan.length);
      const pRts = cur;
      cur += minWordBytes(rts.length);
      const pApp = cur;
      cur += minWordBytes(app.length);
      const pOutRet = cur;
      cur += minWordBytes(app.length);
      const pOutPlc = cur;

      if (nat.length > 0) {
        new Uint32Array(api.memory.buffer, pNat, nat.length).set(nat);
      }
      if (shr.length > 0) {
        new Uint32Array(api.memory.buffer, pShr, shr.length).set(shr);
      }
      if (wan.length > 0) {
        new Uint32Array(api.memory.buffer, pWan, wan.length).set(wan);
      }
      if (rts.length > 0) {
        new Uint32Array(api.memory.buffer, pRts, rts.length).set(rts);
      }
      if (app.length > 0) {
        new Uint32Array(api.memory.buffer, pApp, app.length).set(app);
      }

      const ok =
        api.yuki_skill_plan_native_sync(
          pNat,
          nat.length,
          pShr,
          shr.length,
          pWan,
          wan.length,
          pRts,
          rts.length,
          pApp,
          app.length,
          pOutRet,
          app.length,
          pOutPlc,
          wan.length,
        ) >>> 0;
      if (ok !== 1) {
        throw new RangeError("Skill plan native sync failed");
      }
      const retView = new Uint32Array(api.memory.buffer, pOutRet, app.length);
      const plcView = new Uint32Array(api.memory.buffer, pOutPlc, wan.length);
      const retractIndices = [];
      for (let i = 0; i < app.length; i += 1) {
        if (retView[i] !== 0) {
          retractIndices.push(i);
        }
      }
      const placeRuntimes = [];
      for (let j = 0; j < wan.length; j += 1) {
        if (plcView[j] !== 0) {
          placeRuntimes.push(input.wantedRuntimes[j]);
        }
      }
      return { retractIndices, placeRuntimes };
    });
  }

  function skillPlanPlacements(input) {
    const rtIds = new Map();
    const intern = (rt) => {
      let id = rtIds.get(rt);
      if (id === undefined) {
        id = rtIds.size;
        rtIds.set(rt, id);
      }
      return id;
    };
    const ac = input.agents.length;
    const rc = input.roots.length;
    const pc = input.projects.length;
    const agentWords = new Uint32Array(ac * 4);
    for (let i = 0; i < ac; i += 1) {
      const a = input.agents[i];
      agentWords[i * 4] = a.isRuntimePrefix ? 1 : 0;
      agentWords[i * 4 + 1] = a.exists ? 1 : 0;
      agentWords[i * 4 + 2] = a.onPrimaryMachine ? 1 : 0;
      agentWords[i * 4 + 3] =
        a.runtime !== undefined ? intern(a.runtime) : NONE;
    }
    const rootWords = new Uint32Array(rc * 2);
    for (let r = 0; r < rc; r += 1) {
      rootWords[r * 2] = intern(input.roots[r].runtime);
      rootWords[r * 2 + 1] = input.roots[r].readsShared ? 1 : 0;
    }
    const projWords = new Uint32Array(pc * 2);
    for (let p = 0; p < pc; p += 1) {
      projWords[p * 2] = input.projects[p].exists ? 1 : 0;
      projWords[p * 2 + 1] = input.projects[p].localDirCount;
    }
    const total =
      minWordBytes(agentWords.length) +
      minWordBytes(rootWords.length) +
      minWordBytes(projWords.length) +
      minWordBytes(ac) +
      minWordBytes(rc * 3) +
      minWordBytes(ac) +
      minWordBytes(pc);
    return withBuffer(total, (api, ptr) => {
      let cur = ptr;
      const pAg = cur;
      cur += minWordBytes(agentWords.length);
      const pRt = cur;
      cur += minWordBytes(rootWords.length);
      const pPr = cur;
      cur += minWordBytes(projWords.length);
      const pLive = cur;
      cur += minWordBytes(ac);
      const pUR = cur;
      cur += minWordBytes(rc * 3);
      const pUA = cur;
      cur += minWordBytes(ac);
      const pPM = cur;

      if (agentWords.length > 0) {
        new Uint32Array(api.memory.buffer, pAg, agentWords.length).set(
          agentWords,
        );
      }
      if (rootWords.length > 0) {
        new Uint32Array(api.memory.buffer, pRt, rootWords.length).set(
          rootWords,
        );
      }
      if (projWords.length > 0) {
        new Uint32Array(api.memory.buffer, pPr, projWords.length).set(
          projWords,
        );
      }

      const placedCount =
        api.yuki_skill_plan_placements(
          pAg,
          agentWords.length,
          ac,
          pRt,
          rootWords.length,
          rc,
          input.inShared ? 1 : 0,
          pPr,
          projWords.length,
          pc,
          pLive,
          ac,
          pUR,
          rc * 3,
          pUA,
          ac,
          pPM,
          pc,
        ) >>> 0;
      if (placedCount === ERR || placedCount > rc) {
        throw new RangeError("Skill plan placements failed");
      }
      const liveView = new Uint32Array(api.memory.buffer, pLive, ac);
      const urView = new Uint32Array(api.memory.buffer, pUR, placedCount * 3);
      const uaView = new Uint32Array(api.memory.buffer, pUA, ac);
      const pmView = new Uint32Array(api.memory.buffer, pPM, pc);

      const liveAgentMask = [];
      for (let i = 0; i < ac; i += 1) {
        liveAgentMask.push(liveView[i] !== 0);
      }
      const userPlacements = [];
      for (let u = 0; u < placedCount; u += 1) {
        const rootIndex = urView[u * 3];
        const off = urView[u * 3 + 1];
        const len = urView[u * 3 + 2];
        const agentIndices = [];
        for (let k = 0; k < len; k += 1) {
          agentIndices.push(uaView[off + k]);
        }
        userPlacements.push({ rootIndex, agentIndices });
      }
      const projectMask = [];
      for (let p = 0; p < pc; p += 1) {
        projectMask.push(pmView[p] !== 0);
      }
      return { liveAgentMask, userPlacements, projectMask };
    });
  }

  function skillKeptSurvivors(libraryPresent, standings) {
    const n = standings.length;
    if (n === 0) {
      return [];
    }
    const codes = Uint32Array.from(standings, standingCodeOf);
    return withBuffer(n * 8, (api, ptr) => {
      const outPtr = ptr + n * 4;
      new Uint32Array(api.memory.buffer, ptr, n).set(codes);
      const ok =
        api.yuki_skill_kept_survivors(
          libraryPresent ? 1 : 0,
          ptr,
          n,
          n,
          outPtr,
          n,
        ) >>> 0;
      if (ok !== 1) {
        throw new RangeError("Skill kept survivors failed");
      }
      const outView = new Uint32Array(api.memory.buffer, outPtr, n);
      const keep = [];
      for (let i = 0; i < n; i += 1) {
        keep.push(outView[i] !== 0);
      }
      return keep;
    });
  }

  function skillExcludePattern(path) {
    if (path.length === 0) {
      return "";
    }
    const srcBytes = align4(path.length * 2);
    const dstCap = path.length * 2 + 2;
    const dstBytes = align4(dstCap * 2);
    return withBuffer(srcBytes + dstBytes, (api, ptr) => {
      const dstPtr = ptr + srcBytes;
      Buffer.from(api.memory.buffer, ptr, path.length * 2).write(
        path,
        "utf16le",
      );
      const n =
        api.yuki_skill_exclude_pattern(ptr, path.length, dstPtr, dstCap) >>> 0;
      if (n === ERR || n > dstCap) {
        throw new RangeError("Skill exclude pattern failed");
      }
      return Buffer.from(api.memory.buffer, dstPtr, n * 2).toString("utf16le");
    });
  }

  function skillExcludeBlock(text, prefix, entries) {
    const entryText = entries.join("");
    const spans = new Uint32Array(entries.length * 2);
    let at = 0;
    for (let i = 0; i < entries.length; i += 1) {
      spans[i * 2] = at;
      spans[i * 2 + 1] = entries[i].length;
      at += entries[i].length;
    }
    // Worst-case size: original text + markers + every entry escaped (2x) + EOLs.
    const outCap =
      text.length +
      64 +
      entries.length * (prefix.length * 2 + 4) +
      entryText.length * 2 +
      16;
    const tBytes = align4(text.length * 2);
    const pBytes = align4(prefix.length * 2);
    const eBytes = align4(entryText.length * 2);
    const sBytes = Math.max(4, spans.byteLength);
    const oBytes = align4(outCap * 2);
    return withBuffer(
      tBytes + pBytes + eBytes + sBytes + oBytes,
      (api, ptr) => {
        let cur = ptr;
        const pText = cur;
        cur += tBytes;
        const pPrefix = cur;
        cur += pBytes;
        const pEntries = cur;
        cur += eBytes;
        const pSpans = cur;
        cur += sBytes;
        const pOut = cur;

        if (text.length > 0) {
          Buffer.from(api.memory.buffer, pText, text.length * 2).write(
            text,
            "utf16le",
          );
        }
        if (prefix.length > 0) {
          Buffer.from(api.memory.buffer, pPrefix, prefix.length * 2).write(
            prefix,
            "utf16le",
          );
        }
        if (entryText.length > 0) {
          Buffer.from(api.memory.buffer, pEntries, entryText.length * 2).write(
            entryText,
            "utf16le",
          );
        }
        if (spans.length > 0) {
          new Uint32Array(api.memory.buffer, pSpans, spans.length).set(spans);
        }

        const outLen =
          api.yuki_skill_exclude_block(
            pText,
            text.length,
            pPrefix,
            prefix.length,
            pEntries,
            entryText.length,
            pSpans,
            spans.length,
            entries.length,
            pOut,
            outCap,
          ) >>> 0;
        if (outLen === ERR || outLen > outCap) {
          throw new RangeError("Skill exclude block failed");
        }
        return Buffer.from(api.memory.buffer, pOut, outLen * 2).toString(
          "utf16le",
        );
      },
    );
  }

  function skillPreviewPathCheck(path, allowEmpty = false) {
    const code = withText(
      0,
      path,
      "",
      (api, ptr) =>
        api.yuki_skill_preview_path_check(
          ptr,
          path.length,
          allowEmpty ? 1 : 0,
        ) >>> 0,
    );
    const res = SKILL_PREVIEW_PATH_RESULTS[code];
    if (res === undefined) {
      throw new RangeError(
        `Unexpected skill preview path check code: ${String(code)}`,
      );
    }
    return res;
  }

  function skillPreviewEntryCheck(input) {
    const code =
      shared.yuki_skill_preview_entry_check(
        input.isLeaf ? 1 : 0,
        input.exists ? 1 : 0,
        input.isSymlink ? 1 : 0,
        input.isDirectory ? 1 : 0,
        input.isFile ? 1 : 0,
        input.sizeBytes ?? 0,
        input.maxBytes ?? 262_144,
        input.hasNul ? 1 : 0,
      ) >>> 0;
    const res = SKILL_PREVIEW_ENTRY_RESULTS[code];
    if (res === undefined) {
      throw new RangeError(
        `Unexpected skill preview entry check code: ${String(code)}`,
      );
    }
    return res;
  }

  function skillUpdateDecision(input) {
    let modeCode = -1;
    if (input.mode === "look") {
      modeCode = 0;
    } else if (input.mode === "bring") {
      modeCode = 1;
    }
    if (modeCode < 0) {
      throw new RangeError(`Unknown skill update mode: ${String(input.mode)}`);
    }
    const code =
      shared.yuki_skill_update_decision(
        modeCode,
        input.isGit ? 1 : 0,
        input.edited ? 1 : 0,
        input.replaceEdited ? 1 : 0,
        input.hasHead ? 1 : 0,
        input.headMatchesCommit ? 1 : 0,
        input.hasSkillFile ? 1 : 0,
        input.hashMatches ? 1 : 0,
      ) >>> 0;
    const table = modeCode === 0 ? SKILL_LOOK_DECISIONS : SKILL_BRING_DECISIONS;
    const res = table[code];
    if (res === undefined) {
      throw new RangeError(
        `Unexpected skill update decision code: ${String(code)}`,
      );
    }
    return res;
  }

  return {
    // L1 MCP
    mcpStripJsonc,
    mcpCanonicalStdio,
    mcpCompareDefs,
    mcpSameLaunch,
    mcpSameDefinition,
    mcpClusterFound,
    mcpMatchCatalog,
    mcpTomlIncompleteFilter,
    mcpTomlStripServer,
    mcpOwnsFile,
    mcpResolveTargets,
    mcpPlanSync,
    mcpPlanRemove,
    mcpDiskWriteDecision,
    mcpIsManagedKey,
    // L2 Skills
    skillReadFrontMatter,
    skillAsFolderName,
    skillIdentityOf,
    skillSameFolder,
    skillClassifyStanding,
    skillPlacementViewState,
    skillPlaceStep,
    skillRetractAction,
    skillDedupNative,
    skillPlanNativeSync,
    skillPlanPlacements,
    skillKeptSurvivors,
    skillExcludePattern,
    skillExcludeBlock,
    skillPreviewPathCheck,
    skillPreviewEntryCheck,
    skillUpdateDecision,
  };
}
