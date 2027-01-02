<script setup lang="ts">
import type { Festival } from './calendar';

defineProps<{ skin: Festival; thumbnail?: boolean }>();
</script>

<template>
  <!-- Center miniature crops on the main motif. Keep the right edge anchored on the full ribbon. -->
  <svg class="gxsc-scene" :viewBox="thumbnail ? '176 0 244 92' : '0 0 420 92'"
    :preserveAspectRatio="thumbnail ? 'xMidYMax slice' : 'xMaxYMax slice'"
    aria-hidden="true" focusable="false" fill="var(--gx-gold)" stroke-linejoin="round" stroke-linecap="round">
    <path opacity=".1" d="M0 92Q78 59 118 64T205 49Q241 34 271 56T383 47L420 38V92Z"/>
    <path opacity=".16" d="M61 92Q94 66 160 75T257 65Q301 43 350 63Q396 35 420 51V92Z"/>

    <g v-if="skin === 'newyear'">
      <g v-for="(at, i) in ['translate(296 37)', 'translate(375 26) scale(.7)', 'translate(194 46) scale(.52)']"
        :key="at" :transform="at" :fill="i === 1 ? 'var(--gx-light)' : 'var(--gx-gold)'">
        <g v-for="n in 12" :key="n" :transform="'rotate(' + n * 30 + ')'">
          <path d="M0 -5Q-2 -15 0 -28Q2 -15 0 -5M1 -3Q4 -13 6 -16Q6 -12 1 -3"/>
          <circle :cy="n % 2 ? -33 : -36" r="1.1"/>
          <circle cx="6.5" cy="-20" r=".9"/>
        </g>
        <circle r="2"/>
      </g>
      <path fill="none" stroke="var(--gx-gold)" opacity=".6" d="M290 84q12 -18 6 -39m-5 34 3 -7m64 -9q19 -12 17 -31m-150 45q-22-2-30-25"/>
      <path d="M242 21l1.3 4 4 1.3-4 1.2-1.3 4-1.3-4-4-1.2 4-1.3ZM335 12l1 3 3 1-3 1-1 3-1-3-3-1 3-1Z"/>
      <path fill="var(--gx-shadow)" d="M72 92l73-5 34-4h26V72h9v5h13V62h5V55h2v7h6v12h7V69h13v11h9V64h12v12h14v-4h13v7h7v-9h7V56h8v-6h3v6h4v14h12v9h9v-7h9V59h8v-5h5v5h3v18h11V65h12V46h3v19h12v27Z"/>
      <path stroke="var(--gx-gold)" stroke-dasharray="2 3" stroke-width="2" d="M230 66h7m-7 5h7m15 4h5m14-7h7m-7 5h7m22 4h4m21-16h9m-9 4h7m-10 10h23m17-12h10m-5 5h4m18 2h4m8 1h16"/>
    </g>

    <g v-else-if="skin === 'spring'">
      <path fill="var(--gx-shadow)" d="M420 4l-26 8-9 12-27 13 22-14 5-8-30 1-22 9 19-12 25-2-13-11 20 9L411 0h9Z"/>
      <g v-for="at in ['356 14','380 22','395 9','368 32','371 6','341 21','403 19']" :key="at" :transform="'translate(' + at + ')'">
        <circle v-for="n in 5" :key="n" :transform="'rotate(' + n * 72 + ')'" cy="-3" r="2.35" fill="#ffb59d"/>
        <circle r="1.3"/>
      </g>
      <path d="M154 45q9-6 8-10-8 1-8 10m121-12q-8-4-6-10 7 2 6 10m86 13q6-6 10-4-3 6-10 4"/>
      <g v-for="at in ['translate(305 39) scale(1.16)', 'translate(235 26) scale(.83)']" :key="at" :transform="at" stroke="var(--gx-gold)">
        <path d="M0 -45V-16M0 17v9M-2 24l-1 9m4-9v10m2-10 1 9"/>
        <ellipse rx="20" ry="15" fill="#f26136"/>
        <ellipse rx="12" ry="15" fill="none"/>
        <ellipse rx="4" ry="15" fill="none"/>
        <path d="M-8-17H8v3H-8ZM-8 14H8v3H-8Z"/>
      </g>
      <path fill="var(--gx-shadow)" d="M53 92q52-5 91-1 37-2 63-14l9-6q14 12 53 8l-14 7q56 0 101-16l20-12q14 12 44 13v21Z"/>
      <path fill="none" stroke="var(--gx-gold)" d="M178 85q31-7 38-16 14 12 53 8M277 85q70-8 99-29 13 12 44 13m-71 8 27-16 27 10"/>
    </g>

    <g v-else-if="skin === 'dragon'">
      <path d="M420 2Q378 7 341 40M397 9q-15 10-24 40M243 0q-14 22-51 29" fill="none" stroke="var(--gx-gold)" stroke-width="1.4"/>
      <path d="M392 10q-34 1-51-6 21-1 51 6m-19 9q-11 8-17 33 12-9 17-33m10 6q-4 13 11 32 0-17-11-32m4-8q7 19 32 22-13-16-32-22m-14 2q-13 0-41 11 12-12 41-11M231 13q-16 3-39-12 20 0 39 12m-8 3q-4 10-30 25 8-16 30-25m-16 8q-14 7-42 7 12-10 42-7m30-16q-3 10 3 23 5-12-3-23"/>
      <path fill="var(--gx-shadow)" d="M131 47q12-1 16 4 6-9 19-10l-13 11 5 4-8-2-7 6 2-6Zm108-13q9-1 13 4 6-8 17-8l-12 9 4 3-7-1-6 5 2-5Z"/>
      <g transform="translate(-16 -24) scale(1.4)">
        <path d="M184 59l9-1-3-6 10 5-3-9 11 7-6 3 8 8h48l12-8-8 13-10 3h-43l-11-5-2-6-10 1Z"/>
        <path d="M193 60h1m12 8 5 3m4-3 5 3m4-3 5 3m4-3 5 3m4-3 5 3" stroke="var(--gx-ink)" stroke-width="2"/>
        <g v-for="n in 4" :key="n" :transform="'translate(' + (206 + n * 11) + ' 58)'">
          <circle r="2.6"/><path d="M-4 9l1-5 4-1 5 6Z"/><path d="M3 4l-10 15" stroke="var(--gx-gold)" stroke-width="1.5"/>
        </g>
      </g>
      <path fill="none" stroke="var(--gx-gold)" d="M128 68h30m12 4h47m-14 9h71m9 2h50m-203-1h27m10 5h38M345 76h58m-37-5h17M260 88h45m4 0h11"/>
      <path fill="var(--gx-shadow)" d="M357 92q16-6 29-6-8-6-21-5 17-4 26 3-6-10 2-24-4 16 4 22 8-17 23-21v31Z"/>
    </g>

    <g v-else-if="skin === 'moon'">
      <g transform="translate(57 -2)">
        <circle cx="238" cy="42" r="39" opacity=".1"/>
        <circle cx="238" cy="42" r="32" opacity=".16"/>
        <circle cx="238" cy="42" r="27"/>
        <path fill="var(--gx-ink)" opacity=".16" d="M244 17q21 5 20 30l-10-5-2-9-8-4 3-6ZM212 39q-1 21 20 29l-6-9 3-5-10-4 1-6Z"/>
        <path d="M181 51h55q7 0 7-4t-7-4h-21q-11 0-11-6t11-6h11" fill="none" stroke="var(--gx-ink)" stroke-width="3"/>
      </g>
      <path d="M170 49h83q6 0 6-4t-6-4h-28q-7 0-7-5t7-5h22m-52 24h75M347 31h42q8 0 8-5t-8-5h-18q-6 0-6-4t6-4h12m-24 24h69" fill="none" stroke="var(--gx-gold)" stroke-width="1.5"/>
      <path d="M217 13l1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM337 10l1 3 3 1-3 1-1 3-1-3-3-1 3-1Z"/>
      <path fill="var(--gx-shadow)" d="M69 92q148-20 208-15c10-2 20-5 28-5 0-5 5-12-1-17-9-2-8-10-3-13-6-5-12-15-8-16 4-1 10 10 11 15-1-13 2-20 5-19s2 13-1 20c7 1 7 9 4 11q15 5 15 16c5-6 12 1 7 5q55-4 86-22v40Z"/>
      <circle cx="302" cy="47" r="1"/>
      <path fill="none" stroke="var(--gx-gold)" opacity=".7" d="M216 86h27m8-4h49m-15 5h18m22-4h9m8 0h16"/>
    </g>

    <g v-else-if="skin === 'national'">
      <circle cx="281" cy="33" r="23"/>
      <path opacity=".45" d="M53 79l42-15 54-26 15 3 31-18 55 32 30-9 32 26 42-46 23 7 43-17v66Z"/>
      <path fill="var(--gx-ink)" d="M81 87l55-20 25-17 15 6 34-25 6 2 25 14 33-7 45 36 38-12 35-21 9 3 19-14v60H81Z"/>
      <path fill="var(--gx-shadow)" d="M64 92q82-3 148-33l40 2 29-4 31-24 12 8 45 12 13 12 38-19v46Z"/>
      <path d="M150 84q55-23 75-22t44-8q11-5 28-8l18-11 8 3-24 11q-53 12-24 15 43 5 62 22l-36 6q-2-11-34-20t3-20q-22 14-42 13t-78 19Z"/>
      <g v-for="at in ['translate(212 59) scale(.62)', 'translate(263 61) scale(.8)', 'translate(316 34) scale(.72)', 'translate(312 77) rotate(-7)']"
        :key="at" :transform="at">
        <path d="M-12 7l2-15h-3L0-15l13 7h-3l2 15Z"/>
        <path d="M-6-4v4m6-4v4m6-4v4" stroke="var(--gx-shadow)" stroke-width="2.5"/>
      </g>
      <path d="M146 21q11-2 15 3 3-7 13-7-9 3-12 11-6-6-16-7m206-7q9-3 13 2 3-6 10-6-7 3-10 9-4-5-13-5"/>
    </g>

    <g v-else>
      <circle v-for="n in 40" :key="n" :cx="96 + (n * 83) % 324" :cy="(n * 37) % 71" :r="n % 3 === 0 ? 1.6 : .8"/>
      <path v-for="x in [182, 225, 380]" :key="x" :transform="'translate(' + x + ' ' + (x % 37 + 8) + ')'"
        stroke="var(--gx-gold)" d="M0-8V8M-7-4 7 4M-7 4 7-4M-2-6 0-4 2-6M-2 6 0 4 2 6M-6 0l2-2-1-3m11 5L4-2l1-3m-11 5 2 2-1 3m11-5L4 2l1 3"/>
      <g v-for="at in ['196 83','232 88','259 72','348 76','379 90','408 69']" :key="at" :transform="'translate(' + at + ')'">
        <path fill="var(--gx-shadow)" d="M0-49l-11 19 5-1-10 16 6-2L-21 0h42L10-17l6 2L6-31l5 1Z"/>
        <path d="M0-49l-11 19 8-6 4 3 2-5 8 8Zm-6 18-10 16 11-8 4 2 4-6 13 12L6-31l-6 4Z"/>
      </g>
      <path fill="var(--gx-shadow)" d="M275 78V50l25-21 14 10V27h8v19l5 5v28Z"/>
      <path d="M266 54l34-30 35 30h-10l-25-22-25 22Z"/>
      <path fill="#ffcf79" d="M282 56h9v10h-9Zm27 0h9v10h-9Zm-14 18V56h10v18Zm2-32h7v6h-7Z"/>
      <path d="M316 21c-10-8 18-6 6-17m-2 19c-2-6 15-8 7-15" stroke="var(--gx-gold)" opacity=".7" fill="none" stroke-width="2"/>
      <path d="M77 92q94-22 133-14t74-4q37-9 68 0t68-13v31Z"/>
    </g>
    <path fill="none" stroke="var(--gx-gold)" stroke-width="1.2" opacity=".8"
      d="M190 17h.5M149 30h.5M96 63h.5M272 19h.5M344 44h.5M408 27h.5"/>
  </svg>
</template>
