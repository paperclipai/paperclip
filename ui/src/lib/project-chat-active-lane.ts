let activeLaneId: string | null = null;

export function activeProjectChatLane(): string | null {
  return activeLaneId;
}

export function setActiveProjectChatLane(laneId: string): () => void {
  activeLaneId = laneId;
  return () => {
    if (activeLaneId === laneId) activeLaneId = null;
  };
}
