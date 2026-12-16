function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function createAcpxConfigAdmission(expected: string, options: { label: string; configId: string; supportedValues: readonly string[]; restoring?: boolean; sessionMode?: boolean; reselectsRestoredMode?: boolean; admitsInitialMatch?: boolean }) {
  type State = { sessionId: string | null; mode: string | null; error: Error | null; admitted: boolean };
  let current: State | null = null;
  let selectedOnce = options.restoring === true;
  const drifts = (state: State, mode: unknown) => selectedOnce && mode !== expected && (state.admitted || options.reselectsRestoredMode !== true);
  const failure = (detail: string) => new Error(`${options.label} admission failed: ${detail}`);
  const assertReady = () => {
    if (current?.error) throw current.error;
    if (!selectedOnce || !current?.sessionId || current.mode !== expected) throw failure("native mode does not acknowledge the selected mode");
  };
  const readMode = (result: Record<string, unknown>, session: boolean): string => {
    const configs = Array.isArray(result.configOptions) ? result.configOptions.filter(value => object(value).id === options.configId) : [];
    if (configs.length !== 1) throw failure("native mode configuration is missing or ambiguous");
    const mode = object(configs[0]).currentValue;
    if (typeof mode !== "string" || !options.supportedValues.includes(mode)) throw failure("native mode is unsupported");
    if (session && options.sessionMode && object(result.modes).currentModeId !== mode) throw failure("native mode acknowledgements conflict");
    return mode;
  };
  return {
    assertReady,
    isReady() { assertNoError(); return selectedOnce && current?.sessionId != null && current.mode === expected; },
    createGuard() {
      const state: State = { sessionId: null, mode: null, error: null, admitted: false };
      current = state;
      const pending = new Map<string | number, { method: string; sessionId: unknown; selectsMode: boolean }>();
      return (direction: "inbound" | "outbound", value: unknown): void => {
        if (current !== state) throw failure("connection authority was replaced");
        assertNoError();
        const message = object(value);
        const params = object(message.params);
        try {
          if (direction === "outbound") {
            const method = message.method;
            if (method === "session/prompt") {
              assertReady();
              if (params.sessionId !== state.sessionId) throw failure("prompt belongs to a different session");
            } else if (method === "session/new" || method === "session/load" || method === "session/resume" || method === "session/set_config_option") {
              if (typeof message.id !== "string" && typeof message.id !== "number") throw failure("uncorrelated mode request");
              if (pending.has(message.id)) throw failure("duplicate mode request identity");
              if (pending.size) throw failure("overlapping native admission controls");
              if (method === "session/new" || method === "session/load" || method === "session/resume") {
                if (pending.size) throw failure("overlapping session admission");
                state.sessionId = null; state.mode = null;
              } else {
                if (!state.sessionId || params.sessionId !== state.sessionId) throw failure("configuration belongs to a different session");
                if (params.configId === options.configId && params.value !== expected) throw failure("configuration changes the selected mode");
                state.mode = null; // No prompt may race unacknowledged native configuration.
              }
              pending.set(message.id, { method, sessionId: params.sessionId, selectsMode: params.configId === options.configId });
            } else if (options.sessionMode && method === "session/set_mode") {
              if (!state.sessionId || params.sessionId !== state.sessionId || params.modeId !== expected) throw failure("mode control changes the selected mode");
              state.mode = null;
            }
            return;
          }
          if (message.method === "session/update" && object(params.update).sessionUpdate === "config_option_update") {
            const update = object(params.update);
            if (Array.isArray(update.configOptions) && update.configOptions.some(value => object(value).id === options.configId)) {
              if (state.sessionId && params.sessionId !== state.sessionId) throw failure("mode update belongs to a different session");
              const observed = readMode(update, false);
              if (drifts(state, observed)) throw failure("native mode drifted from the selected mode");
            }
            return;
          }
          if (options.sessionMode && message.method === "session/update" && object(params.update).sessionUpdate === "current_mode_update") {
            if (state.sessionId && params.sessionId !== state.sessionId) throw failure("mode update belongs to a different session");
            if (drifts(state, object(params.update).currentModeId)) throw failure("native mode drifted from the selected mode");
            return; // Notifications alone never admit a prompt.
          }
          if (message.method !== undefined || (typeof message.id !== "string" && typeof message.id !== "number")) return;
          const request = pending.get(message.id);
          if (!request) return;
          pending.delete(message.id);
          if (message.error !== undefined) { state.mode = null; return; }
          const result = object(message.result);
          const session = request.method !== "session/set_config_option";
          const sessionId = request.method === "session/new" ? result.sessionId : request.sessionId;
          if (typeof sessionId !== "string" || !sessionId.trim()) throw failure("mode acknowledgement has no session identity");
          const mode = readMode(result, session);
          if (session && drifts(state, mode)) throw failure("restored native mode drifted from the selected mode");
          if (!session && mode !== expected && (request.selectsMode || drifts(state, mode))) throw failure("configuration did not apply the selected mode");
          if ((!session && request.selectsMode) || (session && options.admitsInitialMatch === true && mode === expected)) selectedOnce = true;
          state.sessionId = sessionId; state.mode = mode;
          if (selectedOnce && mode === expected) state.admitted = true;
        } catch (error) {
          state.error = error instanceof Error ? error : failure("invalid mode acknowledgement");
          throw state.error;
        }
      };
    },
  };
  function assertNoError() { if (current?.error) throw current.error; }
}

