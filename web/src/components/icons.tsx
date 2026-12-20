interface IconProps {
  size?: number;
}

export function LogoMark({ size = 36 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label="Perihelion mark"
      className="logo-mark"
    >
      <rect width="48" height="48" rx="9" fill="#0f6b62" />
      <path
        d="M9 30c4.5-5 9-5 13.5 0s9 5 13.5 0 9-5 13.5 0"
        transform="translate(-4.5 0)"
        fill="none"
        stroke="#f4efe3"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <path
        d="M14 16h20"
        stroke="#f4efe3"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <circle cx="24" cy="24.5" r="4.2" fill="#c89b3c" />
      <path
        d="M24 26.5v6"
        stroke="#c89b3c"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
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
      <path d="M3 8.5 6.5 12 13 4.5" />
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
