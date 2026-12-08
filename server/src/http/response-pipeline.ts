import type { ServerResponse } from "node:http";
import type { PipelineOptions } from "node:stream";
import { pipeline } from "node:stream/promises";

const PIPELINE_INTERNAL_CLOSE_LISTENERS = 8;
const PIPELINE_INTERNAL_FINISH_LISTENERS = 5;
const reservedResponses = new WeakSet<ServerResponse>();

export function pipelineToResponse(
  source: NodeJS.ReadableStream,
  res: ServerResponse,
  options?: PipelineOptions,
): Promise<void> {
  if (!reservedResponses.has(res)) {
    const currentMax = res.getMaxListeners();
    if (currentMax !== 0) {
      const needed = Math.max(
        res.listenerCount("close") + PIPELINE_INTERNAL_CLOSE_LISTENERS,
        res.listenerCount("finish") + PIPELINE_INTERNAL_FINISH_LISTENERS,
      );
      const boundedNeeded = Math.min(needed, currentMax + PIPELINE_INTERNAL_CLOSE_LISTENERS);
      if (boundedNeeded > currentMax) {
        res.setMaxListeners(boundedNeeded);
      }
      reservedResponses.add(res);
    }
  }
  return options ? pipeline(source, res, options) : pipeline(source, res);
}
