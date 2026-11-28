// Small line icons in the spirit of SF Symbols (16pt grid, round caps, 1.5 stroke, currentColor),
// so they follow text colour, hover and dark mode. Decorative by default (aria-hidden); the
// button around them carries the accessible label.
import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  grid: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.2" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.2" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1.2" />
    </>
  ),
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  stack: (
    <>
      <path d="M8 2.5 13.5 5.2 8 7.9 2.5 5.2Z" />
      <path d="M2.5 8.1 8 10.8l5.5-2.7" />
      <path d="M2.5 10.9 8 13.6l5.5-2.7" />
    </>
  ),
  gear: (
    <>
      <path d="M12.75,6.44L12.93,7.19L14.36,7.31L14.36,8.69L12.93,8.81L12.46,10.26L12.06,10.92L12.99,12.01L12.01,12.99L10.92,12.06L9.56,12.75L8.81,12.93L8.69,14.36L7.31,14.36L7.19,12.93L5.74,12.46L5.08,12.06L3.99,12.99L3.01,12.01L3.94,10.92L3.25,9.56L3.07,8.81L1.64,8.69L1.64,7.31L3.07,7.19L3.54,5.74L3.94,5.08L3.01,3.99L3.99,3.01L5.08,3.94L6.44,3.25L7.19,3.07L7.31,1.64L8.69,1.64L8.81,3.07L10.26,3.54L10.92,3.94L12.01,3.01L12.99,3.99L12.06,5.08Z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  folder: <path d="M2 4.6c0-.7.5-1.2 1.2-1.2h2.9l1.4 1.5h5.3c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.2Z" />,
  terminal: (
    <>
      <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" />
      <path d="m4.6 6.2 2 1.8-2 1.8M8.4 10.2h3" />
    </>
  ),
  code: <path d="M5.6 4.5 2.2 8l3.4 3.5M10.4 4.5 13.8 8l-3.4 3.5M9.2 3.2 6.8 12.8" />,
  open: (
    <>
      <path d="M6.5 3.2H4.2c-.8 0-1.4.6-1.4 1.4v7.2c0 .8.6 1.4 1.4 1.4h7.2c.8 0 1.4-.6 1.4-1.4V9.5" />
      <path d="M9.2 2.8h4v4M13 3 7.6 8.4" />
    </>
  ),
  restart: (
    <>
      <path d="M13 8a5 5 0 1 1-1.5-3.6" />
      <path d="M11.9 1.9v2.8H9.1" />
    </>
  ),
  logs: <path d="M3 4h10M3 7h10M3 10h6.5M3 13h4" />,
  pencil: <path d="M10.6 2.9a1.5 1.5 0 0 1 2.1 2.1L5.4 12.3l-2.9.8.8-2.9Z" />,
  play: <path d="M5 3.3v9.4c0 .5.5.8.9.5l7.1-4.7c.4-.3.4-.8 0-1.1L5.9 2.8c-.4-.3-.9 0-.9.5Z" fill="currentColor" />,
  stop: <rect x="3.6" y="3.6" width="8.8" height="8.8" rx="1.6" fill="currentColor" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.3" />
      <path d="m10.2 10.2 3.3 3.3" />
    </>
  ),
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  bolt: <path d="M9 1.8 3.6 9h4l-.8 5.2L12.4 7h-4Z" />,
  wand: <path d="m2.5 13.5 7-7M9.5 3V1.8M12.6 4.4l.9-.9M13 6.5h1.2M6.5 3V1.8" />,
};

export type IconName = keyof typeof P;

export function Icon({ name, size = 14, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={`icon ${className ?? ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {P[name]}
    </svg>
  );
}
