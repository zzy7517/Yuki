const ERR_SENTINEL = 4_294_967_295;
const SCRATCH_UNITS = 2048;
const SCRATCH_TOKENS = Math.floor((SCRATCH_UNITS + 1) / 2);
const SCRATCH_PREFIX = SCRATCH_TOKENS * 4;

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

export function createSshLexer({ shared, allocate, withText, liveView }) {
  let scratch = null;

  function ensureScratch() {
    if (scratch === null) {
      const ptr = allocate(shared, SCRATCH_PREFIX + SCRATCH_UNITS * 2);
      scratch = {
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
    return scratch;
  }

  return function splitSshArguments(input, mode) {
    const code = modeCode(mode);
    if (input.length === 0) {
      return [];
    }
    if (input.length <= SCRATCH_UNITS) {
      const { ptr, lens, text } = ensureScratch();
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
  };
}
