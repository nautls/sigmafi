<script setup lang="ts">
import {
  ArrowDownRightIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  SlidersIcon
} from "@zhuowenli/vue-feather-icons";
import { computed, ref, watch } from "vue";
import {
  difficultyMove,
  epochEnd,
  epochStart,
  estimateHeightDate,
  formatAmount,
  formatDifficulty,
  formatInteger,
  formatMove,
  formatShortDate,
  formatSpanBlocks,
  formatWindow,
  parseLit
} from "../forwardFormat";
import ForwardStrikeLadder, { type StrikeLadderBin } from "./ForwardStrikeLadder.vue";
import {
  type DifficultyPoint,
  type ForwardOffer,
  type ForwardWindow,
  lastFillHeight,
  margin,
  trailingDifficultyAverages,
  windowEnd
} from "@/services/lithos/forwards";
import { boxUrlFor, explorerTxUrl } from "@/utils";

interface OfferBookRow {
  offer: ForwardOffer;
  pending: boolean;
  mine: boolean;
  issue?: string;
}
const props = defineProps<{
  rows: readonly OfferBookRow[];
  history: DifficultyPoint[];
  live: boolean;
  canFill: boolean;
  canCancel: boolean;
  blocks: boolean;
  height?: number;
  selectedWindow: ForwardWindow;
  referenceDifficulty: bigint | null;
  showBook: boolean;
}>();
const emit = defineEmits<{
  fill: [offer: ForwardOffer];
  cancel: [offer: ForwardOffer];
  "open-create": [];
}>();

const BIN_STEP_PCT = 2;
const BIN_EDGE_PCT = 20;

const BASE_BINS = (() => {
  const list: { from: number; to: number; label: string; range: string }[] = [
    { from: -Infinity, to: -BIN_EDGE_PCT / 100, label: "<-20%", range: "below −20%" }
  ];
  for (let a = -BIN_EDGE_PCT; a < BIN_EDGE_PCT; a += BIN_STEP_PCT) {
    const b = a + BIN_STEP_PCT;
    list.push({
      from: a / 100,
      to: b / 100,
      label: `${a > 0 ? "+" : ""}${a}%`,
      range: `${a > 0 ? "+" : ""}${a}% to ${b > 0 ? "+" : ""}${b}%`
    });
  }
  list.push({ from: BIN_EDGE_PCT / 100, to: Infinity, label: ">+20%", range: "above +20%" });
  return list;
})();

function binOf(move: number): number {
  return BASE_BINS.findIndex((b) => move >= b.from && move < b.to);
}

const side = ref("All");
const exactWindow = ref(false);
const hideMine = ref(false);
const allStates = ref(false);
const minMargin = ref("");
const maxMargin = ref("");
const sort = ref("start");
const page = ref(0);
const filters = ref(false);
const expanded = ref<string | null>(null);
const lastExpanded = ref<string | null>(null);
const selectedBin = ref<number | null>(null);
const pageSize = 5;
watch(expanded, (id) => {
  if (id) lastExpanded.value = id;
});

const filteredBase = computed(() => {
  const min = parseLit(minMargin.value);
  const max = parseLit(maxMargin.value);
  const window = props.selectedWindow;
  return props.rows.flatMap((row) => {
    const { offer, issue, mine, pending } = row;
    const { terms } = offer;
    const size = margin(terms);
    if (
      (!allStates.value &&
        issue &&
        !(pending && issue === "This offer can be filled from the next block.")) ||
      (mine && hideMine.value) ||
      (min !== null && size < min) ||
      (max !== null && size > max) ||
      (exactWindow.value && (terms.start !== window.start || terms.length !== window.length))
    )
      return [];
    const delta = props.referenceDifficulty
      ? difficultyMove(terms.strike, props.referenceDifficulty)
      : null;
    return [
      {
        ...row,
        size,
        delta,
        takerLong: !offer.makerLong,
        deadline: Math.min(offer.expiry, lastFillHeight(terms.start)),
        binIndex: delta === null ? -1 : binOf(delta)
      }
    ];
  });
});
const ladderBins = computed<StrikeLadderBin[]>(() =>
  BASE_BINS.map((b, idx) => {
    let longMargin = 0n;
    let shortMargin = 0n;
    let longCount = 0;
    let shortCount = 0;
    for (const r of filteredBase.value) {
      if (r.binIndex !== idx) continue;
      if (r.takerLong) {
        longMargin += r.size;
        longCount++;
      } else {
        shortMargin += r.size;
        shortCount++;
      }
    }
    return {
      ...b,
      longMargin,
      shortMargin,
      longCount,
      shortCount
    };
  })
);

const filtered = computed(() =>
  filteredBase.value
    .filter(
      (row) =>
        (side.value === "All" || row.takerLong === (side.value === "Long")) &&
        (selectedBin.value === null || row.binIndex === selectedBin.value)
    )
    .sort((a, b) => {
      if (sort.value === "margin") return Number(b.size - a.size);
      if (sort.value === "expiry") return a.deadline - b.deadline;
      if (sort.value === "strike") return Number(a.offer.terms.strike - b.offer.terms.strike);
      return (
        a.offer.terms.start - b.offer.terms.start ||
        a.offer.terms.length - b.offer.terms.length ||
        Number(a.offer.terms.strike - b.offer.terms.strike)
      );
    })
);
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)));
const visible = computed(() =>
  filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize)
);
// Compare the selected offer against an equally long history, even for custom dates.
const comparison = computed(() => {
  const id = expanded.value ?? lastExpanded.value;
  if (!id) return null;
  const row = visible.value.find(({ offer }) => offer.box.boxId === id);
  if (!row) return null;
  const { length, strike } = row.offer.terms;
  const mean = trailingDifficultyAverages(props.history, length).at(-1)?.difficulty;
  return mean ? { id, mean, delta: difficultyMove(mean, strike) } : null;
});
const active = computed(
  () =>
    exactWindow.value ||
    hideMine.value ||
    allStates.value ||
    minMargin.value ||
    maxMargin.value ||
    selectedBin.value !== null ||
    sort.value !== "start"
);
watch(
  [
    side,
    exactWindow,
    hideMine,
    allStates,
    minMargin,
    maxMargin,
    sort,
    selectedBin,
    () => props.selectedWindow
  ],
  () => {
    page.value = 0;
    expanded.value = null;
  }
);
watch(pages, (n) => (page.value = Math.min(n - 1, page.value)));
function reset() {
  side.value = "All";
  exactWindow.value = hideMine.value = allStates.value = false;
  minMargin.value = maxMargin.value = "";
  selectedBin.value = null;
  sort.value = "start";
}
function date(h: number) {
  return props.height ? formatShortDate(estimateHeightDate(h, props.height)) : "—";
}
function endDate(terms: ForwardWindow) {
  if (!props.height) return "—";
  const d = estimateHeightDate(epochEnd(windowEnd(terms)), props.height);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
</script>

<template>
  <header class="book-head" :class="{ 'positions-only': !showBook }">
    <slot />
    <div v-if="showBook" class="book-tools">
      <div class="side-filter" role="group" aria-label="Side to take">
        <button
          v-for="s in ['All', 'Long', 'Short']"
          :key="s"
          :aria-pressed="side === s"
          @click="side = s"
        >
          {{ s }}
        </button>
      </div>
      <button
        class="filter"
        :class="{ active }"
        :aria-expanded="filters"
        aria-label="Filter and sort offers"
        @click="filters = !filters"
      >
        <sliders-icon size="15" /><span>Filters</span>
      </button>
    </div>
  </header>
  <template v-if="showBook">
    <div
      class="collapse"
      :class="{ open: filters }"
      :aria-hidden="!filters"
      :inert="!filters || undefined"
    >
      <div class="collapse-inner">
        <div class="filters">
          <div class="inputs">
            <label
              >Sort by
              <span class="select-wrap">
                <select v-model="sort">
                  <option value="start">Earliest start</option>
                  <option value="strike">Lowest strike</option>
                  <option value="margin">Largest margin</option>
                  <option value="expiry">Soonest expiry</option>
                </select>
                <chevron-down-icon size="14" />
              </span>
            </label>
            <label
              >Min LIT <input v-model="minMargin" inputmode="decimal" placeholder="Any" maxlength="22"
            /></label>
            <label
              >Max LIT <input v-model="maxMargin" inputmode="decimal" placeholder="Any" maxlength="22"
            /></label>
          </div>
          <div class="checks">
            <label><input v-model="exactWindow" type="checkbox" /> Match my dates</label>
            <label><input v-model="hideMine" type="checkbox" /> Hide mine</label>
            <label><input v-model="allStates" type="checkbox" /> Include inactive</label>
            <button @click="reset">Clear filters</button>
          </div>
          <details v-if="referenceDifficulty && filteredBase.length">
            <summary>Margin by strike</summary>
            <forward-strike-ladder
              :bins="ladderBins"
              :show-long="side !== 'Short'"
              :show-short="side !== 'Long'"
              :selected="selectedBin"
              :reference-difficulty="referenceDifficulty"
              @select="selectedBin = $event"
            />
          </details>
        </div>
      </div>
    </div>
    <div v-if="active" class="applied">
      <span>{{ filtered.length }} matching {{ filtered.length === 1 ? "offer" : "offers" }}</span>
      <span v-if="exactWindow"
        >{{ blocks ? "Blocks" : "Epochs" }} {{ formatWindow(selectedWindow, blocks) }}</span
      >
      <span v-if="selectedBin !== null">{{ ladderBins[selectedBin].range }} vs now</span>
      <button @click="reset">Clear filters</button>
    </div>

    <div v-if="visible.length" class="book">
      <div class="book-grid columns">
        <span>Contract · est. end</span><span>Strike</span><span>Margin</span><span>Expires in</span
        ><span>Your side</span>
      </div>
      <div
        v-for="row in visible"
        :key="row.offer.box.boxId"
        class="book-row"
        :class="[
          row.mine ? 'tone-mine' : row.takerLong ? 'tone-long' : 'tone-short',
          { expanded: expanded === row.offer.box.boxId, 'is-pending': row.pending }
        ]"
      >
        <div class="book-grid">
          <button
            class="contract"
            :aria-expanded="expanded === row.offer.box.boxId"
            @click="expanded = expanded === row.offer.box.boxId ? null : row.offer.box.boxId"
          >
            <chevron-down-icon size="14" />
            <span
              >{{ row.offer.terms.length }} ep · {{ endDate(row.offer.terms) }}
              <small>{{ blocks ? "Blk" : "Ep" }} {{ formatWindow(row.offer.terms, blocks) }}</small>
            </span>
          </button>
          <div class="strike">
            <small class="mobile-only">Strike</small>
            {{ formatDifficulty(row.offer.terms.strike, 3) }}
            <small v-if="row.delta !== null" class="desktop-only"
              >{{ formatMove(row.delta, 2) }} vs now</small
            >
          </div>
          <div class="amount">
            <small class="mobile-only">Margin</small>
            {{ formatAmount(row.size) }} <span>LIT</span>
          </div>
          <span class="expires">
            <span
              v-if="row.pending"
              class="pending-badge"
              title="In mempool · waiting for block confirmation"
            >
              <i aria-hidden="true" />Pending
            </span>
            <span v-else-if="row.issue" :title="row.issue">{{
              row.issue === "Offer expired." ? "Expired" : "Unavailable"
            }}</span>
            <span v-else-if="height"
              ><span class="mobile-only">Expires in </span>~{{
                formatSpanBlocks(row.deadline - height)
              }}</span
            >
          </span>
          <button
            v-if="row.mine"
            class="action mine"
            :disabled="!canCancel || row.pending"
            :title="row.pending ? 'Waiting for block confirmation' : undefined"
            @click="emit('cancel', row.offer)"
          >
            Cancel
          </button>
          <button
            v-else
            class="action"
            :class="row.takerLong ? 'long' : 'short'"
            :disabled="!canFill || !!row.issue || row.pending"
            :title="row.pending ? 'Waiting for block confirmation' : row.issue"
            @click="emit('fill', row.offer)"
          >
            <arrow-up-right-icon v-if="row.takerLong" size="16" /><arrow-down-right-icon
              v-else
              size="16"
            />
            {{ row.takerLong ? "Long" : "Short" }}
          </button>
        </div>
        <div
          class="collapse"
          :class="{ open: expanded === row.offer.box.boxId }"
          :aria-hidden="expanded !== row.offer.box.boxId"
          :inert="expanded !== row.offer.box.boxId || undefined"
        >
          <div class="collapse-inner">
            <div class="row-info">
              <p v-if="row.issue || row.pending">
                {{
                  row.pending
                    ? "In mempool — waiting for block confirmation before this offer can be filled or cancelled."
                    : row.issue
                }}
              </p>
              <p>
                Est. dates · {{ date(epochStart(row.offer.terms.start)) }} –
                {{ date(epochEnd(windowEnd(row.offer.terms))) }}
              </p>
              <p>
                {{ row.mine ? "Your offer" : "You take" }} ·
                {{ (row.mine ? row.offer.makerLong : row.takerLong) ? "Long" : "Short" }} at
                {{ formatInteger(row.offer.terms.strike) }} · Fill by block
                {{ formatInteger(row.deadline) }}
              </p>
              <p v-if="comparison?.id === row.offer.box.boxId">
                {{ row.offer.terms.length }}-epoch moving average ·
                {{ formatDifficulty(comparison.mean, 3) }} ({{ formatMove(comparison.delta, 2) }} vs
                strike)
              </p>
              <a
                :href="
                  row.pending && row.offer.box.transactionId
                    ? explorerTxUrl(row.offer.box.transactionId, 'lithos')
                    : boxUrlFor(row.offer.box.boxId, row.offer.box.transactionId, 'lithos')
                "
                target="_blank"
                rel="noopener noreferrer"
                >View on Ergo <external-link-icon size="12"
              /></a>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div v-else class="empty" role="status">
      <strong>{{
        !live
          ? "Syncing order book…"
          : active || side !== "All"
            ? "No matching offers"
            : "No open offers yet"
      }}</strong>
      <template v-if="live">
        <button v-if="active || side !== 'All'" @click="reset">Show all offers</button>
        <button v-else @click="emit('open-create')">
          Create the first offer <arrow-up-right-icon size="14" />
        </button>
      </template>
    </div>
    <footer v-if="pages > 1">
      <span>{{ filtered.length }} offers</span>
      <button :disabled="page === 0" @click="page--">Previous</button>
      {{ page + 1 }} / {{ pages }}
      <button :disabled="page === pages - 1" @click="page++">Next</button>
    </footer>
  </template>
</template>

<style scoped>
.book-head,
.book-tools,
.side-filter,
.filter,
.action,
.checks,
.checks label,
footer,
.applied,
.contract,
.row-info a,
.empty button {
  display: flex;
  align-items: center;
  gap: 8px;
}
.book-head {
  padding: 0 var(--inset);
  justify-content: space-between;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--sf-line);
}
.book-tools {
  gap: 12px;
  min-height: 54px;
}
.side-filter {
  gap: 3px;
}
.side-filter button,
.filter,
footer button {
  font-weight: 550;
  color: var(--sf-muted);
  font-size: 12px;
  min-height: 32px;
  border-radius: 9px;
  padding: 0 10px;
}
.side-filter button:hover,
footer button:hover:not(:disabled),
.filter:hover {
  background: var(--sf-well-soft);
}
.side-filter button[aria-pressed="true"],
.filter.active,
.filter[aria-expanded="true"] {
  color: var(--sf-cobalt);
  background: var(--sf-cobalt-soft);
}
.side-filter button:nth-child(2)[aria-pressed="true"] {
  color: var(--sf-bid);
  background: var(--sf-bid-soft);
}
.side-filter button:nth-child(3)[aria-pressed="true"] {
  color: var(--sf-ask);
  background: var(--sf-ask-soft);
}
.filter {
  border: 1px solid var(--sf-line-strong);
  gap: 6px;
}
.filters,
.applied,
.row-info {
  font-size: 12px;
  color: var(--sf-muted);
  padding: 13px var(--inset);
  background: var(--sf-well-soft);
  border-bottom: 1px solid var(--sf-line);
}
.applied {
  flex-wrap: wrap;
  padding-block: 8px;
}
.applied button,
.checks button {
  margin-left: auto;
  color: var(--sf-cobalt);
}
.inputs {
  display: grid;
  gap: 10px;
  grid-template-columns: 1.4fr 1fr 1fr;
}
.inputs select,
.inputs input {
  background: var(--sf-card);
  border-radius: 8px;
  color: var(--sf-ink);
  max-width: 100%;
  width: 100%;
  height: 36px;
  padding: 0 10px;
  margin-top: 4px;
  border: 1px solid var(--sf-line);
  transition:
    border-color 0.18s,
    box-shadow 0.18s;
}
.select-wrap {
  position: relative;
  display: block;
  margin-top: 4px;
}
.select-wrap select {
  appearance: none;
  margin-top: 0;
  padding-right: 28px;
  cursor: pointer;
}
.select-wrap svg {
  position: absolute;
  right: 9px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  color: var(--sf-muted);
}
.inputs label {
  min-width: 0;
}
.inputs input:hover,
.inputs select:hover {
  border-color: var(--sf-line-strong);
}
.inputs input:focus,
.inputs input:focus-visible,
.inputs select:focus,
.inputs select:focus-visible {
  outline: none;
  border-color: var(--sf-line-cobalt);
  box-shadow: 0 0 0 3px var(--sf-cobalt-soft);
}
.checks {
  flex-wrap: wrap;
  gap: 10px 16px;
  margin-top: 12px;
}
.checks input {
  accent-color: var(--sf-cobalt);
}
.filters summary {
  cursor: pointer;
  font-weight: 600;
  padding: 10px 0 4px;
}
.book-grid {
  display: grid;
  grid-template-columns: 1.5fr 1fr 1fr 0.82fr 94px;
  gap: 12px;
  align-items: center;
  text-align: right;
  padding: 10px var(--inset);
  font-weight: 600;
}
.book-grid > :first-child {
  text-align: left;
}
.columns {
  font-size: 11.5px;
  color: var(--sf-muted);
  font-weight: 500;
  background: color-mix(in srgb, var(--sf-well-soft) 52%, transparent);
}
.columns span:last-child {
  text-align: center;
}
.book-row {
  --row-accent: var(--sf-cobalt);
  --row-wash: var(--sf-cobalt-soft);
  border-top: 1px solid var(--sf-line);
  box-shadow: inset 0 0 0 0 transparent;
  transition:
    background-color 0.2s var(--sf-ease),
    box-shadow 0.22s var(--sf-ease);
}
.book-row.tone-long {
  --row-accent: var(--sf-bid);
  --row-wash: var(--sf-bid-soft);
}
.book-row.tone-short {
  --row-accent: var(--sf-ask);
  --row-wash: var(--sf-ask-soft);
}
.book-row.is-pending {
  background-color: color-mix(in srgb, var(--sf-cobalt-soft) 24%, transparent);
}
.book-row:hover,
.book-row.expanded {
  background-color: color-mix(in srgb, var(--row-wash) 44%, transparent);
  box-shadow: inset 3px 0 0 0 var(--row-accent);
}
.pending-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--sf-cobalt);
  background: var(--sf-cobalt-soft);
  border: 1px solid var(--sf-line-cobalt);
  white-space: nowrap;
}
.pending-badge i {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--sf-cobalt);
  flex-shrink: 0;
  animation: pending-pulse 1.8s ease-in-out infinite;
}
@keyframes pending-pulse {
  50% {
    opacity: 0.3;
  }
}
.contract svg {
  color: var(--sf-muted);
  transition: transform 0.2s;
  flex-shrink: 0;
}
.contract[aria-expanded="true"] svg {
  transform: rotate(180deg);
}
.contract:hover,
.row-info a,
.empty button {
  color: var(--sf-cobalt);
}
.book-grid small,
.amount span,
.expires {
  color: var(--sf-muted);
  font-size: 11.5px;
  font-weight: 450;
}
.book-grid small {
  display: block;
  margin-top: 1px;
}
.amount {
  overflow-wrap: anywhere;
}
.action {
  justify-content: center;
  border-radius: 11px 11px 5px 11px;
  font-weight: 650;
  min-height: 35px;
  gap: 5px;
  font-size: 13px;
  border: 1px solid var(--edge);
  color: var(--tone);
  background: var(--soft);
}
.action.long {
  --tone: var(--sf-bid);
  --soft: var(--sf-bid-soft);
  --edge: var(--sf-line-bid);
}
.action.short {
  --tone: var(--sf-ask);
  --soft: var(--sf-ask-soft);
  --edge: var(--sf-line-ask);
}
.action.mine {
  --tone: var(--sf-muted);
  --soft: transparent;
  --edge: var(--sf-line-strong);
}
.action:hover:not(:disabled) {
  box-shadow: 0 0 0 2px var(--edge);
  transform: translateY(-1px);
}
.action svg,
.row-info a svg,
.empty button svg {
  transition: transform 0.2s var(--sf-ease);
}
.action.long:hover:not(:disabled) svg {
  transform: translate(2px, -2px);
}
.action.short:hover:not(:disabled) svg {
  transform: translate(2px, 2px);
}
.row-info a:hover svg,
.empty button:hover svg {
  transform: translate(1.5px, -1.5px);
}
.collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  transition:
    grid-template-rows 0.26s var(--sf-ease),
    opacity 0.2s ease,
    visibility 0s linear 0.26s;
}
.collapse.open {
  grid-template-rows: 1fr;
  opacity: 1;
  visibility: visible;
  transition:
    grid-template-rows 0.32s var(--sf-ease),
    opacity 0.24s var(--sf-ease) 0.04s,
    visibility 0s;
}
.collapse-inner {
  overflow: hidden;
  min-height: 0;
}
.collapse-inner > :is(.filters, .row-info) {
  transform: translateY(-4px);
  transition: transform 0.3s var(--sf-ease);
}
.collapse.open > .collapse-inner > :is(.filters, .row-info) {
  transform: translateY(0);
}
.row-info {
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.row-info a {
  width: fit-content;
  margin-top: 5px;
}
.empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  padding: 34px 12px;
}
.empty strong {
  font: 600 17px var(--sf-font-display);
}
.empty button {
  min-height: 34px;
}
footer {
  padding: 8px var(--inset);
  font-size: 12px;
  color: var(--sf-muted);
  border-top: 1px solid var(--sf-line);
}
footer span {
  margin-right: auto;
}
.book-grid .mobile-only {
  display: none;
}
@media (max-width: 1100px) {
  .filter span {
    display: none;
  }
  .book-tools {
    gap: 6px;
  }
  .book-grid {
    gap: 8px;
    grid-template-columns: 1.5fr 1fr 1fr 0.85fr 80px;
  }
}
@media (max-width: 980px) {
  .book-head.positions-only {
    display: none;
  }
  .book-tools {
    width: 100%;
    justify-content: space-between;
  }
  .filter span {
    display: inline;
  }
  .side-filter button,
  .filter {
    min-height: 37px;
  }
}
@media (max-width: 650px) {
  .book-grid {
    grid-template-columns: 1.25fr 1fr 1fr;
    gap: 8px 10px;
    padding: 13px;
    text-align: left;
  }
  .book-grid .desktop-only,
  .columns {
    display: none;
  }
  .book-grid .mobile-only {
    display: initial;
  }
  .book-grid small.mobile-only {
    display: block;
  }
  .book-grid small {
    font-size: 11px;
  }
  .contract {
    gap: 2px;
  }
  .contract svg {
    width: 12px;
  }
  .amount {
    text-align: right;
  }
  .expires {
    grid-column: span 2;
  }
  .action {
    min-height: 38px;
  }
  .inputs {
    grid-template-columns: 1fr 1fr;
  }
  .inputs label:first-child {
    grid-column: span 2;
  }
  .inputs input,
  .inputs select {
    font-size: 16px;
  }
}
</style>
