// Domain Wasm adapter for Machine Library pure rules:
// - L1 MCP (`native/core/machine_library_mcp.blood`)
// - L2 Skills (`native/core/machine_library_skills.blood`)
//
// MCP and Skills ownership models remain strictly separate. Every batch helper packs
// its inputs into one contiguous Wasm buffer via `withArena` for a single Wasm call.
// Every unknown code or Wasm sentinel fails closed with RangeError.

const ERR = 4_294_967_295;
const NONE = ERR;
const MCP_DEF_WORDS = 10;

const TRANSPORT_CODE = { stdio: 0, http: 1, sse: 2 };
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

const SKILL_LSTAT_CODE = { enoent: 0, error: 1, symlink: 2, dir: 3, file: 4 };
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
const SKILL_STANDING_DECODED = [
  { state: "absent" },
  { state: "linked" },
  { state: "copied" },
  { state: "conflict", conflict: "link" },
  { state: "conflict", conflict: "file" },
  { state: "conflict", conflict: "folder" },
  { state: "error", source: "lstat" },
  { state: "error", source: "readlink" },
  { state: "error", source: "marker" },
];
const SKILL_VIEW_STATES = ["linked", "copied", "conflict", "kept", "error"];
const SKILL_VIEW_CONFLICTS = [null, "link", "file", "folder"];
const SKILL_DETAIL_KINDS = ["none", "error", "nothing_there"];
const PLACE_PHASE_CODE = {
  preflight: 0,
  after_backup: 1,
  after_symlink_error: 2,
  pre_publish: 3,
};
const PLACE_ERR_CODE = { eexist: 1, eperm: 2, other: 3 };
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
const SKILL_UPDATE_MODE_CODE = { look: 0, bring: 1 };
const SKILL_BRING_DECISIONS = [
  "refuse_not_git",
  "refuse_edited",
  "refuse_no_ref",
  "current_noop",
  "fetch_and_apply",
];

// -----------------------------------------------------------------------------
// Shared Wasm arena, lookup, and packing helpers
// -----------------------------------------------------------------------------

const align4 = (bytes) => (bytes + 3) & ~3;
const bit = (flag) => (flag ? 1 : 0);
const strIn = (value) => ({ kind: "str", value });
const u16Out = (cap) => ({ kind: "u16Out", cap });
const u32In = (values) => ({ kind: "u32In", values });
const u32Out = (cap) => ({ kind: "u32Out", cap });

function specBytes(spec) {
  if (spec.kind === "str") {
    return align4(Math.max(2, spec.value.length * 2));
  }
  if (spec.kind === "u16Out") {
    return align4(Math.max(2, spec.cap * 2));
  }
  if (spec.kind === "u32In") {
    return Math.max(4, spec.values.length * 4);
  }
  return Math.max(4, spec.cap * 4);
}

function withArena(withBuffer, specs, run) {
  let total = 0;
  const layout = specs.map((spec) => {
    const offset = total;
    total += specBytes(spec);
    return { ...spec, offset };
  });
  return withBuffer(Math.max(16, total), (api, base) => {
    const slots = layout.map((s) => {
      const ptr = base + s.offset;
      if (s.kind === "str") {
        if (s.value.length > 0) {
          Buffer.from(api.memory.buffer, ptr, s.value.length * 2).write(
            s.value,
            "utf16le",
          );
        }
        return { ptr, len: s.value.length };
      }
      if (s.kind === "u32In") {
        if (s.values.length > 0) {
          new Uint32Array(api.memory.buffer, ptr, s.values.length).set(
            s.values,
          );
        }
        return { ptr, len: s.values.length };
      }
      if (s.kind === "u16Out") {
        return {
          ptr,
          cap: s.cap,
          read: (len, start = 0) =>
            Buffer.from(api.memory.buffer, ptr + start * 2, len * 2).toString(
              "utf16le",
            ),
        };
      }
      return {
        ptr,
        cap: s.cap,
        view: (len = s.cap) => new Uint32Array(api.memory.buffer, ptr, len),
      };
    });
    return run(api, slots);
  });
}

function codeOf(table, key, label) {
  if (Object.hasOwn(table, key)) {
    return table[key];
  }
  throw new RangeError(`Unknown ${label}: ${String(key)}`);
}

function nameOf(list, code, label) {
  const name = list[code];
  if (name === undefined) {
    throw new RangeError(`Unexpected ${label}: ${String(code)}`);
  }
  return name;
}

function checkCount(raw, max, label) {
  const n = raw >>> 0;
  if (n === ERR || n > max) {
    throw new RangeError(`${label} failed`);
  }
  return n;
}

function checkOk(raw, label) {
  if (raw >>> 0 !== 1) {
    throw new RangeError(`${label} failed`);
  }
}

function makeInterner() {
  const map = new Map();
  const names = [];
  return {
    names,
    id: (val) => {
      let existing = map.get(val);
      if (existing === undefined) {
        existing = names.length;
        names.push(val);
        map.set(val, existing);
      }
      return existing;
    },
  };
}

function packRows(items, stride, row) {
  const words = new Uint32Array(items.length * stride);
  for (let i = 0; i < items.length; i += 1) {
    words.set(row(items[i], i), i * stride);
  }
  return words;
}

function packStrings(list) {
  const spans = new Uint32Array(list.length * 2);
  let at = 0;
  for (let i = 0; i < list.length; i += 1) {
    spans[i * 2] = at;
    spans[i * 2 + 1] = list[i].length;
    at += list[i].length;
  }
  const text = list.join("");
  return { text, specs: [strIn(text), u32In(spans)] };
}

function mapU32(view, off, len, fn) {
  const out = [];
  for (let i = 0; i < len; i += 1) {
    out.push(fn(view[off + i], i));
  }
  return out;
}

const boolsOf = (view, len) => mapU32(view, 0, len, (v) => v !== 0);
const numsOf = (view, off, len) => mapU32(view, off, len, (v) => v);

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
  const pushPairs = (obj) => {
    const entries = obj ? Object.entries(obj) : [];
    const start = spans.length / 2;
    for (const [k, v] of entries) {
      pushStr(k);
      pushStr(v);
    }
    return [start, entries.length];
  };
  const defWords = packRows(defs, MCP_DEF_WORDS, (def) => {
    const args = def.args ?? [];
    const argsStart = spans.length / 2;
    for (const arg of args) {
      pushStr(arg);
    }
    const [envStart, envLen] = pushPairs(def.env);
    const [hdrStart, hdrLen] = pushPairs(def.headers);
    return [
      codeOf(TRANSPORT_CODE, def.transport, "MCP transport"),
      def.command !== null && def.command !== undefined
        ? pushStr(def.command)
        : NONE,
      argsStart,
      args.length,
      def.url !== null && def.url !== undefined ? pushStr(def.url) : NONE,
      envStart,
      envLen,
      hdrStart,
      hdrLen,
      0,
    ];
  });
  return [
    strIn(strings.join("")),
    u32In(Uint32Array.from(spans)),
    u32In(defWords),
  ];
}

function standingCodeOf(standing) {
  if (typeof standing === "number") {
    return standing;
  }
  const key =
    standing.state === "conflict"
      ? `conflict:${String(standing.conflict)}`
      : standing.state;
  return codeOf(SKILL_STANDING_TO_CODE, key, "skill standing");
}

export function createMachineLibrary({ shared, withBuffer, withText }) {
  const arena = (specs, run) => withArena(withBuffer, specs, run);

  const strTransform = (fnName, text, dstCap, label) =>
    arena([strIn(text), u16Out(dstCap)], (api, [src, dst]) => {
      const n = checkCount(
        api[fnName](src.ptr, src.len, dst.ptr, dst.cap),
        dst.cap,
        label,
      );
      return dst.read(n);
    });

  // ---------------------------------------------------------------------------
  // L1: MCP pure rules
  // ---------------------------------------------------------------------------

  const mcpStripJsonc = (source) =>
    strTransform(
      "yuki_mcp_strip_jsonc",
      source,
      source.length + 1,
      "MCP JSONC strip",
    );

  function mcpCanonicalStdio(command, args) {
    if (command === null) {
      return { command: null, args: [...args] };
    }
    const { text, specs } = packStrings([command, ...args]);
    return arena([...specs, u32Out(4)], (api, [s, sp, out]) => {
      checkOk(
        api.yuki_mcp_canonical_stdio(
          s.ptr,
          s.len,
          sp.ptr,
          sp.len,
          0,
          1,
          args.length,
          out.ptr,
          4,
        ),
        "MCP canonical stdio",
      );
      const v = out.view(4);
      return v[0] === 0
        ? { command: null, args: [...args] }
        : { command: text.slice(v[1], v[1] + v[2]), args: args.slice(v[3]) };
    });
  }

  function mcpCompareDefs(defs, pairs) {
    if (pairs.length === 0) {
      return [];
    }
    const pairWords = packRows(pairs, 2, (p) => p);
    return arena(
      [...packMcpDefs(defs), u32In(pairWords), u32Out(pairs.length)],
      (api, [s, sp, d, p, out]) => {
        const n =
          api.yuki_mcp_compare_defs(
            s.ptr,
            s.len,
            sp.ptr,
            sp.len,
            d.ptr,
            d.len,
            p.ptr,
            p.len,
            pairs.length,
            out.ptr,
            out.cap,
          ) >>> 0;
        if (n !== pairs.length) {
          throw new RangeError("MCP compare defs failed");
        }
        return mapU32(out.view(n), 0, n, (bits) => ({
          sameLaunch: (bits & 1) !== 0,
          sameDefinition: (bits & 2) !== 0,
        }));
      },
    );
  }

  const mcpSameLaunch = (left, right) =>
    mcpCompareDefs([left, right], [[0, 1]])[0].sameLaunch;
  const mcpSameDefinition = (left, right) =>
    mcpCompareDefs([left, right], [[0, 1]])[0].sameDefinition;

  function mcpClusterFound(entries) {
    if (entries.length === 0) {
      return [];
    }
    const nameIds = makeInterner();
    const rtIds = makeInterner();
    const entryWords = packRows(entries, 4, (e, i) => [
      nameIds.id(e.name),
      rtIds.id(e.runtime),
      i,
      bit(e.skip),
    ]);
    return arena(
      [
        ...packMcpDefs(entries.map((e) => e.def)),
        u32In(entryWords),
        u32Out(entries.length * 6),
        u32Out(entries.length),
      ],
      (api, [s, sp, d, ent, outG, outI]) => {
        const gc = checkCount(
          api.yuki_mcp_cluster_found(
            s.ptr,
            s.len,
            sp.ptr,
            sp.len,
            d.ptr,
            d.len,
            ent.ptr,
            ent.len,
            entries.length,
            outG.ptr,
            outG.cap,
            outI.ptr,
            outI.cap,
          ),
          entries.length,
          "MCP cluster found",
        );
        const gView = outG.view(gc * 6);
        const iView = outI.view(entries.length);
        const groups = [];
        for (let g = 0; g < gc; g += 1) {
          const b = g * 6;
          groups.push({
            primaryIndex: gView[b + 1],
            fromIndices: numsOf(iView, gView[b + 2], gView[b + 3]),
            otherIndices: numsOf(iView, gView[b + 4], gView[b + 5]),
          });
        }
        return groups;
      },
    );
  }

  function mcpMatchCatalog(rows, found) {
    if (rows.length === 0) {
      return {
        rowMatches: [],
        consumedFrom: found.map((f) => f.from.map(() => false)),
        consumedOthers: found.map((f) => f.others.map(() => false)),
      };
    }
    const nameIds = makeInterner();
    const rtIds = makeInterner();
    const allDefs = [];
    const pushDef = (def) => {
      const idx = allDefs.length;
      allDefs.push(def);
      return idx;
    };
    const rowWords = packRows(rows, 2, (r) => [
      nameIds.id(r.name),
      pushDef(r.def),
    ]);
    const placeRts = [];
    const otherWords = [];
    const foundMeta = packRows(found, 6, (one) => {
      const fromStart = placeRts.length;
      for (const p of one.from) {
        placeRts.push(rtIds.id(p.runtime));
      }
      const otherStart = otherWords.length / 2;
      for (const o of one.others) {
        otherWords.push(rtIds.id(o.runtime), pushDef(o.def));
      }
      return [
        nameIds.id(one.name),
        pushDef(one.def),
        fromStart,
        one.from.length,
        otherStart,
        one.others.length,
      ];
    });
    const totalPlaces = placeRts.length;
    const totalOthers = otherWords.length / 2;
    const maxMatches = rows.length * Math.max(1, totalPlaces + totalOthers);

    return arena(
      [
        ...packMcpDefs(allDefs),
        u32In(rowWords),
        u32In(foundMeta),
        u32In(placeRts),
        u32In(otherWords),
        u32Out(rows.length * 4),
        u32Out(maxMatches * 3),
        u32Out(totalPlaces),
        u32Out(totalOthers),
      ],
      (api, [s, sp, d, rw, fm, fp, fo, outSum, outM, outCF, outCO]) => {
        const mc = checkCount(
          api.yuki_mcp_match_catalog(
            s.ptr,
            s.len,
            sp.ptr,
            sp.len,
            d.ptr,
            d.len,
            rw.ptr,
            rw.len,
            rows.length,
            fm.ptr,
            fm.len,
            found.length,
            fp.ptr,
            totalPlaces,
            fo.ptr,
            otherWords.length,
            outSum.ptr,
            rows.length * 4,
            outM.ptr,
            maxMatches * 3,
            outCF.ptr,
            totalPlaces,
            outCO.ptr,
            totalOthers,
          ),
          maxMatches,
          "MCP match catalog",
        );
        const sum = outSum.view(rows.length * 4);
        const mView = outM.view(mc * 3);
        const decodeRefs = (off, len) => {
          const out = [];
          for (let k = 0; k < len; k += 1) {
            const b = (off + k) * 3;
            out.push({
              foundIndex: mView[b],
              isOther: mView[b + 1] !== 0,
              localIndex: mView[b + 2],
            });
          }
          return out;
        };
        const rowMatches = [];
        for (let r = 0; r < rows.length; r += 1) {
          rowMatches.push({
            nativeOrigins: decodeRefs(sum[r * 4], sum[r * 4 + 1]),
            diffOrigins: decodeRefs(sum[r * 4 + 2], sum[r * 4 + 3]),
          });
        }
        const cfView = outCF.view(totalPlaces);
        const coView = outCO.view(totalOthers);
        const consumedFrom = [];
        const consumedOthers = [];
        for (let f = 0; f < found.length; f += 1) {
          consumedFrom.push(
            mapU32(
              cfView,
              foundMeta[f * 6 + 2],
              foundMeta[f * 6 + 3],
              (v) => v !== 0,
            ),
          );
          consumedOthers.push(
            mapU32(
              coView,
              foundMeta[f * 6 + 4],
              foundMeta[f * 6 + 5],
              (v) => v !== 0,
            ),
          );
        }
        return { rowMatches, consumedFrom, consumedOthers };
      },
    );
  }

  function mcpTomlIncompleteFilter(input) {
    const n = input.rowNames.length;
    const openIsMcp = input.openHeader?.[0] === "mcp_servers";
    const openName = input.openHeader?.[1];
    const matches = Uint32Array.from(input.rowNames, (name) =>
      bit(!input.isArray && openIsMcp && name === openName),
    );
    return arena([u32In(matches), u32Out(n)], (api, [m, out]) => {
      const flags = checkCount(
        api.yuki_mcp_toml_incomplete_filter(
          bit(input.isArray),
          bit(input.openHeader !== undefined),
          input.openHeader?.length ?? 0,
          bit(openIsMcp),
          m.ptr,
          n,
          n,
          out.ptr,
          n,
        ),
        ERR - 1,
        "MCP TOML incomplete filter",
      );
      return {
        keep: boolsOf(out.view(n), n),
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
    return arena(
      [strIn(raw), strIn(serverName), u32Out(lineBound * 2), u32Out(2)],
      (api, [r, nm, ranges, meta]) => {
        const keptCount = checkCount(
          api.yuki_mcp_toml_strip_server(
            r.ptr,
            r.len,
            nm.ptr,
            nm.len,
            ranges.ptr,
            lineBound * 2,
            meta.ptr,
            2,
          ),
          lineBound,
          "MCP TOML strip server",
        );
        const rv = ranges.view(keptCount * 2);
        const mv = meta.view(2);
        const eol = mv[1] !== 0 ? "\r\n" : "\n";
        const kept = [];
        for (let i = 0; i < keptCount; i += 1) {
          kept.push(raw.slice(rv[i * 2], rv[i * 2 + 1]));
        }
        const joined = kept.join(eol);
        let text = "";
        if (joined !== "") {
          text = joined.endsWith(eol) ? joined : `${joined}${eol}`;
        }
        return { text, removed: mv[0] !== 0 };
      },
    );
  }

  const mcpOwnsFile = (fileExists, fileWritable, runtimeEq, pathEq) =>
    shared.yuki_mcp_owns_file(
      bit(fileExists),
      bit(fileWritable),
      bit(runtimeEq),
      bit(pathEq),
    ) === 1;

  function mcpResolveTargets(targets) {
    if (targets.length === 0) {
      return [];
    }
    const rts = makeInterner();
    const words = packRows(targets, 3, (t) => [
      bit(t.isRuntimePrefix),
      bit(t.onPrimaryMachine),
      t.runtime !== undefined && t.runtime !== "" ? rts.id(t.runtime) : NONE,
    ]);
    return arena([u32In(words), u32Out(targets.length)], (api, [w, out]) => {
      const n = checkCount(
        api.yuki_mcp_resolve_targets(
          w.ptr,
          w.len,
          targets.length,
          out.ptr,
          targets.length,
        ),
        targets.length,
        "MCP resolve targets",
      );
      return mapU32(out.view(n), 0, n, (id) => rts.names[id]);
    });
  }

  function mcpPlanSync(input) {
    const rts = makeInterner();
    const ec = input.existing.length;
    const wc = input.wanted.length;
    const existingWords = packRows(input.existing, 5, (rec) => [
      rts.id(rec.runtime),
      bit(rec.nameMatchesRow),
      bit(rec.primaryExists),
      bit(rec.primaryWritable),
      bit(rec.fileMatchesPrimary),
    ]);
    const wantedWords = packRows(input.wanted, 7, (req) => [
      rts.id(req.runtime),
      bit(req.nativeOwned),
      bit(req.hasOwnershipRecord),
      bit(req.ownerSameServer),
      bit(req.ownerFileMatchesPrimary),
      bit(req.primaryExists),
      bit(req.primaryWritable),
    ]);
    return arena(
      [u32In(existingWords), u32In(wantedWords), u32Out(ec), u32Out(wc)],
      (api, [e, w, ow, oa]) => {
        checkOk(
          api.yuki_mcp_plan_sync(
            bit(input.rowEnabled),
            e.ptr,
            e.len,
            ec,
            w.ptr,
            w.len,
            wc,
            ow.ptr,
            ec,
            oa.ptr,
            wc,
          ),
          "MCP plan sync",
        );
        return {
          withdraw: mapU32(ow.view(ec), 0, ec, (c) =>
            nameOf(MCP_WITHDRAW_NAMES, c, "MCP withdraw code"),
          ),
          apply: mapU32(oa.view(wc), 0, wc, (c) =>
            nameOf(MCP_APPLY_NAMES, c, "MCP apply code"),
          ),
        };
      },
    );
  }

  function mcpPlanRemove(existing) {
    const ec = existing.length;
    if (ec === 0) {
      return [];
    }
    const words = packRows(existing, 3, (e) => [
      bit(e.primaryExists),
      bit(e.primaryWritable),
      bit(e.fileMatchesPrimary),
    ]);
    return arena([u32In(words), u32Out(ec)], (api, [w, out]) => {
      checkOk(
        api.yuki_mcp_plan_remove(w.ptr, w.len, ec, out.ptr, ec),
        "MCP plan remove",
      );
      return mapU32(out.view(ec), 0, ec, (c) =>
        nameOf(MCP_WITHDRAW_NAMES, c, "MCP remove code"),
      );
    });
  }

  const mcpDiskWriteDecision = (unread, hasMatch, sameDef) =>
    nameOf(
      MCP_DISK_DECISION_NAMES,
      shared.yuki_mcp_disk_write_decision(
        bit(unread),
        bit(hasMatch),
        bit(sameDef),
      ) >>> 0,
      "MCP disk write decision",
    );

  const mcpIsManagedKey = (key, format, transport) =>
    withText(
      0,
      key,
      "",
      (api, ptr) =>
        api.yuki_mcp_is_managed_key(
          ptr,
          key.length,
          bit(format === "codex"),
          bit(transport === "stdio"),
        ) === 1,
    );

  // ---------------------------------------------------------------------------
  // L2: Skills pure rules (strictly separate from MCP ownership)
  // ---------------------------------------------------------------------------

  function readFrontMatterRaw(text) {
    return arena(
      [strIn(text), u16Out(Math.max(16, text.length * 2 + 16)), u32Out(8)],
      (api, [src, out, meta]) => {
        checkOk(
          api.yuki_skill_frontmatter(
            src.ptr,
            src.len,
            out.ptr,
            out.cap,
            meta.ptr,
            8,
          ),
          "Skill frontmatter parser",
        );
        const m = meta.view(8);
        if (m[0] === 0 || m[0] === 2) {
          return {
            readable: m[0] === 0,
            name: undefined,
            description: undefined,
            nameHasNonAscii: false,
          };
        }
        if (m[0] !== 1) {
          throw new RangeError(
            `Unexpected skill frontmatter status: ${String(m[0])}`,
          );
        }
        return {
          readable: true,
          name: m[1] !== 0 ? out.read(m[3], m[2]) : undefined,
          description: m[4] !== 0 ? out.read(m[6], m[5]) : undefined,
          nameHasNonAscii: m[7] !== 0,
        };
      },
    );
  }

  function skillReadFrontMatter(text) {
    const { readable, name, description } = readFrontMatterRaw(text);
    return { readable, name, description };
  }

  const skillAsFolderName = (name) =>
    name.length === 0
      ? ""
      : strTransform(
          "yuki_skill_folder_name",
          name,
          name.length,
          "Skill folder name sanitization",
        );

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
    const resolvedName = arena(
      [strIn(asked), strIn(folder), u16Out(maxOut)],
      (api, [a, f, out]) => {
        const n =
          api.yuki_skill_identity(
            a.ptr,
            a.len,
            f.ptr,
            f.len,
            bit(front.readable),
            bit(hasAsked),
            override,
            out.ptr,
            out.cap,
          ) >>> 0;
        if (n === ERR) {
          return;
        }
        if (n > out.cap) {
          throw new RangeError("Skill identity name out of bounds");
        }
        return out.read(n);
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
    return arena(
      [strIn(a), strIn(b)],
      (api, [s1, s2]) =>
        api.yuki_skill_same_folder(
          s1.ptr,
          s1.len,
          s2.ptr,
          s2.len,
          bit(isWindows),
        ) === 1,
    );
  }

  function skillClassifyStanding(input) {
    const code =
      shared.yuki_skill_standing(
        codeOf(SKILL_LSTAT_CODE, input.lstatKind, "skill lstat kind"),
        bit(input.linkReadOk),
        bit(input.linkMatchesLibrary),
        codeOf(
          SKILL_MARKER_CODE,
          input.markerState ?? "unchecked",
          "skill marker state",
        ),
        bit(input.markerIdMatches),
      ) >>> 0;
    return { ...nameOf(SKILL_STANDING_DECODED, code, "skill standing code") };
  }

  function skillPlacementViewState(standing, kept) {
    const bits =
      shared.yuki_skill_placement_view(standingCodeOf(standing), bit(kept)) >>>
      0;
    return {
      state: nameOf(SKILL_VIEW_STATES, bits & 15, "skill placement view state"),
      conflict: SKILL_VIEW_CONFLICTS[(bits >>> 4) & 15] ?? null,
      detailKind: nameOf(
        SKILL_DETAIL_KINDS,
        (bits >>> 8) & 3,
        "skill placement detail kind",
      ),
    };
  }

  function skillPlaceStep(input) {
    const phaseCode = codeOf(
      PLACE_PHASE_CODE,
      input.phase,
      "skill place phase",
    );
    const errCode =
      input.errKind !== undefined &&
      Object.hasOwn(PLACE_ERR_CODE, input.errKind)
        ? PLACE_ERR_CODE[input.errKind]
        : 0;
    const code =
      shared.yuki_skill_place_step(
        phaseCode,
        standingCodeOf(input.standing),
        bit(input.rewrite),
        bit(input.libraryOk),
        bit(input.hasWithin),
        bit(input.withinOk),
        bit(input.hasAside),
        bit(input.isWindows),
        errCode,
      ) >>> 0;
    return nameOf(SKILL_PLACE_ACTIONS, code, "skill place action");
  }

  const skillRetractAction = (standing) =>
    nameOf(
      SKILL_RETRACT_ACTIONS,
      shared.yuki_skill_retract_action(standingCodeOf(standing)) >>> 0,
      "skill retract action",
    );

  function skillDedupNative(entries, roots) {
    if (entries.length === 0) {
      return [];
    }
    const wheres = makeInterner();
    const targets = makeInterner();
    const reals = makeInterner();
    const sharedRootNames = [];
    const rootWords = packRows(roots, 2, (r) => {
      if (r.readsShared) {
        sharedRootNames.push(r.runtime);
      }
      return [wheres.id(r.runtime), bit(r.readsShared)];
    });
    const entryWords = packRows(entries, 8, (e) => [
      wheres.id(e.where),
      bit(e.where === "agents"),
      targets.id(e.targetPathKey),
      reals.id(e.realPathKey),
      bit(e.isWithinShared),
      bit(e.skipAppliedOurs),
      bit(e.skipCatalogTaken),
      bit(e.skipLibraryOrCatalogCopy),
    ]);
    return arena(
      [
        u32In(entryWords),
        u32In(rootWords),
        u32Out(entries.length * 8),
        u32Out(entries.length),
        u32Out(entries.length),
      ],
      (api, [ent, rt, outG, outP, outRt]) => {
        const gc = checkCount(
          api.yuki_skill_dedup_native(
            ent.ptr,
            ent.len,
            entries.length,
            rt.ptr,
            rt.len,
            roots.length,
            outG.ptr,
            outG.cap,
            outP.ptr,
            outP.cap,
            outRt.ptr,
            outRt.cap,
          ),
          entries.length,
          "Skill dedup native",
        );
        const gView = outG.view(gc * 8);
        const pView = outP.view(entries.length);
        const rView = outRt.view(entries.length);
        const groups = [];
        for (let g = 0; g < gc; g += 1) {
          const b = g * 8;
          const inShared = gView[b + 2] !== 0;
          groups.push({
            firstEntryIndex: gView[b + 1],
            inShared,
            placeIndices: numsOf(pView, gView[b + 3], gView[b + 4]),
            nativeRuntimes: mapU32(
              rView,
              gView[b + 5],
              gView[b + 6],
              (id) => wheres.names[id],
            ),
            sharedRuntimes: inShared ? [...sharedRootNames] : [],
          });
        }
        return groups;
      },
    );
  }

  function skillPlanNativeSync(input) {
    const rts = makeInterner();
    const nat = Uint32Array.from(input.nativeRuntimes, rts.id);
    const shr = Uint32Array.from(input.sharedRuntimes, rts.id);
    const wan = Uint32Array.from(input.wantedRuntimes, rts.id);
    const rootRts = Uint32Array.from(input.rootRuntimes, rts.id);
    const app = Uint32Array.from(input.appliedRuntimes, rts.id);
    return arena(
      [
        u32In(nat),
        u32In(shr),
        u32In(wan),
        u32In(rootRts),
        u32In(app),
        u32Out(app.length),
        u32Out(wan.length),
      ],
      (api, [sNat, sShr, sWan, sRts, sApp, outRet, outPlc]) => {
        checkOk(
          api.yuki_skill_plan_native_sync(
            sNat.ptr,
            nat.length,
            sShr.ptr,
            shr.length,
            sWan.ptr,
            wan.length,
            sRts.ptr,
            rootRts.length,
            sApp.ptr,
            app.length,
            outRet.ptr,
            app.length,
            outPlc.ptr,
            wan.length,
          ),
          "Skill plan native sync",
        );
        const retView = outRet.view(app.length);
        const plcView = outPlc.view(wan.length);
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
      },
    );
  }

  function skillPlanPlacements(input) {
    const rts = makeInterner();
    const ac = input.agents.length;
    const rc = input.roots.length;
    const pc = input.projects.length;
    const agentWords = packRows(input.agents, 4, (a) => [
      bit(a.isRuntimePrefix),
      bit(a.exists),
      bit(a.onPrimaryMachine),
      a.runtime !== undefined ? rts.id(a.runtime) : NONE,
    ]);
    const rootWords = packRows(input.roots, 2, (r) => [
      rts.id(r.runtime),
      bit(r.readsShared),
    ]);
    const projWords = packRows(input.projects, 2, (p) => [
      bit(p.exists),
      p.localDirCount,
    ]);
    return arena(
      [
        u32In(agentWords),
        u32In(rootWords),
        u32In(projWords),
        u32Out(ac),
        u32Out(rc * 3),
        u32Out(ac),
        u32Out(pc),
      ],
      (api, [sAg, sRt, sPr, outLive, outUR, outUA, outPM]) => {
        const placedCount = checkCount(
          api.yuki_skill_plan_placements(
            sAg.ptr,
            sAg.len,
            ac,
            sRt.ptr,
            sRt.len,
            rc,
            bit(input.inShared),
            sPr.ptr,
            sPr.len,
            pc,
            outLive.ptr,
            ac,
            outUR.ptr,
            rc * 3,
            outUA.ptr,
            ac,
            outPM.ptr,
            pc,
          ),
          rc,
          "Skill plan placements",
        );
        const urView = outUR.view(placedCount * 3);
        const uaView = outUA.view(ac);
        const userPlacements = [];
        for (let u = 0; u < placedCount; u += 1) {
          userPlacements.push({
            rootIndex: urView[u * 3],
            agentIndices: numsOf(uaView, urView[u * 3 + 1], urView[u * 3 + 2]),
          });
        }
        return {
          liveAgentMask: boolsOf(outLive.view(ac), ac),
          userPlacements,
          projectMask: boolsOf(outPM.view(pc), pc),
        };
      },
    );
  }

  function skillKeptSurvivors(libraryPresent, standings) {
    const n = standings.length;
    if (n === 0) {
      return [];
    }
    return arena(
      [u32In(Uint32Array.from(standings, standingCodeOf)), u32Out(n)],
      (api, [codes, out]) => {
        checkOk(
          api.yuki_skill_kept_survivors(
            bit(libraryPresent),
            codes.ptr,
            n,
            n,
            out.ptr,
            n,
          ),
          "Skill kept survivors",
        );
        return boolsOf(out.view(n), n);
      },
    );
  }

  const skillExcludePattern = (path) =>
    path.length === 0
      ? ""
      : strTransform(
          "yuki_skill_exclude_pattern",
          path,
          path.length * 2 + 2,
          "Skill exclude pattern",
        );

  function skillExcludeBlock(text, prefix, entries) {
    const { text: entryText, specs } = packStrings(entries);
    const outCap =
      text.length +
      64 +
      entries.length * (prefix.length * 2 + 4) +
      entryText.length * 2 +
      16;
    return arena(
      [strIn(text), strIn(prefix), ...specs, u16Out(outCap)],
      (api, [t, p, e, sp, out]) => {
        const n = checkCount(
          api.yuki_skill_exclude_block(
            t.ptr,
            t.len,
            p.ptr,
            p.len,
            e.ptr,
            e.len,
            sp.ptr,
            sp.len,
            entries.length,
            out.ptr,
            out.cap,
          ),
          out.cap,
          "Skill exclude block",
        );
        return out.read(n);
      },
    );
  }

  const skillPreviewPathCheck = (path, allowEmpty = false) =>
    nameOf(
      SKILL_PREVIEW_PATH_RESULTS,
      withText(
        0,
        path,
        "",
        (api, ptr) =>
          api.yuki_skill_preview_path_check(
            ptr,
            path.length,
            bit(allowEmpty),
          ) >>> 0,
      ),
      "skill preview path check code",
    );

  const skillPreviewEntryCheck = (input) =>
    nameOf(
      SKILL_PREVIEW_ENTRY_RESULTS,
      shared.yuki_skill_preview_entry_check(
        bit(input.isLeaf),
        bit(input.exists),
        bit(input.isSymlink),
        bit(input.isDirectory),
        bit(input.isFile),
        input.sizeBytes ?? 0,
        input.maxBytes ?? 262_144,
        bit(input.hasNul),
      ) >>> 0,
      "skill preview entry check code",
    );

  function skillUpdateDecision(input) {
    const modeCode = codeOf(
      SKILL_UPDATE_MODE_CODE,
      input.mode,
      "skill update mode",
    );
    const code =
      shared.yuki_skill_update_decision(
        modeCode,
        bit(input.isGit),
        bit(input.edited),
        bit(input.replaceEdited),
        bit(input.hasHead),
        bit(input.headMatchesCommit),
        bit(input.hasSkillFile),
        bit(input.hashMatches),
      ) >>> 0;
    return nameOf(
      modeCode === 0 ? SKILL_LOOK_DECISIONS : SKILL_BRING_DECISIONS,
      code,
      "skill update decision code",
    );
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
