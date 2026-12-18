<script setup lang="ts">
import { ExternalLinkIcon } from "@zhuowenli/vue-feather-icons";
import { computed } from "vue";
import {
  epochEnd,
  epochStart,
  formatEpochAt,
  formatEpochsCount,
  formatInteger,
  formatSpanBlocks
} from "../forwardFormat";
import { EPOCH_LENGTH, MIN_LEAD, RECORD_REWARD } from "@/services/lithos/forwards";
import type { ForwardAccumulator } from "@/services/lithos/forwards";
import { boxUrlFor } from "@/utils";

const props = defineProps<{
  currentEpoch: number | null;
  creationEpoch: number | null;
  blocksLeft: number | null;
  accumulator: ForwardAccumulator | null;
  showBlocks: boolean;
}>();

const RADIUS = 50;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const blocksDone = computed(() =>
  props.blocksLeft === null ? 0 : Math.max(0, Math.min(EPOCH_LENGTH, EPOCH_LENGTH - props.blocksLeft))
);

const fraction = computed(() =>
  props.blocksLeft === null ? 0 : Math.max(0, Math.min(1, blocksDone.value / EPOCH_LENGTH))
);

const pctLabel = computed(() =>
  props.blocksLeft === null ? "—" : `${Math.round(fraction.value * 100)}%`
);

const dashOffset = computed(() => CIRCUMFERENCE * (1 - fraction.value));

const tipCoords = computed(() => {
  const angle = fraction.value * 2 * Math.PI - Math.PI / 2;
  return {
    x: 66 + RADIUS * Math.cos(angle),
    y: 66 + RADIUS * Math.sin(angle)
  };
});

const nextEpochStartBlock = computed(() =>
  props.currentEpoch === null ? null : epochStart(props.currentEpoch + 1)
);

const earliestStartEpoch = computed(() =>
  props.creationEpoch === null ? null : props.creationEpoch + MIN_LEAD
);

const recordingsFunded = computed(() =>
  props.accumulator ? Number(props.accumulator.lit / RECORD_REWARD) : null
);

function onCardPointerMove(e: MouseEvent) {
  const el = e.currentTarget as HTMLElement;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
  el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
}
</script>

<template>
  <section
    class="sf-bento epoch-ring-card flex flex-col justify-between overflow-hidden rounded-[22px] rounded-tr-[8px]"
    aria-labelledby="epoch-ring-heading"
    @mousemove="onCardPointerMove"
  >
    <span class="card-beam" aria-hidden="true" />
    <div class="sf-panel-head flex items-center justify-between gap-1.5 px-2.5 py-1.5">
      <div>
        <div
          class="sf-mono text-[9.5px] font-semibold uppercase tracking-[0.11em] text-[color:var(--sf-cobalt)]"
        >
          {{ showBlocks ? "Retarget Cycle" : "Current Epoch" }}
        </div>
        <h2 id="epoch-ring-heading" class="sf-display text-[15px] font-bold text-[color:var(--sf-ink)]">
          {{ currentEpoch !== null ? formatEpochAt(currentEpoch, showBlocks) : "Epoch clock" }}
        </h2>
      </div>
      <span
        v-if="blocksLeft !== null"
        class="sf-mono rounded-[6px] border border-[color:var(--sf-line-cobalt)] bg-[color:var(--sf-cobalt-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[color:var(--sf-cobalt)]"
      >
        {{ blocksDone }}/{{ EPOCH_LENGTH }}
      </span>
    </div>

    <div class="epoch-ring-body grid flex-1 items-center gap-1.5 px-2.5 py-1.5">
      <!-- Radial SVG Progress Ring -->
      <div class="relative mx-auto grid h-[88px] w-[88px] place-items-center">
        <div class="ring-aura" aria-hidden="true" />
        <svg
          viewBox="0 0 132 132"
          class="relative z-10 h-full w-full overflow-visible"
          role="img"
          :aria-label="
            blocksLeft === null
              ? 'Waiting for current epoch progress'
              : `Epoch progress ${Math.round(fraction * 100)} percent, ${blocksDone} of ${EPOCH_LENGTH} blocks`
          "
        >
          <defs>
            <linearGradient id="dfEpochRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="var(--sf-cobalt)" />
              <stop offset="100%" stop-color="var(--sf-bid)" />
            </linearGradient>
            <filter id="dfRingGlow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="2.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          <!-- Background track -->
          <circle
            cx="66"
            cy="66"
            :r="RADIUS"
            fill="none"
            stroke="var(--sf-line-strong)"
            stroke-opacity="0.55"
            stroke-width="8"
          />

          <!-- Subtle 16-tick clock marks -->
          <circle
            cx="66"
            cy="66"
            :r="RADIUS - 10"
            fill="none"
            stroke="var(--sf-line)"
            stroke-width="1"
            stroke-dasharray="2 10.6"
          />

          <!-- Active arc -->
          <circle
            v-if="blocksLeft !== null"
            cx="66"
            cy="66"
            :r="RADIUS"
            fill="none"
            stroke="url(#dfEpochRingGrad)"
            stroke-width="8"
            stroke-linecap="round"
            :stroke-dasharray="CIRCUMFERENCE"
            :stroke-dashoffset="dashOffset"
            transform="rotate(-90 66 66)"
            filter="url(#dfRingGlow)"
            class="ring-arc"
          />

          <!-- Leading pulse bead -->
          <circle
            v-if="blocksLeft !== null && fraction > 0.02"
            :cx="tipCoords.x"
            :cy="tipCoords.y"
            r="4.2"
            fill="var(--sf-card-elevated)"
            stroke="var(--sf-bid)"
            stroke-width="2"
            class="ring-bead"
          />
        </svg>

        <div class="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center text-center">
          <div
            class="sf-serif text-[21px] font-semibold leading-none tracking-[-0.03em] text-[color:var(--sf-ink)]"
          >
            {{ pctLabel }}
          </div>
          <div class="sf-mono mt-0.5 text-[8.5px] leading-tight text-[color:var(--sf-muted)]">
            <template v-if="currentEpoch !== null && showBlocks && nextEpochStartBlock !== null">
              to #{{ formatInteger(nextEpochStartBlock) }}
            </template>
            <template v-else-if="currentEpoch !== null">
              ~{{ formatSpanBlocks((blocksLeft ?? 0) + 1) }} left
            </template>
            <template v-else>Syncing tip</template>
          </div>
        </div>
      </div>

      <!-- Epoch Telemetry Rows -->
      <dl class="epoch-ring-readings space-y-1 text-[10.5px] leading-tight">
        <div class="flex items-center justify-between gap-1.5">
          <dt class="text-[color:var(--sf-muted)]">Retarget in</dt>
          <dd class="sf-mono text-right font-semibold text-[color:var(--sf-ink)]">
            <template v-if="blocksLeft !== null">
              {{ formatInteger(blocksLeft + 1) }} {{ blocksLeft === 0 ? "blk" : "blks" }}
              <span class="font-normal text-[color:var(--sf-dim)]">
                · ~{{ formatSpanBlocks(blocksLeft + 1) }}
              </span>
            </template>
            <template v-else>—</template>
          </dd>
        </div>

        <div class="flex items-center justify-between gap-1.5">
          <dt class="text-[color:var(--sf-muted)]">Earliest window</dt>
          <dd class="sf-mono text-right font-semibold text-[color:var(--sf-bid)]">
            {{
              earliestStartEpoch !== null
                ? formatEpochAt(earliestStartEpoch, showBlocks)
                : "—"
            }}
          </dd>
        </div>

        <div class="flex items-center justify-between gap-1.5">
          <dt class="text-[color:var(--sf-muted)]">Recorded to</dt>
          <dd class="sf-mono flex items-center justify-end gap-0.5 font-semibold text-[color:var(--sf-ink)]">
            <template v-if="accumulator">
              <span>
                {{
                  showBlocks
                    ? `Block ${formatInteger(epochEnd(accumulator.lastEpoch))}`
                    : `Epoch ${formatInteger(accumulator.lastEpoch)}`
                }}
              </span>
              <a
                class="inline-flex rounded p-0.5 text-[color:var(--sf-muted)] transition-colors hover:text-[color:var(--sf-cobalt)]"
                :href="boxUrlFor(accumulator.box.boxId, accumulator.box.transactionId, 'lithos')"
                aria-label="Inspect accumulator box in explorer"
                title="View difficulty accumulator box in explorer"
                target="_blank"
                rel="noopener noreferrer"
              >
                <external-link-icon class="h-3 w-3" />
              </a>
            </template>
            <template v-else>—</template>
          </dd>
        </div>

        <div class="flex items-center justify-between gap-1.5">
          <dt class="text-[color:var(--sf-muted)]">Recording funded</dt>
          <dd class="sf-mono text-right font-semibold text-[color:var(--sf-ink)]">
            <template v-if="recordingsFunded !== null">
              {{ formatEpochsCount(recordingsFunded, showBlocks, true) }}
              <span class="font-normal text-[color:var(--sf-dim)]">
                · ~{{ formatSpanBlocks(recordingsFunded * EPOCH_LENGTH) }}
              </span>
            </template>
            <template v-else>—</template>
          </dd>
        </div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
.epoch-ring-card {
  position: relative;
}

@container (max-width: 609px) {
  .epoch-ring-body {
    grid-template-columns: 88px minmax(0, 1fr);
    gap: 10px;
  }
}

.card-beam {
  position: absolute;
  top: 0;
  left: 14%;
  right: 14%;
  height: 2px;
  border-radius: 0 0 999px 999px;
  pointer-events: none;
  z-index: 4;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(var(--sf-cobalt-rgb), 0.72),
    rgba(var(--sf-bid-rgb), 0.72),
    transparent
  );
  opacity: 0.78;
}

.ring-aura {
  position: absolute;
  inset: 14px;
  border-radius: 9999px;
  pointer-events: none;
  background: radial-gradient(
    circle,
    rgba(var(--sf-cobalt-rgb), 0.16),
    rgba(var(--sf-bid-rgb), 0.08) 54%,
    transparent 74%
  );
  filter: blur(12px);
}

.ring-arc {
  transition: stroke-dashoffset 0.85s var(--sf-ease);
}

.ring-bead {
  transition:
    cx 0.85s var(--sf-ease),
    cy 0.85s var(--sf-ease);
}
</style>
