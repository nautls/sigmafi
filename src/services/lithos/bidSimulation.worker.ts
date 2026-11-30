import { estimateLithosBid, type LithosBidSimulationRequest, recommendLithosBid } from "./bidSimulation";

self.addEventListener("message", ({ data }: MessageEvent<LithosBidSimulationRequest>) => {
  const { book, blockFees, hasPermit } = data;
  self.postMessage(data.kind === "estimate"
    ? estimateLithosBid(book, data.bidNano, blockFees, hasPermit)
    : recommendLithosBid(book, blockFees, hasPermit));
});
