// Wasm adapter for native/core/ssh.blood:
// - SSH config pure parsing (dual-mode argument lexer, directives, Include, config blocks, ssh -G)
// - SSH management connection recovery, readiness poll/clock, and status phase rules
//
// Zero mutable business state across hosts; every unknown enum or Wasm error sentinel fails closed.

const ERR_SENTINEL = 4_294_967_295;
const SCRATCH_UNITS = 2048;
const SCRATCH_TOKENS = Math.floor((SCRATCH_UNITS + 1) / 2);
const SCRATCH_PREFIX = SCRATCH_TOKENS * 4;

// Lazy scratch for small ssh -G outputs (typical `ssh -G` is ~2-4 KiB / ~2000-4000 UTF-16 units).
const G_SCRATCH_UNITS = 6144;
const G_HEADER_WORDS = 16;
const G_LIST_WORDS = G_SCRATCH_UNITS + 16;
const G_PREFIX_BYTES = (G_HEADER_WORDS + G_LIST_WORDS) * 4 + 8;

const FAILURE_KIND = {
  "host-key": 0,
  auth: 1,
  refused: 2,
  "host-name": 3,
  unreachable: 4,
  timeout: 5,
  other: 6,
};

const CONNECTION_STATUS = {
  disconnected: 0,
  connecting: 1,
  deploying: 2,
  connected: 3,
  reconnecting: 4,
  "reconnection-failed": 5,
  "auth-failed": 6,
  error: 7,
};

const STRICT_CHECKING = ["ask", "accept-new", "yes", "no"];

function codeOf(table, value, label) {
  const code = Object.hasOwn(table, value) ? table[value] : undefined;
  if (code === undefined) {
    throw new RangeError(`Unknown ${label}: ${String(value)}`);
  }
  return code;
}

function modeCode(mode) {
  if (mode === "open-ssh") {
    return 0;
  }
  if (mode === "quoted-include") {
    return 1;
  }
  throw new RangeError(`Unknown SSH argument lexer mode: ${String(mode)}`);
}

function decodeTokens(data, lens, count, maxUnits) {
  if (count === ERR_SENTINEL || count > lens.length) {
    throw new RangeError("SSH argument lexer failed or overflowed output");
  }
  const args = [];
  let unit = 0;
  for (let i = 0; i < count; i += 1) {
    const len = lens[i];
    const next = unit + len;
    if (next > maxUnits) {
      throw new RangeError("SSH argument lexer token out of bounds");
    }
    args.push(data.toString("utf16le", unit * 2, next * 2));
    unit = next;
  }
  return args;
}

function sliceUtf16(data, start, len, maxUnits) {
  const end = start + len;
  if (end > maxUnits) {
    throw new RangeError("SSH parser span out of bounds");
  }
  return len === 0 ? "" : data.toString("utf16le", start * 2, end * 2);
}

function clampI32(value) {
  if (!Number.isInteger(value)) {
    throw new RangeError(`Expected integer index, got: ${String(value)}`);
  }
  if (value < -2_147_483_648) {
    return -2_147_483_648;
  }
  if (value > 2_147_483_647) {
    return 2_147_483_647;
  }
  return value;
}

function clampNonNegativeU32(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `Expected non-negative integer ${label}: ${String(value)}`,
    );
  }
  return value > ERR_SENTINEL ? ERR_SENTINEL : value;
}

function ladderWaitMs(api, delayIndex, ladder) {
  if (ladder.length === 0) {
    return 0;
  }
  const idx =
    api.yuki_ssh_ladder_index(clampI32(delayIndex), ladder.length) >>> 0;
  if (idx === ERR_SENTINEL || idx >= ladder.length) {
    return 0;
  }
  return ladder[idx] ?? 0;
}

function decodeSshG(input, header, portVal, lists) {
  const flags = header[0];
  const strict = STRICT_CHECKING[header[1]];
  if (strict === undefined) {
    throw new RangeError(
      `Unknown StrictHostKeyChecking code: ${String(header[1])}`,
    );
  }
  const maxUnits = input.length;
  const pick = (bit, idx) => {
    if ((flags & bit) === 0) {
      return;
    }
    const start = header[idx];
    const len = header[idx + 1];
    if (start + len > maxUnits) {
      throw new RangeError("SSH -G span out of bounds");
    }
    return input.slice(start, start + len);
  };
  const idCount = header[14];
  const khCount = header[15];
  if ((idCount + khCount) * 2 > lists.length) {
    throw new RangeError("SSH -G list count out of bounds");
  }
  const rawIdentityFiles = [];
  for (let i = 0; i < idCount; i += 1) {
    const start = lists[i * 2];
    const len = lists[i * 2 + 1];
    if (start + len > maxUnits) {
      throw new RangeError("SSH -G identityfile span out of bounds");
    }
    rawIdentityFiles.push(input.slice(start, start + len));
  }
  let knownHostsFiles = null;
  if ((flags & 64) !== 0) {
    knownHostsFiles = [];
    const base = idCount * 2;
    for (let i = 0; i < khCount; i += 1) {
      const start = lists[base + i * 2];
      const len = lists[base + i * 2 + 1];
      if (start + len > maxUnits) {
        throw new RangeError("SSH -G known_hosts span out of bounds");
      }
      knownHostsFiles.push(input.slice(start, start + len));
    }
  }
  return {
    host: pick(1, 2),
    hostname: pick(2, 4),
    user: pick(4, 6),
    rawPort: pick(8, 8),
    port: portVal,
    proxyCommand: pick(16, 10) ?? "",
    proxyJump: pick(32, 12) ?? "",
    rawIdentityFiles,
    knownHostsFiles,
    strictHostKeyChecking: strict,
  };
}

export function createSsh({ shared, allocate, withText, liveView, scratch }) {
  let lexerScratch = null;
  let gScratch = null;
  const dirOut = scratch(Uint32Array, 4);
  const sleepOut = scratch(Float64Array, 1);

  function ensureLexerScratch() {
    const memory = shared.memory;
    if (lexerScratch === null || lexerScratch.memory !== memory) {
      const ptr = allocate(shared, SCRATCH_PREFIX + SCRATCH_UNITS * 2);
      const liveMemory = shared.memory;
      lexerScratch = {
        memory: liveMemory,
        ptr,
        lens: liveView(
          () => new Uint32Array(shared.memory.buffer, ptr, SCRATCH_TOKENS),
        ),
        text: liveView(() =>
          Buffer.from(
            shared.memory.buffer,
            ptr + SCRATCH_PREFIX,
            SCRATCH_UNITS * 2,
          ),
        ),
      };
    }
    return lexerScratch;
  }

  function ensureGScratch() {
    const memory = shared.memory;
    if (gScratch === null || gScratch.memory !== memory) {
      const ptr = allocate(shared, G_PREFIX_BYTES + G_SCRATCH_UNITS * 2);
      const liveMemory = shared.memory;
      const portPtr = ptr + G_HEADER_WORDS * 4;
      const listPtr = portPtr + 8;
      gScratch = {
        memory: liveMemory,
        ptr,
        portPtr,
        listPtr,
        header: liveView(
          () => new Uint32Array(shared.memory.buffer, ptr, G_HEADER_WORDS),
        ),
        port: liveView(
          () => new Float64Array(shared.memory.buffer, portPtr, 1),
        ),
        lists: liveView(
          () => new Uint32Array(shared.memory.buffer, listPtr, G_LIST_WORDS),
        ),
        text: liveView(() =>
          Buffer.from(
            shared.memory.buffer,
            ptr + G_PREFIX_BYTES,
            G_SCRATCH_UNITS * 2,
          ),
        ),
      };
    }
    return gScratch;
  }

  function splitSshArguments(input, mode) {
    const code = modeCode(mode);
    if (input.length === 0) {
      return [];
    }
    if (input.length <= SCRATCH_UNITS) {
      const { ptr, lens, text } = ensureLexerScratch();
      const data = text();
      data.write(input, "utf16le");
      const count =
        shared.yuki_ssh_split_args(
          data.byteOffset,
          input.length,
          code,
          ptr,
          SCRATCH_TOKENS,
        ) >>> 0;
      return decodeTokens(text(), lens(), count, input.length);
    }
    const maxTokens = Math.floor((input.length + 1) / 2);
    return withText(maxTokens * 4, input, "", (api, ptr, data) => {
      const count =
        api.yuki_ssh_split_args(
          data.byteOffset,
          input.length,
          code,
          ptr,
          maxTokens,
        ) >>> 0;
      const lens = new Uint32Array(api.memory.buffer, ptr, maxTokens);
      const text = Buffer.from(
        api.memory.buffer,
        data.byteOffset,
        input.length * 2,
      );
      return decodeTokens(text, lens, count, input.length);
    });
  }

  function parseSshConfigDirective(line) {
    if (line.length === 0) {
      return null;
    }
    if (line.length <= SCRATCH_UNITS) {
      const { text } = ensureLexerScratch();
      const data = text();
      data.write(line, "utf16le");
      const out = dirOut();
      const matched =
        shared.yuki_ssh_parse_directive(
          data.byteOffset,
          line.length,
          out.byteOffset,
          4,
        ) >>> 0;
      if (matched === ERR_SENTINEL) {
        throw new RangeError("SSH directive parser failed");
      }
      if (matched === 0) {
        return null;
      }
      const bounds = dirOut();
      return {
        key: line.slice(bounds[0], bounds[1]).toLowerCase(),
        rawValue: line.slice(bounds[2], bounds[3]),
      };
    }
    return withText(16, line, "", (api, ptr, data) => {
      const matched =
        api.yuki_ssh_parse_directive(data.byteOffset, line.length, ptr, 4) >>>
        0;
      if (matched === ERR_SENTINEL) {
        throw new RangeError("SSH directive parser failed");
      }
      if (matched === 0) {
        return null;
      }
      const bounds = new Uint32Array(api.memory.buffer, ptr, 4);
      return {
        key: line.slice(bounds[0], bounds[1]).toLowerCase(),
        rawValue: line.slice(bounds[2], bounds[3]),
      };
    });
  }

  function parseSshIncludeDirective(line) {
    if (line.length === 0) {
      return null;
    }
    const maxSpanWords = Math.max(4, Math.floor((line.length + 1) / 2) * 2);
    if (line.length <= SCRATCH_UNITS && maxSpanWords <= SCRATCH_TOKENS) {
      const { ptr, lens, text } = ensureLexerScratch();
      const data = text();
      data.write(line, "utf16le");
      const count =
        shared.yuki_ssh_parse_include(
          data.byteOffset,
          line.length,
          ptr,
          SCRATCH_TOKENS,
        ) >>> 0;
      if (count === ERR_SENTINEL || count * 2 > SCRATCH_TOKENS) {
        throw new RangeError("SSH Include parser failed or overflowed");
      }
      if (count === 0) {
        return null;
      }
      const spans = lens();
      const buf = text();
      const args = [];
      for (let i = 0; i < count; i += 1) {
        args.push(sliceUtf16(buf, spans[i * 2], spans[i * 2 + 1], line.length));
      }
      return args;
    }
    return withText(maxSpanWords * 4, line, "", (api, ptr, data) => {
      const count =
        api.yuki_ssh_parse_include(
          data.byteOffset,
          line.length,
          ptr,
          maxSpanWords,
        ) >>> 0;
      if (count === ERR_SENTINEL || count * 2 > maxSpanWords) {
        throw new RangeError("SSH Include parser failed or overflowed");
      }
      if (count === 0) {
        return null;
      }
      const spans = new Uint32Array(api.memory.buffer, ptr, count * 2);
      const buf = Buffer.from(
        api.memory.buffer,
        data.byteOffset,
        line.length * 2,
      );
      const args = [];
      for (let i = 0; i < count; i += 1) {
        args.push(sliceUtf16(buf, spans[i * 2], spans[i * 2 + 1], line.length));
      }
      return args;
    });
  }

  function parseSshConfigBlocks(content) {
    if (content.length === 0) {
      return [];
    }
    const maxBlocks = Math.max(8, Math.floor(content.length / 6) + 2);
    const maxWords = Math.max(32, content.length * 3 + 16);
    // Align port float64 region to 8 bytes.
    const portsBytes = maxBlocks * 8;
    const prefixBytes = portsBytes + maxWords * 4;
    return withText(prefixBytes, content, "", (api, ptr, data) => {
      const u32Ptr = ptr + portsBytes;
      const blockCount =
        api.yuki_ssh_parse_config(
          data.byteOffset,
          content.length,
          u32Ptr,
          maxWords,
          ptr,
          maxBlocks,
        ) >>> 0;
      if (blockCount === ERR_SENTINEL || blockCount > maxBlocks) {
        throw new RangeError("SSH config parser failed or overflowed");
      }
      const ports = new Float64Array(api.memory.buffer, ptr, blockCount);
      const words = new Uint32Array(api.memory.buffer, u32Ptr, maxWords);
      const buf = Buffer.from(
        api.memory.buffer,
        data.byteOffset,
        content.length * 2,
      );
      const blocks = [];
      let cursor = 0;
      for (let b = 0; b < blockCount; b += 1) {
        if (cursor + 12 > maxWords) {
          throw new RangeError("SSH config block header out of bounds");
        }
        const flags = words[cursor];
        const aliasCount = words[cursor + 1];
        if (cursor + 12 + aliasCount * 2 > maxWords) {
          throw new RangeError("SSH config aliases out of bounds");
        }
        const aliases = [];
        const aliasBase = cursor + 12;
        for (let a = 0; a < aliasCount; a += 1) {
          aliases.push(
            sliceUtf16(
              buf,
              words[aliasBase + a * 2],
              words[aliasBase + a * 2 + 1],
              content.length,
            ),
          );
        }
        const block = { aliases };
        if ((flags & 1) !== 0) {
          block.hostname = sliceUtf16(
            buf,
            words[cursor + 2],
            words[cursor + 3],
            content.length,
          );
        }
        if ((flags & 2) !== 0) {
          block.port = ports[b];
        }
        if ((flags & 4) !== 0) {
          block.user = sliceUtf16(
            buf,
            words[cursor + 4],
            words[cursor + 5],
            content.length,
          );
        }
        if ((flags & 8) !== 0) {
          block.identityFile = sliceUtf16(
            buf,
            words[cursor + 6],
            words[cursor + 7],
            content.length,
          );
        }
        if ((flags & 16) !== 0) {
          block.proxyCommand = sliceUtf16(
            buf,
            words[cursor + 8],
            words[cursor + 9],
            content.length,
          );
        }
        if ((flags & 32) !== 0) {
          block.proxyJump = sliceUtf16(
            buf,
            words[cursor + 10],
            words[cursor + 11],
            content.length,
          );
        }
        blocks.push(block);
        cursor = aliasBase + aliasCount * 2;
      }
      return blocks;
    });
  }

  function parseSshGOutputRaw(stdout) {
    if (stdout.length <= G_SCRATCH_UNITS) {
      const s = ensureGScratch();
      const data = s.text();
      if (stdout.length > 0) {
        data.write(stdout, "utf16le");
      }
      const rc =
        shared.yuki_ssh_parse_g(
          data.byteOffset,
          stdout.length,
          s.ptr,
          G_HEADER_WORDS,
          s.portPtr,
          1,
          s.listPtr,
          G_LIST_WORDS,
        ) >>> 0;
      if (rc === ERR_SENTINEL) {
        throw new RangeError("SSH -G parser failed or overflowed");
      }
      return decodeSshG(stdout, s.header(), s.port()[0], s.lists());
    }
    const listWords = Math.max(32, stdout.length + 16);
    const prefixBytes = G_HEADER_WORDS * 4 + 8 + listWords * 4;
    return withText(prefixBytes, stdout, "", (api, ptr, data) => {
      const portPtr = ptr + G_HEADER_WORDS * 4;
      const listPtr = portPtr + 8;
      const rc =
        api.yuki_ssh_parse_g(
          data.byteOffset,
          stdout.length,
          ptr,
          G_HEADER_WORDS,
          portPtr,
          1,
          listPtr,
          listWords,
        ) >>> 0;
      if (rc === ERR_SENTINEL) {
        throw new RangeError("SSH -G parser failed or overflowed");
      }
      const header = new Uint32Array(api.memory.buffer, ptr, G_HEADER_WORDS);
      const portVal = new Float64Array(api.memory.buffer, portPtr, 1)[0];
      const lists = new Uint32Array(api.memory.buffer, listPtr, listWords);
      return decodeSshG(stdout, header, portVal, lists);
    });
  }

  function sshIsRetryableFailureKind(kind) {
    return (
      shared.yuki_ssh_is_retryable_kind(
        codeOf(FAILURE_KIND, kind, "SshFailureKind"),
      ) === 1
    );
  }

  function sshNextLadderDelayMs(delayIndex, ladder) {
    return ladderWaitMs(shared, delayIndex, ladder);
  }

  function sshAttemptFailure(input) {
    const kindCode = codeOf(FAILURE_KIND, input.kind, "SshFailureKind");
    const attemptsIn = clampNonNegativeU32(input.attempts, "attempts");
    const attempts = input.attempts + 1;
    const code =
      shared.yuki_ssh_attempt_failure(
        attemptsIn,
        Number(input.retryable),
        kindCode,
        input.ladder.length,
      ) >>> 0;
    if (code === 0) {
      return { action: "stop", nextStatus: "auth-failed", attempts };
    }
    if (code === 1) {
      return { action: "stop", nextStatus: "error", attempts };
    }
    if (code === 2) {
      return {
        action: "exhausted",
        nextStatus: "reconnection-failed",
        attempts,
      };
    }
    if (code === 3) {
      return {
        action: "retry",
        nextStatus: "reconnecting",
        attempts,
        nextDelayIndex: input.delayIndex + 1,
        waitMs: ladderWaitMs(shared, input.delayIndex, input.ladder),
      };
    }
    throw new RangeError(`Unknown sshAttemptFailure code: ${String(code)}`);
  }

  function sshConnectionDrop(input) {
    const code =
      shared.yuki_ssh_connection_drop(
        input.eventGeneration,
        input.currentGeneration,
        Number(input.want),
      ) >>> 0;
    if (code === 0) {
      return { action: "ignore" };
    }
    const nextGeneration = input.currentGeneration + 1;
    if (code === 1) {
      return { action: "torn-down", nextGeneration };
    }
    if (code === 2) {
      return {
        action: "retry",
        nextGeneration,
        nextDelayIndex: input.delayIndex + 1,
        waitMs: ladderWaitMs(shared, input.delayIndex, input.ladder),
      };
    }
    throw new RangeError(`Unknown sshConnectionDrop code: ${String(code)}`);
  }

  function sshClockRemainingMs(leftMs, sinceMs, running, nowMs) {
    return shared.yuki_ssh_clock_remaining(
      leftMs,
      sinceMs,
      Number(running),
      nowMs,
    );
  }

  function sshReadyPoll(input) {
    const out = sleepOut();
    const code =
      shared.yuki_ssh_ready_poll(
        input.eventGeneration,
        input.currentGeneration,
        Number(input.checkOk),
        Number(input.declined),
        Number(input.masterEnded),
        input.clockLeftMs,
        input.clockSinceMs,
        Number(input.clockRunning),
        input.nowMs,
        input.pollMs,
        out.byteOffset,
        1,
      ) >>> 0;
    if (code === 0) {
      return { action: "stale" };
    }
    if (code === 1) {
      return { action: "ready" };
    }
    if (code === 2) {
      return { action: "declined" };
    }
    if (code === 3) {
      return { action: "master-ended" };
    }
    if (code === 4) {
      return { action: "timeout" };
    }
    if (code === 5) {
      return { action: "sleep", sleepMs: sleepOut()[0] };
    }
    throw new RangeError(`Unknown sshReadyPoll code: ${String(code)}`);
  }

  function sshStatusFlags(status) {
    const mask =
      shared.yuki_ssh_status_flags(
        codeOf(CONNECTION_STATUS, status, "SshConnectionStatus"),
      ) >>> 0;
    return {
      kept: (mask & 1) !== 0,
      beingMade: (mask & 2) !== 0,
      promotesToDeploying: (mask & 4) !== 0,
    };
  }

  return {
    splitSshArguments,
    parseSshConfigDirective,
    parseSshIncludeDirective,
    parseSshConfigBlocks,
    parseSshGOutputRaw,
    sshIsRetryableFailureKind,
    sshNextLadderDelayMs,
    sshAttemptFailure,
    sshConnectionDrop,
    sshClockRemainingMs,
    sshReadyPoll,
    sshStatusFlags,
  };
}
