const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const OP_KEEP = 0;
const OP_DELETE = 1;
const OP_INSERT = 2;

// Minimal, dependency-free WebAssembly assembler for the Myers O(ND) kernel.
function buildMyersWasm() {
  const bytes = [];
  const u8 = (b) => bytes.push(b & 0xff);
  const uleb = (v) => {
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      bytes.push(b);
    } while (v !== 0);
  };
  const sleb = (v) => {
    let more = true;
    while (more) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      bytes.push(b);
    }
  };
  const section = (id, fn) => {
    u8(id);
    const body = [];
    const saved = bytes.length;
    fn(body);
    const content = bytes.splice(saved);
    uleb(content.length);
    for (let i = 0; i < content.length; i++) bytes.push(content[i]);
  };

  // Magic + version
  bytes.push(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);

  // Type section: (8 x i32) -> i32
  section(1, () => {
    uleb(1);
    u8(0x60);
    uleb(8);
    for (let i = 0; i < 8; i++) u8(0x7f);
    uleb(1);
    u8(0x7f);
  });

  // Import section: env.mem (memory, min 1024 pages = 64 MiB)
  section(2, () => {
    uleb(1);
    uleb(3); bytes.push(0x65, 0x6e, 0x76); // "env"
    uleb(3); bytes.push(0x6d, 0x65, 0x6d); // "mem"
    u8(0x02); // memory
    u8(0x00); // no max
    uleb(1024);
  });

  // Function section: 1 func of type 0
  section(3, () => {
    uleb(1);
    uleb(0);
  });

  // Export section: "myers" -> func 0
  section(7, () => {
    uleb(1);
    uleb(5); bytes.push(0x6d, 0x79, 0x65, 0x72, 0x73);
    u8(0x00);
    uleb(0);
  });

  // Code section
  // Params: 0:oldLen, 1:newLen, 2:oldPtr, 3:newPtr, 4:vPtr, 5:tracePtr, 6:traceCap, 7:resPtr
  // Locals: 8:maxEdit, 9:offset, 10:vSize, 11:i, 12:x, 13:y, 14:targetK, 15:base,
  //         16:kMin, 17:kMax, 18:d, 19:kStart, 20:kEnd, 21:k, 22:idx, 23:traceIdx,
  //         24:removeX, 25:addX, 26:byDel, 27:byIns, 28:isIns, 29:curX, 30:curY
  const P_OLD_LEN = 0, P_NEW_LEN = 1, P_OLD_PTR = 2, P_NEW_PTR = 3, P_V_PTR = 4, P_TRACE_PTR = 5, P_TRACE_CAP = 6, P_RES_PTR = 7;
  const L_MAX_EDIT = 8, L_OFFSET = 9, L_V_SIZE = 10, L_I = 11, L_X = 12, L_Y = 13, L_TARGET_K = 14, L_BASE = 15;
  const L_K_MIN = 16, L_K_MAX = 17, L_D = 18, L_K_START = 19, L_K_END = 20, L_K = 21, L_IDX = 22, L_TRACE_IDX = 23;
  const L_REM_X = 24, L_ADD_X = 25, L_BY_DEL = 26, L_BY_INS = 27, L_IS_INS = 28, L_CUR_X = 29, L_CUR_Y = 30;

  const get = (l) => { u8(0x20); uleb(l); };
  const set = (l) => { u8(0x21); uleb(l); };
  const tee = (l) => { u8(0x22); uleb(l); };
  const i32 = (v) => { u8(0x41); sleb(v); };
  const load = (off = 0) => { u8(0x28); uleb(2); uleb(off); };
  const store = (off = 0) => { u8(0x36); uleb(2); uleb(off); };
  const add = () => u8(0x6a);
  const sub = () => u8(0x6b);
  const shl = () => u8(0x74);
  const shrS = () => u8(0x75);
  const or = () => u8(0x72);
  const and = () => u8(0x71);
  const eq = () => u8(0x46);
  const ne = () => u8(0x47);
  const ltS = () => u8(0x48);
  const gtS = () => u8(0x4a);
  const leS = () => u8(0x4c);
  const geS = () => u8(0x4e);
  const block = () => { u8(0x02); u8(0x40); };
  const loop = () => { u8(0x03); u8(0x40); };
  const ifVoid = () => { u8(0x04); u8(0x40); };
  const elseOp = () => u8(0x05);
  const end = () => u8(0x0b);
  const br = (d) => { u8(0x0c); uleb(d); };
  const brIf = (d) => { u8(0x0d); uleb(d); };
  const ret = () => u8(0x0f);

  // Helper: load i32 at (basePtr + ((index) << 2))
  const loadAt = (ptrLocal, indexExpr) => {
    get(ptrLocal);
    indexExpr();
    i32(2); shl(); add(); load(0);
  };
  const storeAt = (ptrLocal, indexExpr, valExpr) => {
    get(ptrLocal);
    indexExpr();
    i32(2); shl(); add();
    valExpr();
    store(0);
  };

  section(10, () => {
    uleb(1); // 1 body
    const bodyStart = bytes.length;
    uleb(1); uleb(23); u8(0x7f); // 23 i32 locals (8..30)

    // maxEdit = oldLen + newLen; offset = maxEdit + 1; vSize = 2 * maxEdit + 3
    get(P_OLD_LEN); get(P_NEW_LEN); add(); tee(L_MAX_EDIT);
    i32(1); add(); set(L_OFFSET);
    get(L_MAX_EDIT); i32(1); shl(); i32(3); add(); set(L_V_SIZE);

    // init v[0..vSize-1] = -2
    i32(0); set(L_I);
    block(); loop();
      get(L_I); get(L_V_SIZE); geS(); brIf(1);
      storeAt(P_V_PTR, () => get(L_I), () => i32(-2));
      get(L_I); i32(1); add(); set(L_I);
      br(0);
    end(); end();

    // d = 0: x = -1, y = -1
    i32(-1); set(L_X);
    i32(-1); set(L_Y);
    block(); loop();
      loadAt(P_OLD_PTR, () => { get(L_X); i32(1); add(); });
      loadAt(P_NEW_PTR, () => { get(L_Y); i32(1); add(); });
      ne(); brIf(1);
      get(L_X); i32(1); add(); set(L_X);
      get(L_Y); i32(1); add(); set(L_Y);
      br(0);
    end(); end();

    // v[offset] = x; trace[0] = x + 1
    storeAt(P_V_PTR, () => get(L_OFFSET), () => get(L_X));
    storeAt(P_TRACE_PTR, () => i32(0), () => { get(L_X); i32(1); add(); });

    // if (x + 1 >= oldLen && y + 1 >= newLen) { res[0]=0; res[1]=0; return 0; }
    get(L_X); i32(1); add(); get(P_OLD_LEN); geS();
    ifVoid();
      get(L_Y); i32(1); add(); get(P_NEW_LEN); geS();
      ifVoid();
        get(P_RES_PTR); i32(0); store(0);
        get(P_RES_PTR); i32(0); store(4);
        i32(0); ret();
      end();
    end();

    // targetK = oldLen - newLen; base = 1; kMin = 0; kMax = 0; d = 1
    get(P_OLD_LEN); get(P_NEW_LEN); sub(); set(L_TARGET_K);
    i32(1); set(L_BASE);
    i32(0); set(L_K_MIN);
    i32(0); set(L_K_MAX);
    i32(1); set(L_D);

    // for d = 1 .. maxEdit
    block(); loop();
      get(L_D); get(L_MAX_EDIT); gtS(); brIf(1);

      // if (base + d + 1 > traceCap) return -1
      get(L_BASE); get(L_D); add(); i32(1); add(); get(P_TRACE_CAP); gtS();
      ifVoid();
        i32(-1); ret();
      end();

      // kStart = max(-d, kMin - 1)
      get(L_K_MIN); i32(1); sub(); set(L_K_START);
      get(L_K_START); i32(0); get(L_D); sub(); ltS();
      ifVoid(); i32(0); get(L_D); sub(); set(L_K_START); end();

      // kEnd = min(d, kMax + 1)
      get(L_K_MAX); i32(1); add(); set(L_K_END);
      get(L_K_END); get(L_D); gtS();
      ifVoid(); get(L_D); set(L_K_END); end();

      // v[offset + kStart - 1] = -2; v[offset + kEnd + 1] = -2
      storeAt(P_V_PTR, () => { get(L_OFFSET); get(L_K_START); add(); i32(1); sub(); }, () => i32(-2));
      storeAt(P_V_PTR, () => { get(L_OFFSET); get(L_K_END); add(); i32(1); add(); }, () => i32(-2));

      // idx = offset + kStart; traceIdx = base + ((kStart + d) >> 1); k = kStart
      get(L_OFFSET); get(L_K_START); add(); set(L_IDX);
      get(L_BASE); get(L_K_START); get(L_D); add(); i32(1); shrS(); add(); set(L_TRACE_IDX);
      get(L_K_START); set(L_K);

      // inner k loop
      block(); loop();
        get(L_K); get(L_K_END); gtS(); brIf(1);

        loadAt(P_V_PTR, () => { get(L_IDX); i32(1); sub(); }); set(L_REM_X);
        loadAt(P_V_PTR, () => { get(L_IDX); i32(1); add(); }); set(L_ADD_X);

        // byDel = (removeX != -2 && removeX + 1 < oldLen) ? removeX + 1 : -2
        i32(-2); set(L_BY_DEL);
        get(L_REM_X); i32(-2); ne();
        ifVoid();
          get(L_REM_X); i32(1); add(); get(P_OLD_LEN); ltS();
          ifVoid();
            get(L_REM_X); i32(1); add(); set(L_BY_DEL);
          end();
        end();

        // byIns = (addX != -2 && addX - k < newLen) ? addX : -2
        i32(-2); set(L_BY_INS);
        get(L_ADD_X); i32(-2); ne();
        ifVoid();
          get(L_ADD_X); get(L_K); sub(); get(P_NEW_LEN); ltS();
          ifVoid();
            get(L_ADD_X); set(L_BY_INS);
          end();
        end();

        // if (byDel < -1 && byIns < -1) v[idx] = -2
        get(L_BY_DEL); i32(-1); ltS();
        get(L_BY_INS); i32(-1); ltS();
        and();
        ifVoid();
          storeAt(P_V_PTR, () => get(L_IDX), () => i32(-2));
        elseOp();
          // isIns = byDel < byIns
          get(L_BY_DEL); get(L_BY_INS); ltS(); tee(L_IS_INS);
          ifVoid();
            get(L_BY_INS); set(L_CUR_X);
          elseOp();
            get(L_BY_DEL); set(L_CUR_X);
          end();
          get(L_CUR_X); get(L_K); sub(); set(L_CUR_Y);

          // snake
          block(); loop();
            loadAt(P_OLD_PTR, () => { get(L_CUR_X); i32(1); add(); });
            loadAt(P_NEW_PTR, () => { get(L_CUR_Y); i32(1); add(); });
            ne(); brIf(1);
            get(L_CUR_X); i32(1); add(); set(L_CUR_X);
            get(L_CUR_Y); i32(1); add(); set(L_CUR_Y);
            br(0);
          end(); end();

          // v[idx] = curX; trace[traceIdx] = (curX + 1) | (isIns << 30)
          storeAt(P_V_PTR, () => get(L_IDX), () => get(L_CUR_X));
          storeAt(P_TRACE_PTR, () => get(L_TRACE_IDX), () => {
            get(L_CUR_X); i32(1); add();
            get(L_IS_INS); i32(30); shl();
            or();
          });

          // if (curX + 1 >= oldLen && k == targetK) { res[0]=d; res[1]=k; return 0; }
          get(L_CUR_X); i32(1); add(); get(P_OLD_LEN); geS();
          ifVoid();
            get(L_K); get(L_TARGET_K); eq();
            ifVoid();
              get(P_RES_PTR); get(L_D); store(0);
              get(P_RES_PTR); get(L_K); store(4);
              i32(0); ret();
            end();
          end();
        end();

        // k += 2; idx += 2; traceIdx += 1
        get(L_K); i32(2); add(); set(L_K);
        get(L_IDX); i32(2); add(); set(L_IDX);
        get(L_TRACE_IDX); i32(1); add(); set(L_TRACE_IDX);
        br(0);
      end(); end();

      // trim kStart / kEnd
      block(); loop();
        get(L_K_START); get(L_K_END); gtS(); brIf(1);
        loadAt(P_V_PTR, () => { get(L_OFFSET); get(L_K_START); add(); });
        i32(-2); ne(); brIf(1);
        get(L_K_START); i32(2); add(); set(L_K_START);
        br(0);
      end(); end();

      block(); loop();
        get(L_K_END); get(L_K_START); ltS(); brIf(1);
        loadAt(P_V_PTR, () => { get(L_OFFSET); get(L_K_END); add(); });
        i32(-2); ne(); brIf(1);
        get(L_K_END); i32(2); sub(); set(L_K_END);
        br(0);
      end(); end();

      get(L_K_START); set(L_K_MIN);
      get(L_K_END); set(L_K_MAX);
      get(L_BASE); get(L_D); add(); i32(1); add(); set(L_BASE);
      get(L_D); i32(1); add(); set(L_D);
      br(0);
    end(); end();

    i32(-2);
    end(); // func end

    const body = bytes.splice(bodyStart);
    uleb(body.length);
    for (let i = 0; i < body.length; i++) bytes.push(body[i]);
  });

  return new Uint8Array(bytes);
}

const wasmMemory = new WebAssembly.Memory({ initial: 1024 });
const wasmModule = new WebAssembly.Module(buildMyersWasm());
const wasmInstance = new WebAssembly.Instance(wasmModule, { env: { mem: wasmMemory } });
const wasmMyers = wasmInstance.exports.myers;
let memI32 = new Int32Array(wasmMemory.buffer);

function ensureMemoryInts(neededInts) {
  const curInts = memI32.length;
  if (neededInts <= curInts) return;
  const neededBytes = neededInts * 4;
  const pages = Math.ceil((neededBytes - wasmMemory.buffer.byteLength) / 65536);
  if (pages > 0) wasmMemory.grow(pages);
  memI32 = new Int32Array(wasmMemory.buffer);
}

function splitLines(text) {
  const len = text.length;
  if (len === 0) return [];
  const lines = [];
  let pos = 0;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      lines.push(text.slice(pos));
      break;
    }
    lines.push(text.slice(pos, nl + 1));
    pos = nl + 1;
  }
  return lines;
}

function myersWasm(oldMidLen, newMidLen, a, b, prefix) {
  if (oldMidLen === 0 && newMidLen === 0) return [];

  const maxEdit = oldMidLen + newMidLen;
  const vSize = 2 * maxEdit + 3;

  // Memory layout (in i32 indices):
  // [0..1]: res (finalD, finalK)
  // [2 .. 2 + oldMidLen]: oldIds + sentinel
  // [newIdx .. newIdx + newMidLen]: newIds + sentinel
  // [vIdx .. vIdx + vSize - 1]: v
  // [traceIdx ..]: trace
  const oldIdx = 2;
  const newIdx = oldIdx + oldMidLen + 1;
  const vIdx = newIdx + newMidLen + 1;
  const traceIdx = vIdx + vSize;

  ensureMemoryInts(traceIdx + 65536);

  const lineMap = new Map();
  let nextId = 1;
  for (let i = 0; i < oldMidLen; i++) {
    const line = a[prefix + i];
    let id = lineMap.get(line);
    if (id === undefined) {
      id = nextId++;
      lineMap.set(line, id);
    }
    memI32[oldIdx + i] = id;
  }
  memI32[oldIdx + oldMidLen] = -1;

  for (let i = 0; i < newMidLen; i++) {
    const line = b[prefix + i];
    let id = lineMap.get(line);
    if (id === undefined) {
      id = nextId++;
      lineMap.set(line, id);
    }
    memI32[newIdx + i] = id;
  }
  memI32[newIdx + newMidLen] = -2;

  while (true) {
    const traceCapInts = memI32.length - traceIdx;
    const rc = wasmMyers(
      oldMidLen,
      newMidLen,
      oldIdx << 2,
      newIdx << 2,
      vIdx << 2,
      traceIdx << 2,
      traceCapInts,
      0
    );
    if (rc === 0) break;
    if (rc === -1) {
      ensureMemoryInts(memI32.length * 2);
      continue;
    }
    throw new Error('makefun-diff: search ended without reaching both ends');
  }

  const finalD = memI32[0];
  const finalK = memI32[1];

  const revKinds = [];
  const revCounts = [];
  let lastKind = -1;

  let d = finalD;
  let k = finalK;
  let base = (d * (d + 1)) >> 1;
  while (d > 0) {
    const packed = memI32[traceIdx + base + ((k + d) >> 1)];
    const isInsert = (packed >>> 30) & 1;
    const xEnd = (packed & 0x3fffffff) - 1;
    const prevK = isInsert ? k + 1 : k - 1;
    const prevBase = base - d;
    const prevX = (memI32[traceIdx + prevBase + ((prevK + d - 1) >> 1)] & 0x3fffffff) - 1;
    const xStart = isInsert ? prevX : prevX + 1;
    const common = xEnd - xStart;
    if (common > 0) {
      if (lastKind === OP_KEEP) {
        revCounts[revCounts.length - 1] += common;
      } else {
        revKinds.push(OP_KEEP);
        revCounts.push(common);
        lastKind = OP_KEEP;
      }
    }
    const editKind = isInsert ? OP_INSERT : OP_DELETE;
    if (lastKind === editKind) {
      revCounts[revCounts.length - 1]++;
    } else {
      revKinds.push(editKind);
      revCounts.push(1);
      lastKind = editKind;
    }
    d--;
    k = prevK;
    base = prevBase;
  }
  const x0 = (memI32[traceIdx] & 0x3fffffff) - 1;
  if (x0 + 1 > 0) {
    if (lastKind === OP_KEEP) {
      revCounts[revCounts.length - 1] += x0 + 1;
    } else {
      revKinds.push(OP_KEEP);
      revCounts.push(x0 + 1);
    }
  }

  const runs = new Array(revKinds.length);
  for (let i = revKinds.length - 1, j = 0; i >= 0; i--, j++) {
    runs[j] = { kind: revKinds[i], count: revCounts[i] };
  }
  return runs;
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: expected { old, new } strings');
  }

  const a = splitLines(input.old);
  const b = splitLines(input.new);
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const oldMidLen = n - prefix - suffix;
  const newMidLen = m - prefix - suffix;

  if (oldMidLen === 0 && newMidLen === 0) {
    return `${FORMAT} old=${n} new=${m} hunks=0 deleted=0 inserted=0\n`;
  }

  const midRuns = myersWasm(oldMidLen, newMidLen, a, b, prefix);

  const changes = [];
  let o = prefix;
  let p = prefix;
  let deleted = 0;
  let inserted = 0;

  for (let i = 0; i < midRuns.length; i++) {
    const r = midRuns[i];
    if (r.kind === OP_KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === OP_DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) {
      h.push(c);
    } else {
      hunks.push([c]);
    }
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o > CONTEXT ? first.o - CONTEXT : 0;
    const newStart = first.p - (first.o - oldStart);
    const remAfter = n - (last.o + last.dels);
    const after = remAfter < CONTEXT ? remAfter : CONTEXT;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        const line = a[at];
        out.push(line.charCodeAt(line.length - 1) === 10 ? '=' + line : '=' + line + '\n%\n');
      }
      for (let i = 0; i < c.dels; i++) {
        const line = a[c.o + i];
        out.push(line.charCodeAt(line.length - 1) === 10 ? '-' + line : '-' + line + '\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        const line = b[c.p + i];
        out.push(line.charCodeAt(line.length - 1) === 10 ? '+' + line : '+' + line + '\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      const line = a[at];
      out.push(line.charCodeAt(line.length - 1) === 10 ? '=' + line : '=' + line + '\n%\n');
    }
  }
  return out.join('');
}
