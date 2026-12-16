export const SCRIPT_MAX_LOG_BYTES = 16 * 1024;
export const SCRIPT_CHILD_HEAP_MIB = 64;
const SCRIPT_MAX_STDIN_LINE_BYTES = 16 * 1024 * 1024;

const VM_SETUP_SOURCE = String.raw`
return (rawBridge, toolsJson, argsJson, maxBufferBytes) => {
  const _Object = Object;
  const _Array = Array;
  const _Promise = Promise;
  const _Error = Error;
  const _TypeError = TypeError;
  const _RangeError = RangeError;
  const _Number = Number;
  const _String = String;
  const _MathMax = Math.max;
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _Proxy = Proxy;
  const _Reflect = Reflect;
  const _FinalizationRegistry = FinalizationRegistry;
  const _ArrayBuffer = ArrayBuffer;
  const _SharedArrayBuffer = typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : null;

  let activeBufferBytes = 0;
  const bufferRegistry = new _FinalizationRegistry((bytes) => {
    activeBufferBytes = _MathMax(0, activeBufferBytes - bytes);
  });
  const trackedSizes = new WeakMap();
  const chargeBuffer = (buffer, byteLength) => {
    if (!_Number.isFinite(byteLength) || byteLength < 0) return;
    if (byteLength > maxBufferBytes || activeBufferBytes + byteLength > maxBufferBytes) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
    const previous = trackedSizes.get(buffer) ?? 0;
    const delta = byteLength - previous;
    if (delta > 0 && activeBufferBytes + delta > maxBufferBytes) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
    activeBufferBytes = _MathMax(0, activeBufferBytes + delta);
    trackedSizes.set(buffer, byteLength);
    if (previous === 0) {
      bufferRegistry.register(buffer, byteLength);
    }
  };
  const assertCanAllocate = (byteLength) => {
    if (
      typeof byteLength === "number" &&
      _Number.isFinite(byteLength) &&
      byteLength >= 0 &&
      (byteLength > maxBufferBytes || activeBufferBytes + byteLength > maxBufferBytes)
    ) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
  };

  const WrappedArrayBuffer = new _Proxy(_ArrayBuffer, {
    construct(target, argList, newTarget) {
      const byteLength = _Number(argList[0] ?? 0);
      const maxOpt =
        argList[1] && typeof argList[1] === "object" && typeof argList[1].maxByteLength === "number"
          ? _Number(argList[1].maxByteLength)
          : byteLength;
      assertCanAllocate(_MathMax(byteLength, maxOpt));
      const buf = _Reflect.construct(target, argList, newTarget);
      chargeBuffer(buf, buf.byteLength);
      return buf;
    },
  });
  try {
    _Object.defineProperty(_ArrayBuffer.prototype, "constructor", {
      value: WrappedArrayBuffer,
      configurable: true,
      writable: true,
    });
  } catch {}
  if (typeof _ArrayBuffer.prototype.resize === "function") {
    const origResize = _ArrayBuffer.prototype.resize;
    _ArrayBuffer.prototype.resize = function resize(newByteLength) {
      assertCanAllocate(_Number(newByteLength ?? 0));
      const res = _Reflect.apply(origResize, this, arguments);
      chargeBuffer(this, this.byteLength);
      return res;
    };
  }
  globalThis.ArrayBuffer = WrappedArrayBuffer;

  if (_SharedArrayBuffer !== null) {
    const WrappedSharedArrayBuffer = new _Proxy(_SharedArrayBuffer, {
      construct(target, argList, newTarget) {
        const byteLength = _Number(argList[0] ?? 0);
        const maxOpt =
          argList[1] && typeof argList[1] === "object" && typeof argList[1].maxByteLength === "number"
            ? _Number(argList[1].maxByteLength)
            : byteLength;
        assertCanAllocate(_MathMax(byteLength, maxOpt));
        const buf = _Reflect.construct(target, argList, newTarget);
        chargeBuffer(buf, buf.byteLength);
        return buf;
      },
    });
    try {
      _Object.defineProperty(_SharedArrayBuffer.prototype, "constructor", {
        value: WrappedSharedArrayBuffer,
        configurable: true,
        writable: true,
      });
    } catch {}
    if (typeof _SharedArrayBuffer.prototype.grow === "function") {
      const origGrow = _SharedArrayBuffer.prototype.grow;
      _SharedArrayBuffer.prototype.grow = function grow(newByteLength) {
        assertCanAllocate(_Number(newByteLength ?? 0));
        const res = _Reflect.apply(origGrow, this, arguments);
        chargeBuffer(this, this.byteLength);
        return res;
      };
    }
    globalThis.SharedArrayBuffer = WrappedSharedArrayBuffer;
  }

  const isExistingBuffer = (value) =>
    value instanceof _ArrayBuffer ||
    (_SharedArrayBuffer !== null && value instanceof _SharedArrayBuffer);

  for (const name of [
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
  ]) {
    const NativeTyped = globalThis[name];
    if (typeof NativeTyped !== "function") continue;
    const elemBytes = NativeTyped.BYTES_PER_ELEMENT || 1;
    const WrappedTyped = new _Proxy(NativeTyped, {
      construct(target, argList, newTarget) {
        const first = argList[0];
        if (isExistingBuffer(first)) {
          return _Reflect.construct(target, argList, newTarget);
        }
        if (typeof first === "number") {
          assertCanAllocate(first * elemBytes);
        } else if (first && typeof first === "object" && typeof first.length === "number") {
          assertCanAllocate(_Number(first.length) * elemBytes);
        }
        const view = _Reflect.construct(target, argList, newTarget);
        if (view && view.buffer && !trackedSizes.has(view.buffer)) {
          chargeBuffer(view.buffer, view.buffer.byteLength);
        }
        return view;
      },
    });
    const origFrom = NativeTyped.from;
    if (typeof origFrom === "function") {
      WrappedTyped.from = function from() {
        const view = _Reflect.apply(origFrom, this === WrappedTyped ? NativeTyped : this, arguments);
        if (view && view.buffer && !trackedSizes.has(view.buffer)) {
          chargeBuffer(view.buffer, view.buffer.byteLength);
        }
        return view;
      };
    }
    const origOf = NativeTyped.of;
    if (typeof origOf === "function") {
      WrappedTyped.of = function of() {
        assertCanAllocate(arguments.length * elemBytes);
        const view = _Reflect.apply(origOf, this === WrappedTyped ? NativeTyped : this, arguments);
        if (view && view.buffer && !trackedSizes.has(view.buffer)) {
          chargeBuffer(view.buffer, view.buffer.byteLength);
        }
        return view;
      };
    }
    try {
      _Object.defineProperty(NativeTyped.prototype, "constructor", {
        value: WrappedTyped,
        configurable: true,
        writable: true,
      });
    } catch {}
    globalThis[name] = WrappedTyped;
  }

  const toolsCatalog = _JSONParse(toolsJson);
  const frozenArgs = _JSONParse(argsJson);

  const safeString = (value) => {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const t = typeof value;
    if (t === "string") return value;
    if (t === "number" || t === "boolean" || t === "bigint") return _String(value);
    if (t === "symbol") return _String(value);
    if (t === "function") return "[Function]";
    if (value instanceof _Error) return value.stack || value.message || _String(value);
    try {
      const json = _JSONStringify(value);
      return json === undefined ? _String(value) : json;
    } catch {
      return "[Unserializable]";
    }
  };

  const logWith = (level, items) => {
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      parts.push(safeString(items[i]));
    }
    let text = parts.join(" ");
    if (text.length > 32768) text = text.slice(0, 32768);
    rawBridge("log", _JSONStringify({ level, text }));
  };

  const sandboxConsole = _Object.freeze({
    log: (...items) => logWith("log", items),
    info: (...items) => logWith("info", items),
    warn: (...items) => logWith("warn", items),
    error: (...items) => logWith("error", items),
  });

  const listTools = () =>
    toolsCatalog.map((entry) => ({
      name: entry.name,
      description: entry.description,
      readOnly: Boolean(entry.readOnly),
    }));

  const callTool = (toolName, toolArgs) => {
    if (typeof toolName !== "string" || toolName.length === 0) {
      return _Promise.reject(new _TypeError("paperclip.call requires a non-empty tool name string"));
    }
    const normalizedArgs = toolArgs === undefined ? {} : toolArgs;
    if (normalizedArgs === null || typeof normalizedArgs !== "object" || _Array.isArray(normalizedArgs)) {
      return _Promise.reject(new _TypeError("Tool arguments must be a plain JSON object"));
    }
    let reqJson;
    try {
      reqJson = _JSONStringify({ tool: toolName, args: normalizedArgs });
    } catch (err) {
      return _Promise.reject(
        new _TypeError("Tool arguments must be JSON-serializable: " + safeString(err))
      );
    }
    return new _Promise((resolve, reject) => {
      rawBridge(
        "call",
        reqJson,
        (resultJson) => {
          try {
            resolve(_JSONParse(resultJson));
          } catch (err) {
            reject(err);
          }
        },
        (errorJson) => {
          try {
            const info = _JSONParse(errorJson);
            const error = new _Error(typeof info.message === "string" ? info.message : "Tool call failed");
            if (typeof info.code === "string") error.code = info.code;
            if (typeof info.tool === "string") error.tool = info.tool;
            if (typeof info.status === "number") error.status = info.status;
            reject(error);
          } catch (err) {
            reject(err);
          }
        }
      );
    });
  };

  const paperclipTarget = _Object.freeze({
    tools: listTools,
    call: callTool,
  });

  const RESERVED_PROXY_KEYS = new Set([
    "then",
    "toJSON",
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
  ]);

  const paperclip = _Object.freeze(
    new _Proxy(paperclipTarget, {
      get(target, prop) {
        if (typeof prop === "symbol" || RESERVED_PROXY_KEYS.has(prop)) {
          return undefined;
        }
        if (prop === "tools" || prop === "call") {
          return target[prop];
        }
        return (toolArgs = {}) => callTool(prop, toolArgs);
      },
      has(target, prop) {
        if (typeof prop === "symbol" || RESERVED_PROXY_KEYS.has(prop)) {
          return false;
        }
        return prop === "tools" || prop === "call";
      },
    })
  );

  const serializeResult = (value) => {
    if (value === undefined) return "null";
    let serialized;
    try {
      serialized = _JSONStringify(value);
    } catch (err) {
      throw new _TypeError(
        "paperclip_runner_script_non_serializable_result: Script return value must be JSON-serializable: " +
          safeString(err)
      );
    }
    if (serialized === undefined) {
      throw new _TypeError(
        "paperclip_runner_script_non_serializable_result: Script return value must be JSON-serializable"
      );
    }
    return serialized;
  };

  const extractError = (err) => {
    if (err === null || err === undefined || typeof err !== "object") {
      return { message: _String(err) };
    }
    const nameDesc = _Object.getOwnPropertyDescriptor(err, "name");
    const msgDesc = _Object.getOwnPropertyDescriptor(err, "message");
    const codeDesc = _Object.getOwnPropertyDescriptor(err, "code");
    const statusDesc = _Object.getOwnPropertyDescriptor(err, "status");
    const name =
      nameDesc && "value" in nameDesc && typeof nameDesc.value === "string"
        ? nameDesc.value
        : err instanceof _Error
          ? err.name
          : "Error";
    const message =
      msgDesc && "value" in msgDesc && typeof msgDesc.value === "string"
        ? msgDesc.value
        : err instanceof _Error
          ? err.message
          : safeString(err);
    const code =
      codeDesc && "value" in codeDesc && typeof codeDesc.value === "string"
        ? codeDesc.value
        : undefined;
    const status =
      statusDesc && "value" in statusDesc && typeof statusDesc.value === "number"
        ? statusDesc.value
        : undefined;
    return { name, message, code, status };
  };

  return {
    run: async (fn) => serializeResult(await fn(paperclip, frozenArgs, sandboxConsole)),
    extractError,
  };
};
`;

/** Ephemeral child-process bootstrap script executed under Node `--permission`. */
export const CHILD_BOOTSTRAP_SOURCE = `(() => {
  "use strict";
  const vm = require("node:vm");
  const stdin = process.stdin;
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const exit = process.exit.bind(process);

  stdin.on("error", () => {});
  process.stdout.on("error", () => {});

  const MAX_LOG_BYTES = ${SCRIPT_MAX_LOG_BYTES};
  const MAX_BUFFER_BYTES = ${SCRIPT_CHILD_HEAP_MIB * 1024 * 1024};
  const MAX_LINE_BYTES = ${SCRIPT_MAX_STDIN_LINE_BYTES};

  let frameToken = null;
  let initialized = false;
  let nextCallId = 1;
  let logsBytes = 0;
  let logsTruncated = false;
  const logs = [];
  const pendingCalls = new Map();
  let vmApi = null;

  const sendFrame = (payload) => {
    if (!frameToken) return;
    stdoutWrite(JSON.stringify({ ...payload, token: frameToken }) + "\\n");
  };

  const finishWithFrame = (payload, exitCode) => {
    if (!frameToken) {
      exit(exitCode);
      return;
    }
    const line = JSON.stringify({ ...payload, token: frameToken }) + "\\n";
    stdoutWrite(line, () => exit(exitCode));
  };

  const appendLog = (level, text) => {
    const line = level === "log" ? text : "[" + level + "] " + text;
    if (logsBytes >= MAX_LOG_BYTES) {
      logsTruncated = true;
      return;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    const remaining = MAX_LOG_BYTES - logsBytes;
    if (lineBytes <= remaining) {
      logs.push(line);
      logsBytes += lineBytes;
      return;
    }
    const raw = Buffer.from(line, "utf8");
    let end = remaining;
    while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
    if (end > 0) {
      logs.push(raw.subarray(0, end).toString("utf8"));
      logsBytes += end;
    }
    logsTruncated = true;
  };

  const rawBridge = Object.setPrototypeOf((op, payloadJson, onOk, onErr) => {
    if (op === "log") {
      try {
        const entry = JSON.parse(payloadJson);
        appendLog(
          typeof entry.level === "string" ? entry.level : "log",
          typeof entry.text === "string" ? entry.text : ""
        );
      } catch {
        logsTruncated = true;
      }
      return;
    }
    if (op === "call") {
      const id = nextCallId++;
      let parsed;
      try {
        parsed = JSON.parse(payloadJson);
      } catch {
        onErr(JSON.stringify({ message: "Invalid tool call payload" }));
        return;
      }
      pendingCalls.set(id, { onOk, onErr });
      sendFrame({
        type: "call",
        id,
        tool: parsed.tool,
        args: parsed.args,
      });
    }
  }, null);

  const runScript = async (initFrame) => {
    let script;
    try {
      const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
      const setupFactory = vm.compileFunction(${JSON.stringify(VM_SETUP_SOURCE)}, [], {
        parsingContext: context,
      });
      const setup = setupFactory();
      vmApi = setup(
        rawBridge,
        JSON.stringify(Array.isArray(initFrame.tools) ? initFrame.tools : []),
        JSON.stringify(initFrame.args && typeof initFrame.args === "object" ? initFrame.args : {}),
        MAX_BUFFER_BYTES
      );
      try {
        script = new vm.Script(
          '"use strict";\\n(async function(paperclip, args, console) {\\n"use strict";\\n' +
            initFrame.code +
            "\\n})",
          { filename: "paperclip-script.js" }
        );
      } catch (syntaxErr) {
        finishWithFrame({
          type: "error",
          error: {
            name: syntaxErr && typeof syntaxErr.name === "string" ? syntaxErr.name : "SyntaxError",
            message: syntaxErr && typeof syntaxErr.message === "string" ? syntaxErr.message : String(syntaxErr),
          },
          logs,
          logsTruncated,
        }, 0);
        return;
      }
      const userFn = script.runInContext(context);
      if (typeof userFn !== "function") {
        throw new SyntaxError("Invalid script body");
      }
      const resultJson = await vmApi.run(userFn);
      const result = JSON.parse(resultJson);
      finishWithFrame({ type: "return", result, logs, logsTruncated }, 0);
    } catch (err) {
      let errorInfo;
      try {
        errorInfo = vmApi ? vmApi.extractError(err) : { name: err?.name, message: String(err?.message ?? err) };
      } catch {
        errorInfo = { message: "Script error" };
      }
      finishWithFrame({ type: "error", error: errorInfo, logs, logsTruncated }, 0);
    }
  };

  const handleLine = (line) => {
    if (!line) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
    if (!initialized) {
      if (typeof frame.token !== "string" || frame.token.length < 32 || typeof frame.code !== "string") {
        exit(1);
        return;
      }
      initialized = true;
      frameToken = frame.token;
      void runScript(frame);
      return;
    }
    if (frame.token !== frameToken || frame.type !== "response") return;
    const pending = pendingCalls.get(frame.id);
    if (!pending) return;
    pendingCalls.delete(frame.id);
    if (frame.ok) {
      pending.onOk(JSON.stringify(frame.result === undefined ? null : frame.result));
    } else {
      pending.onErr(JSON.stringify(frame.error || { message: "Tool call failed" }));
    }
  };

  let buffered = Buffer.alloc(0);
  stdin.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffered.length + buf.length > MAX_LINE_BYTES) {
      exit(1);
      return;
    }
    buffered = buffered.length === 0 ? buf : Buffer.concat([buffered, buf]);
    while (true) {
      const nl = buffered.indexOf(0x0a);
      if (nl < 0) break;
      const line = buffered.subarray(0, nl).toString("utf8");
      buffered = buffered.subarray(nl + 1);
      handleLine(line);
    }
  });
})();`;
