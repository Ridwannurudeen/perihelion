export function FlowPicture() {
  return (
    <figure className="flow-picture">
      <svg
        role="img"
        aria-label="The buyer locks USDC in the loan escrow. The borrower puts the shares in the same escrow. The escrow gives Blend a receipt for the shares and Blend lends USDC to the borrower. The issuer approves, freezes or takes back the shares in the escrow."
        viewBox="0 0 720 300"
        width="100%"
      >
        <defs>
          <marker
            id="flow-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0L10 5L0 10z" fill="#605b54" />
          </marker>
        </defs>
        <g
          fill="#f3efe6"
          stroke="#201e1b"
          strokeWidth="1.5"
          textAnchor="middle"
          fontSize="15"
        >
          <rect x="20" y="30" width="150" height="60" rx="12" />
          <rect x="20" y="210" width="150" height="60" rx="12" />
          <rect x="285" y="120" width="150" height="60" rx="12" />
          <rect x="550" y="120" width="150" height="60" rx="12" />
          <rect x="550" y="30" width="150" height="60" rx="12" />
        </g>
        <g fill="#201e1b" textAnchor="middle" fontSize="16" fontWeight="600">
          <text x="95" y="66">Buyer</text>
          <text x="95" y="246">Borrower</text>
          <text x="360" y="156">Escrow</text>
          <text x="625" y="156">Blend pool</text>
          <text x="625" y="66">Issuer</text>
        </g>
        <g
          fill="none"
          stroke="#605b54"
          strokeWidth="1.6"
          markerEnd="url(#flow-arrow)"
        >
          <path d="M170 60C220 60 235 120 285 140" />
          <path d="M170 240C220 240 235 180 285 162" />
          <path d="M435 150H548" />
          <path d="M548 170C500 205 230 205 172 246" />
          <path d="M625 90C625 105 500 105 435 135" />
        </g>
        <g fill="#605b54" fontSize="12.5" textAnchor="middle">
          <text x="205" y="88">USDC reserve</text>
          <text x="205" y="238">shares</text>
          <text x="492" y="140">receipt (NOTE)</text>
          <text x="360" y="206">USDC loan</text>
          <text x="535" y="103">approve, freeze, take back</text>
        </g>
      </svg>
      <figcaption>
        The buyer&apos;s USDC and the borrower&apos;s shares stay in the escrow.
        Blend holds only a receipt for the shares, and the issuer controls who
        may hold them.
      </figcaption>
    </figure>
  );
}
