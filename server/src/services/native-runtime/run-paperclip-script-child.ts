export const SCRIPT_MAX_LOG_BYTES = 16 * 1024;
export const SCRIPT_CHILD_HEAP_MIB = 64;
const SCRIPT_MAX_STDIN_LINE_BYTES = 16 * 1024 * 1024;

const VM_SETUP_SOURCE = String.raw`
return (rawBridge, toolsJson, argsJson, maxBufferBytes) => {
  const _Object = Object;
  const _hasOwn = _Object.hasOwn;
  const _freeze = _Object.freeze;
  const _defineProperty = _Object.defineProperty;
  const _getOwnPropertyDescriptor = _Object.getOwnPropertyDescriptor;
  const _getPrototypeOf = _Object.getPrototypeOf;
  const _Array = Array;
  const _arrayIsArray = _Array.isArray;
  const _arrayMap = _Array.prototype.map;
  const _arrayPush = _Array.prototype.push;
  const _arrayJoin = _Array.prototype.join;
  const _Promise = Promise;
  const _promiseReject = _Promise.reject.bind(_Promise);
  const _Error = Error;
  const _isError = typeof _Error.isError === "function" ? _Error.isError : null;
  const _errorNameDesc = _getOwnPropertyDescriptor(_Error.prototype, "name");
  const _TypeError = TypeError;
  const _RangeError = RangeError;
  const _Set = Set;
  const _setHas = _Set.prototype.has;
  const _NumberCast = Number;
  const _isFiniteNumber = Number.isFinite;
  const _isNaNNumber = Number.isNaN;
  const _String = String;
  const _MathMax = Math.max;
  const _MathMin = Math.min;
  const _MathTrunc = Math.trunc;
  const _MathCeil = Math.ceil;
  const _MathFloor = Math.floor;
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _Proxy = Proxy;
  const _ReflectApply = Reflect.apply;
  const _ReflectConstruct = Reflect.construct;
  const _ReflectGet = Reflect.get;
  const _SymbolSpecies = Symbol.species;
  const _SymbolIterator = Symbol.iterator;
  const _WeakMap = WeakMap;
  const _weakMapGet = _WeakMap.prototype.get;
  const _weakMapSet = _WeakMap.prototype.set;
  const _weakMapHas = _WeakMap.prototype.has;
  const _weakMapDelete = _WeakMap.prototype.delete;
  const _FinalizationRegistry = FinalizationRegistry;
  const _regRegister = _FinalizationRegistry.prototype.register;
  const _regUnregister = _FinalizationRegistry.prototype.unregister;
  const _ArrayBuffer = ArrayBuffer;
  const _arrayBufferByteLength = _getOwnPropertyDescriptor(_ArrayBuffer.prototype, "byteLength").get;
  const _arrayBufferDetached = _getOwnPropertyDescriptor(_ArrayBuffer.prototype, "detached")?.get ?? null;
  const _SharedArrayBuffer = typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : null;
  const _sharedArrayBufferByteLength = _SharedArrayBuffer
    ? _getOwnPropertyDescriptor(_SharedArrayBuffer.prototype, "byteLength")?.get ?? null
    : null;
  const _TypedArrayProto = _getPrototypeOf(Uint8Array.prototype);
  const _TypedArrayCtor = _getPrototypeOf(Uint8Array);
  const _typedArrayBuffer = _getOwnPropertyDescriptor(_TypedArrayProto, "buffer").get;
  const _typedArrayLength = _getOwnPropertyDescriptor(_TypedArrayProto, "length").get;
  const _typedArrayByteLength = _getOwnPropertyDescriptor(_TypedArrayProto, "byteLength").get;

  let revoked = false;
  const _origPromiseThen = _Promise.prototype.then;
  try {
    _defineProperty(_Promise.prototype, "then", {
      value: function guardedThen(onFulfilled, onRejected) {
        if (revoked) {
          return _ReflectApply(_origPromiseThen, this, [undefined, undefined]);
        }
        const safeFulfilled =
          typeof onFulfilled === "function"
            ? function guardedFulfilled(value) {
                if (revoked) return undefined;
                return _ReflectApply(onFulfilled, undefined, [value]);
              }
            : onFulfilled;
        const safeRejected =
          typeof onRejected === "function"
            ? function guardedRejected(reason) {
                if (revoked) return undefined;
                return _ReflectApply(onRejected, undefined, [reason]);
              }
            : onRejected;
        return _ReflectApply(_origPromiseThen, this, [safeFulfilled, safeRejected]);
      },
      configurable: true,
      writable: true,
    });
  } catch {}

  const WrappedFinalizationRegistry = new _Proxy(_FinalizationRegistry, {
    construct(target, argList, newTarget) {
      const rawCb = argList[0];
      const wrappedCb =
        typeof rawCb === "function"
          ? function guardedFinalizer(heldValue) {
              if (revoked) return;
              return _ReflectApply(rawCb, undefined, [heldValue]);
            }
          : rawCb;
      const effectiveTarget = newTarget === WrappedFinalizationRegistry ? target : newTarget;
      return _ReflectConstruct(target, [wrappedCb], effectiveTarget);
    },
  });
  try {
    _defineProperty(_FinalizationRegistry.prototype, "constructor", {
      value: WrappedFinalizationRegistry,
      configurable: true,
      writable: true,
    });
  } catch {}
  globalThis.FinalizationRegistry = WrappedFinalizationRegistry;

  // WebAssembly compilation is already disabled via codeGeneration.wasm=false, so remove
  // WebAssembly completely to block untracked WebAssembly.Memory backing allocations.
  try {
    delete globalThis.WebAssembly;
  } catch {}
  if (typeof globalThis.WebAssembly !== "undefined") {
    try {
      _defineProperty(globalThis, "WebAssembly", { value: undefined, configurable: true, writable: true });
    } catch {}
  }

  let activeBufferBytes = 0;
  const bufferRegistry = new _FinalizationRegistry((bytes) => {
    activeBufferBytes = _MathMax(0, activeBufferBytes - bytes);
  });
  const trackedSizes = new _WeakMap();
  // Use internal-slot getters ([[ArrayBufferData]] / [[SharedArrayBufferData]]) directly
  // so scripts cannot spoof or hide buffers via Function.prototype[Symbol.hasInstance]
  // or Object.setPrototypeOf(buf, null).
  const isArrayBufferInstance = (value) => {
    if (!value || typeof value !== "object") return false;
    try {
      _ReflectApply(_arrayBufferByteLength, value, []);
      return true;
    } catch {
      return false;
    }
  };
  const isSharedArrayBufferInstance = (value) => {
    if (!_sharedArrayBufferByteLength || !value || typeof value !== "object") return false;
    try {
      _ReflectApply(_sharedArrayBufferByteLength, value, []);
      return true;
    } catch {
      return false;
    }
  };
  const isExistingBuffer = (value) =>
    isArrayBufferInstance(value) || isSharedArrayBufferInstance(value);
  const bufferByteLength = (buffer) => {
    if (!buffer || typeof buffer !== "object") return 0;
    try {
      return _ReflectApply(_arrayBufferByteLength, buffer, []);
    } catch {}
    if (_sharedArrayBufferByteLength) {
      try {
        return _ReflectApply(_sharedArrayBufferByteLength, buffer, []);
      } catch {}
    }
    return 0;
  };
  const releaseTrackedBuffer = (buffer) => {
    if (!buffer || typeof buffer !== "object") return;
    if (_ReflectApply(_weakMapHas, trackedSizes, [buffer])) {
      const prev = _ReflectApply(_weakMapGet, trackedSizes, [buffer]) ?? 0;
      activeBufferBytes = _MathMax(0, activeBufferBytes - prev);
      _ReflectApply(_weakMapDelete, trackedSizes, [buffer]);
    }
    try {
      _ReflectApply(_regUnregister, bufferRegistry, [buffer]);
    } catch {}
  };
  const assertCanAllocate = (byteLength) => {
    if (
      typeof byteLength === "number" &&
      _isFiniteNumber(byteLength) &&
      byteLength >= 0 &&
      (byteLength > maxBufferBytes || activeBufferBytes + byteLength > maxBufferBytes)
    ) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
  };
  const chargeBuffer = (buffer, byteLength) => {
    if (!_isFiniteNumber(byteLength) || byteLength < 0) return;
    if (byteLength > maxBufferBytes) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
    const previous = _ReflectApply(_weakMapGet, trackedSizes, [buffer]) ?? 0;
    const delta = byteLength - previous;
    if (delta > 0 && activeBufferBytes + delta > maxBufferBytes) {
      throw new _RangeError(
        "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit"
      );
    }
    activeBufferBytes = _MathMax(0, activeBufferBytes + delta);
    _ReflectApply(_weakMapSet, trackedSizes, [buffer, byteLength]);
    try {
      _ReflectApply(_regUnregister, bufferRegistry, [buffer]);
    } catch {}
    _ReflectApply(_regRegister, bufferRegistry, [buffer, byteLength, buffer]);
  };
  const toIntClamp = (value, len) => {
    if (value === undefined) return len;
    const num = _NumberCast(value);
    if (_isNaNNumber(num) || num === 0) return 0;
    const trunc = _isFiniteNumber(num) ? _MathTrunc(num) : num;
    return trunc < 0 ? _MathMax(len + trunc, 0) : _MathMin(trunc, len);
  };

  const WrappedArrayBuffer = new _Proxy(_ArrayBuffer, {
    construct(target, argList, newTarget) {
      const byteLength = _NumberCast(argList[0] ?? 0);
      let maxOpt = byteLength;
      let sanitizedOpts;
      if (argList.length > 1 && argList[1] !== undefined) {
        const rawOpts = argList[1];
        if (rawOpts !== null && typeof rawOpts === "object" && rawOpts.maxByteLength !== undefined) {
          maxOpt = _NumberCast(rawOpts.maxByteLength);
          sanitizedOpts = { maxByteLength: maxOpt };
        }
      }
      assertCanAllocate(_MathMax(byteLength, maxOpt));
      const cleanArgs = sanitizedOpts ? [byteLength, sanitizedOpts] : [byteLength];
      const effectiveTarget = newTarget === WrappedArrayBuffer ? target : newTarget;
      const buf = _ReflectConstruct(target, cleanArgs, effectiveTarget);
      chargeBuffer(buf, bufferByteLength(buf));
      return buf;
    },
  });
  try {
    _defineProperty(_ArrayBuffer, _SymbolSpecies, {
      get: () => WrappedArrayBuffer,
      configurable: true,
    });
  } catch {}
  try {
    _defineProperty(_ArrayBuffer.prototype, "constructor", {
      value: WrappedArrayBuffer,
      configurable: true,
      writable: true,
    });
  } catch {}
  if (typeof _ArrayBuffer.prototype.resize === "function") {
    const origResize = _ArrayBuffer.prototype.resize;
    _defineProperty(_ArrayBuffer.prototype, "resize", {
      value: function resize(newByteLength) {
        const prev = _ReflectApply(_weakMapGet, trackedSizes, [this]) ?? bufferByteLength(this);
        const requested = _NumberCast(newByteLength ?? 0);
        if (_isFiniteNumber(requested) && requested > prev) {
          assertCanAllocate(requested - prev);
        }
        const res = _ReflectApply(origResize, this, [requested]);
        chargeBuffer(this, bufferByteLength(this));
        return res;
      },
      configurable: true,
      writable: true,
    });
  }
  if (typeof _ArrayBuffer.prototype.slice === "function") {
    const origAbSlice = _ArrayBuffer.prototype.slice;
    _defineProperty(_ArrayBuffer.prototype, "slice", {
      value: function slice(start, end) {
        const len = bufferByteLength(this);
        const from = start === undefined ? 0 : toIntClamp(start, len);
        const to = end === undefined ? len : toIntClamp(end, len);
        assertCanAllocate(_MathMax(0, to - from));
        const sliced = _ReflectApply(origAbSlice, this, end === undefined ? [from] : [from, to]);
        chargeBuffer(sliced, bufferByteLength(sliced));
        return sliced;
      },
      configurable: true,
      writable: true,
    });
  }
  const wrapTransfer = (methodName) => {
    const origMethod = _ArrayBuffer.prototype[methodName];
    if (typeof origMethod !== "function") return;
    _defineProperty(_ArrayBuffer.prototype, methodName, {
      value: function transferWrapper(newByteLength) {
        const isDetached = _arrayBufferDetached ? _ReflectApply(_arrayBufferDetached, this, []) : false;
        const currentBytes = isDetached ? 0 : bufferByteLength(this);
        const prevTracked = _ReflectApply(_weakMapGet, trackedSizes, [this]) ?? currentBytes;
        const hasLengthArg = arguments.length > 0 && newByteLength !== undefined;
        const targetBytes = hasLengthArg ? _NumberCast(newByteLength) : currentBytes;
        if (_isFiniteNumber(targetBytes) && targetBytes >= 0) {
          const delta = targetBytes - prevTracked;
          assertCanAllocate(delta > 0 ? delta : 0);
        }
        const next = _ReflectApply(origMethod, this, hasLengthArg ? [targetBytes] : []);
        releaseTrackedBuffer(this);
        chargeBuffer(next, bufferByteLength(next));
        return next;
      },
      configurable: true,
      writable: true,
    });
  };
  wrapTransfer("transfer");
  wrapTransfer("transferToFixedLength");
  globalThis.ArrayBuffer = WrappedArrayBuffer;

  if (_SharedArrayBuffer !== null) {
    const WrappedSharedArrayBuffer = new _Proxy(_SharedArrayBuffer, {
      construct(target, argList, newTarget) {
        const byteLength = _NumberCast(argList[0] ?? 0);
        let maxOpt = byteLength;
        let sanitizedOpts;
        if (argList.length > 1 && argList[1] !== undefined) {
          const rawOpts = argList[1];
          if (rawOpts !== null && typeof rawOpts === "object" && rawOpts.maxByteLength !== undefined) {
            maxOpt = _NumberCast(rawOpts.maxByteLength);
            sanitizedOpts = { maxByteLength: maxOpt };
          }
        }
        assertCanAllocate(_MathMax(byteLength, maxOpt));
        const cleanArgs = sanitizedOpts ? [byteLength, sanitizedOpts] : [byteLength];
        const effectiveTarget = newTarget === WrappedSharedArrayBuffer ? target : newTarget;
        const buf = _ReflectConstruct(target, cleanArgs, effectiveTarget);
        chargeBuffer(buf, bufferByteLength(buf));
        return buf;
      },
    });
    try {
      _defineProperty(_SharedArrayBuffer, _SymbolSpecies, {
        get: () => WrappedSharedArrayBuffer,
        configurable: true,
      });
    } catch {}
    try {
      _defineProperty(_SharedArrayBuffer.prototype, "constructor", {
        value: WrappedSharedArrayBuffer,
        configurable: true,
        writable: true,
      });
    } catch {}
    if (typeof _SharedArrayBuffer.prototype.grow === "function") {
      const origGrow = _SharedArrayBuffer.prototype.grow;
      _defineProperty(_SharedArrayBuffer.prototype, "grow", {
        value: function grow(newByteLength) {
          const prev = _ReflectApply(_weakMapGet, trackedSizes, [this]) ?? bufferByteLength(this);
          const requested = _NumberCast(newByteLength ?? 0);
          if (_isFiniteNumber(requested) && requested > prev) {
            assertCanAllocate(requested - prev);
          }
          const res = _ReflectApply(origGrow, this, [requested]);
          chargeBuffer(this, bufferByteLength(this));
          return res;
        },
        configurable: true,
        writable: true,
      });
    }
    if (typeof _SharedArrayBuffer.prototype.slice === "function") {
      const origSabSlice = _SharedArrayBuffer.prototype.slice;
      _defineProperty(_SharedArrayBuffer.prototype, "slice", {
        value: function slice(start, end) {
          const len = bufferByteLength(this);
          const from = start === undefined ? 0 : toIntClamp(start, len);
          const to = end === undefined ? len : toIntClamp(end, len);
          assertCanAllocate(_MathMax(0, to - from));
          const sliced = _ReflectApply(origSabSlice, this, end === undefined ? [from] : [from, to]);
          chargeBuffer(sliced, bufferByteLength(sliced));
          return sliced;
        },
        configurable: true,
        writable: true,
      });
    }
    globalThis.SharedArrayBuffer = WrappedSharedArrayBuffer;
  }

  for (const typedMethod of ["slice", "map", "filter", "toReversed", "toSorted", "with"]) {
    const origTypedMethod = _TypedArrayProto[typedMethod];
    if (typeof origTypedMethod !== "function") continue;
    _defineProperty(_TypedArrayProto, typedMethod, {
      value: function wrappedTypedMethod(start, end) {
        let callArgs = arguments;
        if (typedMethod !== "filter") {
          let expectedBytes = 0;
          try {
            const viewLen = _ReflectApply(_typedArrayLength, this, []);
            const viewBytes = _ReflectApply(_typedArrayByteLength, this, []);
            if (typedMethod !== "slice") {
              expectedBytes = viewBytes;
            } else if (viewLen > 0) {
              const from = start === undefined ? 0 : toIntClamp(start, viewLen);
              const to = end === undefined ? viewLen : toIntClamp(end, viewLen);
              callArgs = end === undefined ? [from] : [from, to];
              const count = _MathMax(0, to - from);
              expectedBytes = count * (viewBytes / viewLen);
            } else {
              callArgs = [0, 0];
            }
          } catch {}
          assertCanAllocate(expectedBytes);
        }
        const res = _ReflectApply(origTypedMethod, this, callArgs);
        if (res && typeof res === "object") {
          let buf;
          try {
            buf = _ReflectApply(_typedArrayBuffer, res, []);
          } catch {}
          if (isExistingBuffer(buf) && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
            chargeBuffer(buf, bufferByteLength(buf));
          }
        }
        return res;
      },
      configurable: true,
      writable: true,
    });
  }

  const typedArrayLength = (value) => {
    if (!value || typeof value !== "object") return null;
    try {
      return _ReflectApply(_typedArrayLength, value, []);
    } catch {
      return null;
    }
  };

  const toStrictNumber = (value) => {
    if (typeof value === "bigint") {
      throw new _TypeError("Cannot convert a BigInt value to a number");
    }
    return _NumberCast(value);
  };

  const toBoundedLength = (value) => {
    if (value === undefined || value === null) return 0;
    const num = toStrictNumber(value);
    if (_isNaNNumber(num) || num <= 0) return 0;
    if (!_isFiniteNumber(num)) return 9007199254740991;
    return _MathMin(_MathTrunc(num), 9007199254740991);
  };

  const prepareTypedSourceObject = (source, elemBytes) => {
    const rawIter = source[_SymbolIterator];
    if (rawIter !== undefined && rawIter !== null) {
      if ("length" in source) {
        assertCanAllocate(toBoundedLength(source.length) * elemBytes);
      }
      if ("size" in source) {
        assertCanAllocate(toBoundedLength(source.size) * elemBytes);
      }
      if (typeof rawIter !== "function") {
        return source;
      }
      const wrappedIterMethod = function safeIterator() {
        const innerIter = _ReflectApply(rawIter, source, []);
        if (!innerIter || typeof innerIter !== "object") return innerIter;
        let seen = 0;
        const origNext = innerIter.next;
        if (typeof origNext !== "function") return innerIter;
        const origReturn = innerIter.return;
        const origThrow = innerIter.throw;
        return {
          next() {
            const step = _ReflectApply(origNext, innerIter, arguments);
            if (step && !step.done) {
              seen += 1;
              assertCanAllocate(seen * elemBytes);
            }
            return step;
          },
          ...(typeof origReturn === "function"
            ? {
                return() {
                  return _ReflectApply(origReturn, innerIter, arguments);
                },
              }
            : {}),
          ...(typeof origThrow === "function"
            ? {
                throw() {
                  return _ReflectApply(origThrow, innerIter, arguments);
                },
              }
            : {}),
          [_SymbolIterator]() {
            return this;
          },
        };
      };
      // Proxy an empty target {} so frozen/non-configurable properties on source never violate Proxy invariants.
      return new _Proxy({}, {
        get(_, prop) {
          if (prop === _SymbolIterator) return wrappedIterMethod;
          return _ReflectGet(source, prop, source);
        },
        has(_, prop) {
          return prop === _SymbolIterator || prop in source;
        },
      });
    }
    // Array-like path without @@iterator: read length once, verify byte limit, and pin both
    // length and Symbol.iterator on an empty-target Proxy so getters, valueOf, or freeze never conflict.
    const boundedLen = toBoundedLength(source.length);
    assertCanAllocate(boundedLen * elemBytes);
    return new _Proxy({}, {
      get(_, prop) {
        if (prop === _SymbolIterator) return rawIter;
        if (prop === "length") return boundedLen;
        return _ReflectGet(source, prop, source);
      },
      has(_, prop) {
        return prop === "length" || (prop !== _SymbolIterator && prop in source);
      },
    });
  };

  const guardTypedFromSource = (source, elemBytes) => {
    if (typeof source === "string") {
      assertCanAllocate(source.length * elemBytes);
      return source;
    }
    if (source !== null && typeof source === "object") {
      const taLen = typedArrayLength(source);
      if (taLen !== null) {
        assertCanAllocate(taLen * elemBytes);
        return source;
      }
      return prepareTypedSourceObject(source, elemBytes);
    }
    return source;
  };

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
        const effectiveTarget = newTarget === WrappedTyped ? target : newTarget;
        if (isExistingBuffer(first)) {
          const view = _ReflectConstruct(target, argList, effectiveTarget);
          if (view && typeof view === "object") {
            const buf = _ReflectApply(_typedArrayBuffer, view, []);
            if (isExistingBuffer(buf) && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
              chargeBuffer(buf, bufferByteLength(buf));
            }
          }
          return view;
        }
        let constructArgs = argList;
        if (first === undefined) {
          assertCanAllocate(0);
        } else if (first === null || typeof first !== "object") {
          const len = toStrictNumber(first);
          assertCanAllocate(len * elemBytes);
          constructArgs = [len];
        } else {
          const taLen = typedArrayLength(first);
          if (taLen !== null) {
            assertCanAllocate(taLen * elemBytes);
          } else {
            const guardedFirst = prepareTypedSourceObject(first, elemBytes);
            constructArgs = [guardedFirst];
            for (let i = 1; i < argList.length; i += 1) {
              _ReflectApply(_arrayPush, constructArgs, [argList[i]]);
            }
          }
        }
        const view = _ReflectConstruct(target, constructArgs, effectiveTarget);
        if (view && typeof view === "object") {
          const buf = _ReflectApply(_typedArrayBuffer, view, []);
          if (buf && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
            chargeBuffer(buf, bufferByteLength(buf));
          }
        }
        return view;
      },
    });
    const origFrom = NativeTyped.from;
    if (typeof origFrom === "function") {
      WrappedTyped.from = function from() {
        const callArgs = [guardTypedFromSource(arguments[0], elemBytes)];
        for (let i = 1; i < arguments.length; i += 1) {
          _ReflectApply(_arrayPush, callArgs, [arguments[i]]);
        }
        const view = _ReflectApply(origFrom, this === WrappedTyped ? NativeTyped : this, callArgs);
        if (view && typeof view === "object") {
          const buf = _ReflectApply(_typedArrayBuffer, view, []);
          if (buf && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
            chargeBuffer(buf, bufferByteLength(buf));
          }
        }
        return view;
      };
    }
    const origOf = NativeTyped.of;
    if (typeof origOf === "function") {
      WrappedTyped.of = function of() {
        assertCanAllocate(arguments.length * elemBytes);
        const view = _ReflectApply(origOf, this === WrappedTyped ? NativeTyped : this, arguments);
        if (view && typeof view === "object") {
          const buf = _ReflectApply(_typedArrayBuffer, view, []);
          if (buf && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
            chargeBuffer(buf, bufferByteLength(buf));
          }
        }
        return view;
      };
    }
    for (const decodeSpec of [
      { name: "fromBase64", estimate: (len) => _MathCeil((len * 3) / 4) },
      { name: "fromHex", estimate: (len) => _MathFloor(len / 2) },
    ]) {
      const origDecode = NativeTyped[decodeSpec.name];
      if (typeof origDecode === "function") {
        WrappedTyped[decodeSpec.name] = function decodeWrapped(str) {
          if (typeof str === "string") {
            assertCanAllocate(decodeSpec.estimate(str.length) * elemBytes);
          }
          const view = _ReflectApply(origDecode, NativeTyped, arguments);
          if (view && typeof view === "object") {
            const buf = _ReflectApply(_typedArrayBuffer, view, []);
            if (buf && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
              chargeBuffer(buf, bufferByteLength(buf));
            }
          }
          return view;
        };
      }
    }
    try {
      _defineProperty(NativeTyped, _SymbolSpecies, {
        get: () => WrappedTyped,
        configurable: true,
      });
    } catch {}
    try {
      _defineProperty(NativeTyped.prototype, "constructor", {
        value: WrappedTyped,
        configurable: true,
        writable: true,
      });
    } catch {}
    globalThis[name] = WrappedTyped;
  }

  if (typeof _TypedArrayCtor === "function") {
    for (const staticName of ["from", "of"]) {
      const origStatic = _TypedArrayCtor[staticName];
      if (typeof origStatic !== "function") continue;
      try {
        _defineProperty(_TypedArrayCtor, staticName, {
          value: function typedStaticMethod() {
            const selfBytes =
              this && typeof this.BYTES_PER_ELEMENT === "number" ? this.BYTES_PER_ELEMENT : 1;
            let callArgs = arguments;
            if (staticName === "from" && arguments.length > 0) {
              const guardedArgs = [guardTypedFromSource(arguments[0], selfBytes)];
              for (let i = 1; i < arguments.length; i += 1) {
                _ReflectApply(_arrayPush, guardedArgs, [arguments[i]]);
              }
              callArgs = guardedArgs;
            } else if (staticName === "of") {
              assertCanAllocate(arguments.length * selfBytes);
            }
            const view = _ReflectApply(origStatic, this, callArgs);
            if (view && typeof view === "object") {
              try {
                const buf = _ReflectApply(_typedArrayBuffer, view, []);
                if (isExistingBuffer(buf) && !_ReflectApply(_weakMapHas, trackedSizes, [buf])) {
                  chargeBuffer(buf, bufferByteLength(buf));
                }
              } catch {}
            }
            return view;
          },
          configurable: true,
          writable: true,
        });
      } catch {}
    }
  }

  const toolsCatalog = _JSONParse(toolsJson);
  const frozenArgs = _JSONParse(argsJson);

  const isErrorLike = (value) => {
    if (!value || typeof value !== "object") return false;
    if (_isError) {
      try {
        return _isError(value);
      } catch {}
    }
    return Boolean(
      (_getOwnPropertyDescriptor(value, "message") || _getOwnPropertyDescriptor(value, "stack")) &&
      _getPrototypeOf(value) === _Error.prototype
    );
  };

  const safeString = (value) => {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const t = typeof value;
    if (t === "string") return value;
    if (t === "number" || t === "boolean" || t === "bigint") return _String(value);
    if (t === "symbol") return _String(value);
    if (t === "function") return "[Function]";
    if (isErrorLike(value)) return value.stack || value.message || _String(value);
    try {
      const json = _JSONStringify(value);
      return json === undefined ? _String(value) : json;
    } catch {
      return "[Unserializable]";
    }
  };

  let logsStopped = false;
  const logWith = (level, items) => {
    if (logsStopped) return;
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      _ReflectApply(_arrayPush, parts, [safeString(items[i])]);
    }
    let text = _ReflectApply(_arrayJoin, parts, [" "]);
    if (text.length > 32768) text = text.slice(0, 32768);
    if (rawBridge("log", _JSONStringify({ level, text })) === "truncated") {
      logsStopped = true;
    }
  };

  const sandboxConsole = _freeze({
    log: (...items) => logWith("log", items),
    info: (...items) => logWith("info", items),
    warn: (...items) => logWith("warn", items),
    error: (...items) => logWith("error", items),
  });

  const listTools = () =>
    _ReflectApply(_arrayMap, toolsCatalog, [
      (entry) => ({
        name: entry.name,
        description: entry.description,
        readOnly: Boolean(entry.readOnly),
      }),
    ]);

  let bridgeHalted = false;
  const callTool = (toolName, toolArgs) => {
    if (bridgeHalted) {
      throw new _RangeError(
        "paperclip_runner_script_call_limit_exceeded: Script tool call loop aborted after exceeding limit"
      );
    }
    if (typeof toolName !== "string" || toolName.length === 0) {
      return _promiseReject(new _TypeError("paperclip.call requires a non-empty tool name string"));
    }
    const normalizedArgs = toolArgs === undefined ? {} : toolArgs;
    if (normalizedArgs === null || typeof normalizedArgs !== "object" || _arrayIsArray(normalizedArgs)) {
      return _promiseReject(new _TypeError("Tool arguments must be a plain JSON object"));
    }
    let reqJson;
    try {
      reqJson = _JSONStringify({ tool: toolName, args: normalizedArgs });
    } catch (err) {
      return _promiseReject(
        new _TypeError("Tool arguments must be JSON-serializable: " + safeString(err))
      );
    }
    return new _Promise((resolve, reject) => {
      const accepted = rawBridge(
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
      if (accepted === false) {
        bridgeHalted = true;
      }
    });
  };

  // Keep each page on the normal bridge for authorization, cancellation and call limits.
  const assetContent = "GET /api/assets/{assetId}/content";
  const getApiJson = async ({ operationId, pathParams, query }) => {
    if (typeof operationId !== "string" || !operationId.startsWith("GET ")) {
      throw new _TypeError("getApiJson requires a GET operation");
    }
    let request = { operationId, pathParams, query };
    let offsetBytes = 0;
    let totalBytes;
    let pagination;
    let text = "";
    for (;;) {
      const page = await callTool("call_api", { ...request, responseText: { offsetBytes } });
      const window = page.responseText;
      if (!page.ok) {
        let detail = page.error;
        if (!detail && page.status === 400 && window?.offsetBytes === 0 &&
            window.nextOffsetBytes === null && typeof page.data === "string" &&
            page.contentType?.startsWith("application/json")) {
          try {
            const message = _JSONParse(page.data)?.error;
            if (typeof message === "string") detail = message.slice(0, 512);
          } catch {
            detail = undefined;
          }
        }
        throw new _TypeError("API GET failed (" + page.status + ")" + (detail ? ": " + detail : ""));
      }
      if (offsetBytes === 0) pagination = page.pagination;
      totalBytes ??= window?.totalBytes;
      if (typeof page.data !== "string" || window?.offsetBytes !== offsetBytes ||
          window.totalBytes !== totalBytes || (page.status === 206 && request.operationId !== assetContent)) {
        throw new _TypeError("Incomplete API response");
      }
      text += page.data;
      const next = window.nextOffsetBytes;
      if (next === null) return { data: _JSONParse(text), pagination };
      if (!Number.isSafeInteger(next) || next <= offsetBytes || next >= totalBytes) {
        throw new _TypeError("Invalid API response cursor");
      }
      if (request.operationId !== assetContent) {
        const assetId = page.artifact?.artifactId;
        if (!assetId) throw new _TypeError("Missing API response snapshot");
        request = { operationId: assetContent, pathParams: { assetId } };
      }
      offsetBytes = next;
    }
  };

  const decodeBase64Utf8 = (value) => {
    if (typeof value !== "string") throw new _TypeError("Expected a base64 string");
    const text = rawBridge("decodeBase64Utf8", value);
    if (text === null) throw new _TypeError("Expected a base64 string of at most 2 MiB");
    if (typeof text !== "string") throw new _TypeError("Invalid base64 or UTF-8");
    return text;
  };

  const hasApi = toolsCatalog.some(tool => tool.name === "call_api");
  const paperclipTarget = _freeze({
    tools: listTools,
    decodeBase64Utf8,
    ...(hasApi ? { getApiJson } : {}),
    call: callTool,
  });

  const RESERVED_PROXY_KEYS = new _Set([
    "then",
    "toJSON",
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
  ]);

  const paperclip = _freeze(
    new _Proxy(paperclipTarget, {
      get(target, prop) {
        if (typeof prop === "symbol" || _ReflectApply(_setHas, RESERVED_PROXY_KEYS, [prop])) {
          return undefined;
        }
        if (_hasOwn(target, prop)) {
          return target[prop];
        }
        return (toolArgs = {}) => callTool(prop, toolArgs);
      },
      has(target, prop) {
        if (typeof prop === "symbol" || _ReflectApply(_setHas, RESERVED_PROXY_KEYS, [prop])) {
          return false;
        }
        return _hasOwn(target, prop);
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
    const nameDesc = _getOwnPropertyDescriptor(err, "name");
    const msgDesc = _getOwnPropertyDescriptor(err, "message");
    const codeDesc = _getOwnPropertyDescriptor(err, "code");
    const statusDesc = _getOwnPropertyDescriptor(err, "status");
    const protoName =
      _errorNameDesc && "value" in _errorNameDesc && typeof _errorNameDesc.value === "string"
        ? _errorNameDesc.value
        : "Error";
    const errorObj = isErrorLike(err);
    const name =
      nameDesc && "value" in nameDesc && typeof nameDesc.value === "string"
        ? nameDesc.value
        : errorObj && typeof err.name === "string"
          ? err.name
          : protoName;
    const message =
      msgDesc && "value" in msgDesc && typeof msgDesc.value === "string"
        ? msgDesc.value
        : errorObj && typeof err.message === "string"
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
    revoke: () => {
      revoked = true;
    },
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
  const memoryUsage = process.memoryUsage.bind(process);

  stdin.on("error", () => {});
  process.stdout.on("error", () => {});

  const MAX_LOG_BYTES = ${SCRIPT_MAX_LOG_BYTES};
  const MAX_BUFFER_BYTES = ${SCRIPT_CHILD_HEAP_MIB * 1024 * 1024};
  const MAX_CHILD_RSS_BYTES = 256 * 1024 * 1024;
  const MAX_REUSE_RSS_BYTES = 128 * 1024 * 1024;
  const MAX_REUSE_HEAP_BYTES = 32 * 1024 * 1024;
  const MAX_REUSE_ARRAY_BUFFERS_BYTES = 16 * 1024 * 1024;
  const MAX_LINE_BYTES = ${SCRIPT_MAX_STDIN_LINE_BYTES};
  const DEFAULT_MAX_TOOL_CALLS = 50;

  let processHalted = false;
  let active = false;
  let currentInvocationId = 0;
  let frameToken = null;
  let persistentMode = false;
  let invocationHalted = false;
  let maxToolCalls = DEFAULT_MAX_TOOL_CALLS;
  let totalCallsAttempted = 0;
  let nextCallId = 1;
  let logsBytes = 2; // Account for JSON array wrapper "[]".
  let logsTruncated = false;
  let logs = [];
  const pendingCalls = new Map();
  let memWatchdog = null;

  const stopMemWatchdog = () => {
    if (memWatchdog !== null) {
      clearInterval(memWatchdog);
      memWatchdog = null;
    }
  };

  const sendFrame = (payload, invocationId) => {
    if (processHalted || invocationHalted || !frameToken || invocationId !== currentInvocationId) return;
    stdoutWrite(JSON.stringify({ ...payload, token: frameToken }) + "\\n");
  };

  const memoryExceeded = () => {
    const usage = memoryUsage();
    return (
      usage.arrayBuffers > MAX_BUFFER_BYTES ||
      usage.external > MAX_BUFFER_BYTES * 2 ||
      usage.rss > MAX_CHILD_RSS_BYTES
    );
  };

  const canReuseProcess = () => {
    if (!persistentMode || processHalted || pendingCalls.size > 0) return false;
    const usage = memoryUsage();
    return (
      usage.arrayBuffers <= MAX_REUSE_ARRAY_BUFFERS_BYTES &&
      usage.external <= MAX_BUFFER_BYTES &&
      usage.heapUsed <= MAX_REUSE_HEAP_BYTES &&
      usage.rss <= MAX_REUSE_RSS_BYTES
    );
  };

  const finishWithFrame = (payload, exitCode, allowReuse = false) => {
    if (processHalted || invocationHalted) return;
    invocationHalted = true;
    active = false;
    stopMemWatchdog();
    pendingCalls.clear();
    const token = frameToken;
    frameToken = null;
    if (!token) {
      processHalted = true;
      exit(exitCode);
      return;
    }
    const reusable = Boolean(allowReuse && canReuseProcess());
    const out = reusable ? { ...payload, reusable: true, token } : { ...payload, token };
    const line = JSON.stringify(out) + "\\n";
    if (reusable) {
      stdoutWrite(line);
    } else {
      processHalted = true;
      stdoutWrite(line, () => exit(exitCode));
    }
  };

  const failMemoryLimit = () => {
    finishWithFrame({
      type: "error",
      error: {
        name: "RangeError",
        code: "paperclip_runner_script_memory_limit_exceeded",
        message: "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit",
      },
      logs,
      logsTruncated,
    }, 0, false);
  };

  const startMemWatchdog = () => {
    stopMemWatchdog();
    memWatchdog = setInterval(() => {
      if (!processHalted && active && !invocationHalted && memoryExceeded()) {
        failMemoryLimit();
      }
    }, 25);
    memWatchdog.unref();
  };

  const appendLog = (level, text) => {
    if (logsTruncated) return;
    const line = level === "log" ? text : "[" + level + "] " + text;
    const commaBytes = logs.length > 0 ? 1 : 0;
    const budget = MAX_LOG_BYTES - logsBytes - commaBytes;
    if (budget < 2) {
      logsTruncated = true;
      return;
    }
    const fullJsonBytes = Buffer.byteLength(JSON.stringify(line), "utf8");
    if (fullJsonBytes <= budget) {
      logs.push(line);
      logsBytes += commaBytes + fullJsonBytes;
      return;
    }
    const raw = Buffer.from(line, "utf8");
    let end = Math.min(raw.length, Math.max(0, budget - 2));
    while (end > 0) {
      while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
      if (end <= 0) break;
      const slice = raw.subarray(0, end).toString("utf8");
      const sliceJsonBytes = Buffer.byteLength(JSON.stringify(slice), "utf8");
      if (sliceJsonBytes <= budget) {
        logs.push(slice);
        logsBytes += commaBytes + sliceJsonBytes;
        break;
      }
      // Shrink proportionally when JSON escaping (quotes/control chars) expands encoded length.
      end = Math.min(end - 1, Math.floor((end * budget) / sliceJsonBytes));
    }
    logsTruncated = true;
  };

  const createRawBridge = (invocationId) => Object.setPrototypeOf((op, payloadJson, onOk, onErr) => {
    if (processHalted || invocationHalted || invocationId !== currentInvocationId) return false;
    if (memoryExceeded()) {
      failMemoryLimit();
      if (typeof onErr === "function") {
        onErr(JSON.stringify({
          code: "paperclip_runner_script_memory_limit_exceeded",
          message: "paperclip_runner_script_memory_limit_exceeded: ArrayBuffer allocation exceeds 64 MiB sandbox limit",
        }));
      }
      return false;
    }
    if (op === "decodeBase64Utf8") {
      // This operation takes a raw string to avoid JSON copies before the size check.
      if (typeof payloadJson !== "string" || payloadJson.length > 2 * 1024 * 1024) return null;
      // Return only primitives across the VM boundary. Buffer accepts malformed input,
      // so require a canonical round trip after removing line wrapping.
      try {
        const encoded = payloadJson.replace(/[ \\t\\r\\n]/g, "");
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded || !require("node:buffer").isUtf8(bytes)) return false;
        return bytes.toString("utf8");
      } catch {
        return false;
      }
    }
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
      return logsTruncated ? "truncated" : true;
    }
    if (op === "call") {
      totalCallsAttempted += 1;
      if (totalCallsAttempted > maxToolCalls || pendingCalls.size >= maxToolCalls) {
        const limitErr = {
          name: "Error",
          code: "paperclip_runner_script_call_limit_exceeded",
          message:
            "paperclip_runner_script_call_limit_exceeded: Script exceeded the maximum of " +
            maxToolCalls +
            " inner tool calls.",
        };
        finishWithFrame({
          type: "error",
          error: limitErr,
          logs,
          logsTruncated,
        }, 0, false);
        if (typeof onErr === "function") {
          onErr(JSON.stringify(limitErr));
        }
        return false;
      }
      const id = nextCallId++;
      let parsed;
      try {
        parsed = JSON.parse(payloadJson);
      } catch {
        onErr(JSON.stringify({ message: "Invalid tool call payload" }));
        return true;
      }
      pendingCalls.set(id, { onOk, onErr });
      sendFrame({
        type: "call",
        id,
        tool: parsed.tool,
        args: parsed.args,
      }, invocationId);
      return true;
    }
    return true;
  }, null);

  const runScript = async (initFrame, invocationId) => {
    let vmApi = null;
    try {
      const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
      const setupFactory = vm.compileFunction(${JSON.stringify(VM_SETUP_SOURCE)}, [], {
        parsingContext: context,
      });
      const setup = setupFactory();
      vmApi = setup(
        createRawBridge(invocationId),
        JSON.stringify(Array.isArray(initFrame.tools) ? initFrame.tools : []),
        JSON.stringify(initFrame.args && typeof initFrame.args === "object" ? initFrame.args : {}),
        MAX_BUFFER_BYTES
      );
      let script;
      try {
        script = new vm.Script(
          '"use strict";\\n(async function(paperclip, args, console) {\\n"use strict";\\n' +
            initFrame.code +
            "\\n})",
          { filename: "paperclip-script.js" }
        );
      } catch (syntaxErr) {
        vmApi = null;
        finishWithFrame({
          type: "error",
          error: {
            name: syntaxErr && typeof syntaxErr.name === "string" ? syntaxErr.name : "SyntaxError",
            message: syntaxErr && typeof syntaxErr.message === "string" ? syntaxErr.message : String(syntaxErr),
          },
          logs,
          logsTruncated,
        }, 0, false);
        return;
      }
      const userFn = script.runInContext(context);
      if (typeof userFn !== "function") {
        throw new SyntaxError("Invalid script body");
      }
      const resultJson = await vmApi.run(userFn);
      if (invocationId !== currentInvocationId) return;
      vmApi.revoke();
      const hasPendingCalls = pendingCalls.size > 0;
      const result = JSON.parse(resultJson);
      if (persistentMode && !hasPendingCalls) {
        // Yield to the check phase so any remaining microtasks from the script
        // must fully drain before the worker is eligible for reuse. An infinite
        // detached async/microtask loop will never reach setImmediate and will
        // be SIGKILLed by the parent execution deadline.
        await new Promise((resolve) => setImmediate(resolve));
        if (invocationId !== currentInvocationId || processHalted || invocationHalted) return;
      }
      vmApi = null;
      finishWithFrame({ type: "return", result, logs, logsTruncated }, 0, !hasPendingCalls && pendingCalls.size === 0);
    } catch (err) {
      if (invocationId !== currentInvocationId) return;
      try {
        vmApi?.revoke();
      } catch {}
      let errorInfo;
      try {
        errorInfo = vmApi ? vmApi.extractError(err) : { name: err?.name, message: String(err?.message ?? err) };
      } catch {
        errorInfo = { message: "Script error" };
      }
      vmApi = null;
      finishWithFrame({ type: "error", error: errorInfo, logs, logsTruncated }, 0, false);
    }
  };

  const handleLine = (line) => {
    if (!line || processHalted) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
    if (!active) {
      if (frame.type === "response") return;
      if (
        frame.type !== "init" ||
        typeof frame.token !== "string" ||
        frame.token.length < 32 ||
        typeof frame.code !== "string"
      ) {
        processHalted = true;
        exit(1);
        return;
      }
      active = true;
      invocationHalted = false;
      currentInvocationId += 1;
      frameToken = frame.token;
      persistentMode = frame.persistent === true;
      maxToolCalls =
        typeof frame.maxToolCalls === "number" && Number.isInteger(frame.maxToolCalls) && frame.maxToolCalls > 0
          ? frame.maxToolCalls
          : DEFAULT_MAX_TOOL_CALLS;
      totalCallsAttempted = 0;
      logsBytes = 2;
      logsTruncated = false;
      logs = [];
      pendingCalls.clear();
      startMemWatchdog();
      void runScript(frame, currentInvocationId);
      return;
    }
    if (frame.type === "init") {
      processHalted = true;
      exit(1);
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

  stdin.on("end", () => {
    processHalted = true;
    stopMemWatchdog();
    exit(0);
  });
  stdin.on("close", () => {
    processHalted = true;
    stopMemWatchdog();
    exit(0);
  });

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
