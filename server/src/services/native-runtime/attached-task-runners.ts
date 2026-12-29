type AttachedTaskRunnerProbe = (pluginTaskId: string) => boolean;

let holdsAttachedRunner: AttachedTaskRunnerProbe = () => false;

export function registerAttachedTaskRunnerProbe(probe: AttachedTaskRunnerProbe): () => void {
  const previous = holdsAttachedRunner;
  holdsAttachedRunner = probe;
  return () => {
    if (holdsAttachedRunner === probe) holdsAttachedRunner = previous;
  };
}

export function hasAttachedTaskRunner(pluginTaskId: string): boolean {
  return holdsAttachedRunner(pluginTaskId);
}
