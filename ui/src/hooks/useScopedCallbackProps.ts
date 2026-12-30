import { useLayoutEffect, useMemo, useRef } from "react";

type Callback = (...args: never[]) => unknown;

interface CallbackScope {
  latest: object;
  stable: Map<string, Callback>;
}

export function useScopedCallbackProps<Props extends object>(props: Props, scope: unknown): Props {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const callbacks = useMemo<CallbackScope>(() => ({ latest: props, stable: new Map() }), [scope]);
  useLayoutEffect(() => {
    callbacks.latest = props;
  });
  const result = { ...props } as Record<string, unknown>;
  for (const [name, value] of Object.entries(props)) {
    if (typeof value !== "function") continue;
    let stable = callbacks.stable.get(name);
    if (!stable) {
      stable = (...args) => (callbacks.latest as Record<string, Callback | undefined>)[name]?.(...args);
      callbacks.stable.set(name, stable);
    }
    result[name] = stable;
  }
  return result as Props;
}

export function useStructurallyShared<Value>(value: Value, share: (previous: Value, next: Value) => Value): Value {
  const previous = useRef(value);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shared = useMemo(() => share(previous.current, value), [value]);
  useLayoutEffect(() => {
    previous.current = shared;
  }, [shared]);
  return shared;
}
