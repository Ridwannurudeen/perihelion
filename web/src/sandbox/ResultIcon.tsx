/** The round tick or cross beside a loan's result. */
export function ResultIcon(props: { kind: "check" | "cross" }) {
  return (
    <svg
      className="loan-result-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="12" fill="currentColor" />
      {props.kind === "cross" ? (
        <path
          d="M8 8l8 8M16 8l-8 8"
          fill="none"
          stroke="#fff"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      ) : (
        <path
          d="M6.8 12.4l3.4 3.4 7-7.2"
          fill="none"
          stroke="#fff"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
