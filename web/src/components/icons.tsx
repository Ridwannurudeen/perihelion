interface IconProps {
  size?: number;
}

export function LogoMark({ size = 36 }: IconProps) {
  return (
    <img className="logo-mark" width={size} height={size} src="/favicon.svg" alt="" />
  );
}

export function CopyIcon({ size = 14 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.2" />
      <path d="M10.5 5.5V3.7a1.2 1.2 0 0 0-1.2-1.2H3.7a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8" />
    </svg>
  );
}

export function CheckIcon({ size = 14 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path pathLength="1" d="M3 8.5 6.5 12 13 4.5" />
    </svg>
  );
}

export function ExternalIcon({ size = 13 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5h6v6" />
      <path d="M12.5 3.5 5 11" />
      <path d="M3.5 6.5v5a1 1 0 0 0 1 1h5" />
    </svg>
  );
}

export function RefreshIcon({ size = 15, spinning = false }: IconProps & { spinning?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? "spin" : undefined}
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.7-4" />
      <path d="M13.5 2.5V5H11" />
    </svg>
  );
}

export function WaveIcon({ size = 16 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2 8c2.7-3 5.3-3 8 0s5.3 3 8 0" />
      <path d="M2 13c2.7-3 5.3-3 8 0s5.3 3 8 0" />
    </svg>
  );
}

export function WalletIcon({ size = 15 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.5a1.5 1.5 0 0 1 1.5-1.5h7.5A1.5 1.5 0 0 1 13 4.5V5" />
      <path d="M2.5 4.5v7A1.5 1.5 0 0 0 4 13h8.5a1 1 0 0 0 1-1V6.5a1 1 0 0 0-1-1h-2.25a1.25 1.25 0 0 0 0 2.5H13.5" />
    </svg>
  );
}
