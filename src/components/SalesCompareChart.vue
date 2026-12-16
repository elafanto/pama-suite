<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ComparePoint } from '@/services/salesCompare'

const props = defineProps<{
  points: ComparePoint[]
  grouped: boolean
  currentName: string
  previousName: string
}>()

const selected = ref(0)

watch(
  () => props.points,
  (points) => {
    let index = 0
    points.forEach((point, i) => {
      if (!point.future) index = i
    })
    selected.value = index
  },
  { immediate: true },
)

const active = computed(() => props.points[selected.value] || props.points[0] || null)

function compact(n: number) {
  const sign = n < 0 ? '-' : ''
  const v = Math.abs(n)
  if (v >= 1_00_00_000) return `${sign}${(v / 1_00_00_000).toFixed(1)}Cr`
  if (v >= 1_00_000) return `${sign}${(v / 1_00_000).toFixed(1)}L`
  if (v >= 10_000) return `${sign}${(v / 1000).toFixed(0)}k`
  return `${sign}${Math.round(v)}`
}

const layout = computed(() => {
  const width = 640
  const height = 220
  const left = 44
  const right = 8
  const top = 12
  const bottom = 32
  const plotW = width - left - right
  const plotH = height - top - bottom
  const maxValue = Math.max(1, ...props.points.flatMap((p) => [p.current, props.grouped ? p.previous : 0]))
  const slot = props.points.length ? plotW / props.points.length : plotW
  const bars = props.points.map((point, index) => {
    const h = (value: number) => (value <= 0 ? 0 : Math.max(2, (value / maxValue) * plotH))
    const currentH = h(point.current)
    const previousH = h(point.previous)
    const cx = left + slot * index
    return {
      point,
      index,
      current: {
        x: props.grouped ? cx + slot * 0.18 : cx + slot * 0.22,
        y: top + plotH - currentH,
        w: props.grouped ? slot * 0.28 : slot * 0.56,
        h: currentH,
      },
      previous: {
        x: cx + slot * 0.52,
        y: top + plotH - previousH,
        w: slot * 0.28,
        h: previousH,
      },
    }
  })
  const ticks = [0, 0.5, 1].map((t) => ({
    y: top + plotH - t * plotH,
    label: compact(maxValue * t),
  }))
  return { width, height, left, top, plotH, bars, ticks, base: top + plotH }
})

function pick(index: number) {
  selected.value = index
}
</script>

<template>
  <div>
    <svg :viewBox="`0 0 ${layout.width} ${layout.height}`" class="w-full h-auto touch-manipulation" role="img">
      <line
        v-for="tick in layout.ticks"
        :key="tick.y"
        :x1="layout.left"
        :x2="layout.width - 8"
        :y1="tick.y"
        :y2="tick.y"
        stroke="#e2e8f0"
      />
      <text
        v-for="tick in layout.ticks"
        :key="`t${tick.y}`"
        :x="layout.left - 6"
        :y="tick.y + 3"
        text-anchor="end"
        fill="#94a3b8"
        font-size="10"
      >{{ tick.label }}</text>
      <g v-for="bar in layout.bars" :key="bar.point.label + bar.index" class="cursor-pointer" @click="pick(bar.index)" @mouseenter="pick(bar.index)">
        <rect
          v-if="grouped"
          :x="bar.previous.x"
          :y="bar.previous.y"
          :width="bar.previous.w"
          :height="bar.previous.h"
          rx="2"
          fill="#cbd5e1"
        />
        <rect
          :x="bar.current.x"
          :y="bar.current.y"
          :width="bar.current.w"
          :height="bar.current.h"
          rx="2"
          :fill="bar.point.future ? '#a7f3d0' : '#059669'"
          :opacity="selected === bar.index ? 1 : 0.9"
        />
        <text
          :x="layout.left + (layout.bars.length ? ((layout.width - layout.left - 8) / layout.bars.length) * (bar.index + 0.5) : 0)"
          :y="layout.base + 16"
          text-anchor="middle"
          fill="#64748b"
          font-size="10"
        >{{ bar.point.label }}</text>
      </g>
    </svg>
    <div class="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
      <span class="inline-flex items-center gap-1"><i class="inline-block h-2 w-2 rounded-sm bg-emerald-600"></i>{{ currentName }}</span>
      <span v-if="grouped" class="inline-flex items-center gap-1"><i class="inline-block h-2 w-2 rounded-sm bg-slate-300"></i>{{ previousName }}</span>
    </div>
    <p v-if="active" class="mt-1 text-xs text-slate-700">
      <strong>{{ active.label }}</strong>
      · {{ currentName }} ₹{{ active.current.toFixed(0) }}
      <template v-if="grouped"> · {{ previousName }} ₹{{ active.previous.toFixed(0) }}</template>
    </p>
  </div>
</template>
