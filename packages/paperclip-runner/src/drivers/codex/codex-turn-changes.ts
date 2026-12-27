type TurnState = {
  activeTurnId: string | null;
  terminalTurns: ReadonlyMap<string, unknown>;
};

export function watchTurnChanges(state: TurnState) {
  const activeBefore = state.activeTurnId;
  const terminalBefore = new Set(state.terminalTurns.keys());
  return {
    ended: (turnId: string) => state.terminalTurns.has(turnId) && !terminalBefore.has(turnId),
    started: (turnId: string) => state.activeTurnId === turnId && turnId !== activeBefore,
  };
}
