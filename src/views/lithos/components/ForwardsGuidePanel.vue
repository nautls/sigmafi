<script setup lang="ts">
import { ExternalLinkIcon, XIcon } from "@zhuowenli/vue-feather-icons";
import { ref } from "vue";
import { formatAmount, formatInteger } from "../forwardFormat";
import { type ForwardAccumulator, RECORD_REWARD, SIDE_FEE } from "@/services/lithos/forwards";
import { boxUrlFor } from "@/utils";

defineProps<{ accumulator: ForwardAccumulator | null }>();
const dialog = ref<HTMLDialogElement>();
function open() {
  dialog.value?.showModal();
  dialog.value?.scrollTo(0, 0);
}
defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    aria-labelledby="guide-title"
    class="sf-scroll"
    @click.self="dialog?.close()"
  >
    <div>
      <header>
        <h2 id="guide-title" class="sf-display">How Difficulty Futures work</h2>
        <button type="button" aria-label="Close guide" @click="dialog?.close()">
          <x-icon size="19" />
        </button>
      </header>
      <div class="body">
        <p>
          Two traders choose a target for Ergo’s mining difficulty, called the <b>strike</b>. At
          settlement, the average difficulty across the selected epochs determines who gets more of
          the locked LIT.
        </p>
        <ol>
          <li>
            <b>Choose your dates.</b> Each epoch lasts 128 blocks, roughly 4 hours and 16 minutes.
            Standard contracts share the same epoch boundaries for everyone. Dates are estimates in
            your local time.
          </li>
          <li>
            <b>Choose a side.</b> Long receives LIT from Short when the average is above the strike.
            Below it, Short receives LIT from Long. At the strike, both get their margin back and
            pay the fee.
          </li>
          <li>
            <b>Take or post an offer.</b> In the order book, Long and Short show the side you take.
            An offer fills in full. A new offer locks funds until another trader fills it or you
            cancel it, even after expiry.
          </li>
        </ol>
        <div class="example">
          <h3 class="sf-display">An example with 200 LIT</h3>
          Each 1% difference transfers 5% of margin. If the strike is 60T and the average reaches
          63T (+5%), Long receives 50 LIT from Short.
          <div><strong>Long +42.5 LIT</strong><strong>Short −57.5 LIT</strong></div>
          Net of the {{ formatAmount(SIDE_FEE) }} LIT fee per side. At a 20% move the full margin
          changes hands. You can lose your entire margin plus the fee. ERG costs are separate.
        </div>
        <details>
          <summary>Reading the chart and next epoch</summary>
          <p>
            T stands for trillion. MA 16 is the mean of the latest 16 epochs, including the current
            one. The chart matches the moving average to your contract length and skips incomplete
            windows.
          </p>
          <p>
            The diamond projects the next retarget using recent epoch durations and the current
            pace. Early estimates can change sharply. By the last block the next value is known, so
            trading starts at least two epochs ahead. “Next” only sets a strike.
          </p>
        </details>
        <details>
          <summary>After an offer fills</summary>
          <p>
            Filled contracts stay open until settlement. The on-chain recorder stores epoch
            difficulties from Ergo block headers. Anyone can settle once every epoch in the window
            is recorded. If an unsettled window ages out of the 128-epoch history, each side can
            recover its margin. Go to Portfolio → Difficulty Futures to track your positions
            and cancel unfilled offers.
          </p>
          <a
            v-if="accumulator"
            :href="boxUrlFor(accumulator.box.boxId, accumulator.box.transactionId, 'lithos')"
            target="_blank"
            rel="noopener noreferrer"
          >
            Recorded through epoch {{ formatInteger(accumulator.lastEpoch) }} ·
            {{ formatInteger(accumulator.lit / RECORD_REWARD) }} records funded
            <external-link-icon size="13" />
          </a>
        </details>
        <details>
          <summary>Hedging mining income</summary>
          <p>
            Higher difficulty can reduce rewards for the same mining power. A Long position can
            offset part of that drop. Payouts are capped and paid in LIT, so they won’t track your
            mining revenue exactly. Review pending offers as difficulty changes.
          </p>
        </details>
        <a
          href="https://www.lithosprotocol.org/docs/extensions/difficulty-forwards"
          target="_blank"
          rel="noopener noreferrer"
          >Lithos contract documentation <external-link-icon size="14"
        /></a>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
dialog {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(570px, 94vw);
  max-height: 88dvh;
  background: var(--sf-card);
  color: var(--sf-ink);
  border: 1px solid var(--sf-line-strong);
  border-radius: 24px 9px 24px 24px;
  box-shadow: var(--sf-shadow-popover);
  overscroll-behavior: contain;
}
dialog::backdrop {
  background: rgba(4, 8, 20, 0.58);
  backdrop-filter: blur(8px);
}
header {
  position: sticky;
  top: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 15px 20px;
  background: var(--sf-card-glass);
  backdrop-filter: blur(16px);
  border-bottom: 1px solid var(--sf-line);
}
button {
  display: grid;
  place-items: center;
  border-radius: 10px;
  min-width: 36px;
  height: 36px;
  background: var(--sf-well-soft);
}
h2 {
  font-size: 21px;
  font-weight: 650;
  line-height: 1.12;
}
.body {
  padding: 20px 22px;
  color: var(--sf-ink-2);
  font-size: 13px;
  line-height: 1.65;
}
ol {
  list-style: decimal;
  margin: 14px 0 16px 16px;
}
li {
  padding-left: 4px;
  margin-top: 8px;
}
li::marker,
a {
  color: var(--sf-cobalt);
  font-weight: 600;
}
.example {
  background: linear-gradient(120deg, var(--sf-cobalt-soft), var(--sf-well-soft));
  padding: 16px;
  border-radius: 16px 5px 16px 16px;
  margin-bottom: 14px;
}
.example div {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  margin: 8px 0;
}
h3 {
  font-size: 16px;
  font-weight: 600;
  margin-bottom: 4px;
}
strong {
  color: var(--sf-bid);
}
strong + strong {
  color: var(--sf-ask);
}
details {
  border-bottom: 1px solid var(--sf-line);
  padding: 12px 0;
}
summary {
  cursor: pointer;
  font-weight: 600;
}
details p {
  margin-top: 8px;
}
a {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
}
</style>
