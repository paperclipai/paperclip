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

let visibleLaneIds: ReadonlySet<string> = new Set();

export function isVisibleProjectChatLane(laneId: string): boolean {
  return visibleLaneIds.has(laneId);
}

export function setVisibleProjectChatLanes(laneIds: Iterable<string>): () => void {
  const lanes = new Set(laneIds);
  visibleLaneIds = lanes;
  return () => {
    if (visibleLaneIds === lanes) visibleLaneIds = new Set();
  };
}
