import { describe, expect, it } from "vitest";

import { getWorkerBootstrapSource } from "./sandboxed-parser-worker";

describe("sandboxed parser worker bootstrap", () => {
  it("disables child worker and object URL escape hatches", () => {
    const source = getWorkerBootstrapSource();

    expect(source).toContain('shadow("Worker")');
    expect(source).toContain('shadow("SharedWorker")');
    expect(source).toContain('shadow("Blob")');
    expect(source).toContain('shadow("RTCPeerConnection")');
    expect(source).toContain('shadow("RTCDataChannel")');
    expect(source).toContain('"createObjectURL"');
    expect(source).toContain('"revokeObjectURL"');
  });

  it("evaluates parser source in strict mode", () => {
    expect(getWorkerBootstrapSource()).toContain('\\"use strict\\";\\n{\\n" + msg.source');
  });

  it("does not include the unused parse_batch protocol branch", () => {
    expect(getWorkerBootstrapSource()).not.toContain("parse_batch");
  });

  it("implements robust, non-deletable prototype-walking shadow mechanism", () => {
    const source = getWorkerBootstrapSource();
    expect(source).toContain("Object.getPrototypeOf");
    expect(source).toContain("configurable: false");
    expect(source).toContain("writable: false");
  });
});

// Runs the real bootstrap against a WorkerGlobalScope-like object. In a
// secure context (an HTTPS page), browsers expose `caches` and `indexedDB` as
// getter-only accessors on the scope's prototype. A strict-mode assignment to
// such a property throws, which killed the worker before it set `onmessage`.
function createSecureContextScope() {
  const proto = {};
  for (const name of ["caches", "indexedDB"]) {
    Object.defineProperty(proto, name, { get: () => ({ real: name }), configurable: true, enumerable: true });
  }
  const scope = Object.create(proto) as Record<string, unknown>;
  const posted: unknown[] = [];
  scope.postMessage = (message: unknown) => posted.push(message);
  return { scope, posted };
}

function runBootstrap(scope: Record<string, unknown>) {
  // The bootstrap refers to the worker global as `self`.
  new Function("self", getWorkerBootstrapSource())(scope);
}

describe("sandboxed parser worker bootstrap in a secure context", () => {
  it("starts when lockdown globals are getter-only, and answers init with ready", () => {
    const { scope, posted } = createSecureContextScope();

    expect(() => runBootstrap(scope)).not.toThrow();
    expect(typeof scope.onmessage).toBe("function");

    const parserSource = "exports.parseStdoutLine = (line, ts) => [{ kind: 'stdout', ts, text: line }];";
    (scope.onmessage as (event: { data: unknown }) => void)({ data: { type: "init", source: parserSource } });
    expect(posted).toEqual([{ type: "ready" }]);
  });

  it("shadows getter-only globals so they read undefined and cannot be deleted", () => {
    const { scope } = createSecureContextScope();
    runBootstrap(scope);

    for (const name of ["caches", "indexedDB"]) {
      expect(scope[name]).toBeUndefined();
      expect(() => {
        "use strict";
        delete scope[name];
      }).toThrow(TypeError);
      expect(scope[name]).toBeUndefined();
    }
  });

  it("also locks the prototype chain, so the original getters are not reachable", () => {
    const { scope } = createSecureContextScope();
    const proto = Object.getPrototypeOf(scope);
    runBootstrap(scope);

    for (const name of ["caches", "indexedDB"]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      expect(descriptor).toMatchObject({ value: undefined, writable: false, configurable: false });
      expect(descriptor?.get).toBeUndefined();
      expect(proto[name]).toBeUndefined();
    }
  });

  it("fails closed when a global on the scope itself cannot be shadowed", () => {
    const { scope } = createSecureContextScope();
    Object.defineProperty(scope, "fetch", { value: () => undefined, configurable: false, writable: false });

    expect(() => runBootstrap(scope)).toThrow(/Failed to shadow sandbox global: fetch/);
  });
});
