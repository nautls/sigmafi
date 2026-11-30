import { type LithosBidBook, recommendLithosBid } from "./bidSimulation";

self.addEventListener("message", (event: MessageEvent<{
  book: LithosBidBook;
  blockFees: bigint;
  hasPermit: boolean;
}>) => {
  const { book, blockFees, hasPermit } = event.data;
  self.postMessage(recommendLithosBid(book, blockFees, hasPermit));
});
