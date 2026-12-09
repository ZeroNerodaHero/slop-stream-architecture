import type { Config } from 'tailwindcss';
import plugin from 'tailwindcss/plugin';

import { EASE_MOVE, EASE_OUT } from './src/infra/motion';

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  future: {
    hoverOnlyWhenSupported: true
  },
  theme: {
    borderRadius: {
      none: '0px',
      panel: 'var(--r-panel)',
      control: 'var(--r-control)',
      bubble: 'var(--r-bubble)',
      'bubble-outer': 'var(--r-bubble-outer)',
      'bubble-join': 'var(--r-bubble-join)',
      avatar: 'var(--r-avatar)',
      card: 'var(--r-card)',
      emote: 'var(--r-emote)',
      cell: 'var(--r-cell)'
    },
    boxShadow: {},
    extend: {
      colors: {
        background: 'rgb(var(--background) / <alpha-value>)',
        backgroundSecondary: 'rgb(var(--background-secondary) / <alpha-value>)',
        backgroundTertiary: 'rgb(var(--background-tertiary) / <alpha-value>)',
        textPrimary: 'rgb(var(--text-primary) / <alpha-value>)',
        textSecondary: 'rgb(var(--text-secondary) / <alpha-value>)',
        textTertiary: 'rgb(var(--text-tertiary) / <alpha-value>)',
        primaryBlue: 'rgb(var(--primary-color) / <alpha-value>)',
        ownBubble: 'rgb(var(--own-bubble) / <alpha-value>)',
        primaryBlueHover: 'rgb(var(--primary-color-hover) / <alpha-value>)',
        primaryStroke: 'rgb(var(--primary-stroke) / <alpha-value>)',
        secondaryStroke: 'rgb(var(--secondary-stroke) / <alpha-value>)',
        increase: 'rgb(var(--increase) / <alpha-value>)',
        increaseHover: 'color-mix(in srgb, rgb(var(--increase)) 85%, black)',
        decrease: 'rgb(var(--decrease) / <alpha-value>)',
        caution: 'rgb(var(--caution) / <alpha-value>)'
      },
      transitionTimingFunction: {
        DEFAULT: EASE_OUT,
        out: EASE_OUT,
        move: EASE_MOVE
      },
      transitionDuration: {
        DEFAULT: '150ms'
      },
      fontFamily: {
        sans: ['"Geist Variable"', 'system-ui', 'sans-serif'],
        code: ['"Geist Mono Variable"', 'ui-monospace', 'monospace']
      },
      keyframes: {
        shake: {
          '0%, 100%': { transform: 'translateX(0)' },
          '20%, 60%': { transform: 'translateX(-4px)' },
          '40%, 80%': { transform: 'translateX(4px)' }
        },
        dot: {
          '0%, 60%, 100%': { opacity: '0.2' },
          '30%': { opacity: '1' }
        },
        'update-in': {
          from: { opacity: '0', transform: 'translateY(8px) scale(0.97)' }
        },
        'update-sweep': {
          from: { transform: 'translateX(-100%)' },
          to: { transform: 'translateX(300%)' }
        },
        'update-breathe': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.45' }
        },
        'update-sheen': {
          from: { transform: 'translateX(-100%)' },
          to: { transform: 'translateX(200%)' }
        },
        'update-status': {
          from: { opacity: '0', transform: 'translateY(6px)' }
        }
      },
      animation: {
        shake: 'shake 0.4s ease-in-out',
        dot: 'dot 1.2s ease-in-out infinite both',
        'update-in': `update-in 240ms ${EASE_OUT}`,
        'update-sweep': `update-sweep 1.4s ${EASE_MOVE} infinite`,
        'update-breathe': 'update-breathe 1.6s ease-in-out infinite',
        'update-sheen': 'update-sheen 1.8s ease-in-out infinite',
        'update-status': `update-status 260ms ${EASE_OUT}`
      }
    }
  },
  plugins: [
    plugin(({ addVariant }) => {
      addVariant('soft', ':root[data-shape="soft"] &');
      addVariant('bubble', ':root[data-shape="bubble"] &');
      addVariant('beside', ['@media (min-width: 1024px) { &:where(:not([data-chat] *, [data-chat])) }', '&:where([data-chat="beside"], [data-chat="beside"] *)']);
    })
  ]
} satisfies Config;
