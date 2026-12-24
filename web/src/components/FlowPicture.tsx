export function FlowPicture() {
  return (
    <figure className="flow-picture">
      <svg
        role="img"
        aria-label="The buyer locks USDC in the loan escrow. The borrower puts the shares in the same escrow. The escrow gives Blend a receipt for the shares and Blend lends USDC to the borrower. The issuer approves, freezes or takes back the shares in the escrow."
        viewBox="0 0 720 380"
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
        <g fill="#f3efe6" stroke="#201e1b" strokeWidth="1.5">
          <rect x="10" y="20" width="150" height="60" rx="12" />
          <rect x="285" y="20" width="150" height="60" rx="12" />
          <rect x="285" y="160" width="150" height="60" rx="12" />
          <rect x="560" y="160" width="150" height="60" rx="12" />
          <rect x="10" y="300" width="150" height="60" rx="12" />
        </g>
        <g fill="#201e1b" textAnchor="middle" fontSize="19" fontWeight="600">
          <text x="85" y="57">Buyer</text>
          <text x="360" y="57">Issuer</text>
          <text x="360" y="197">Escrow</text>
          <text x="635" y="197">Blend pool</text>
          <text x="85" y="337">Borrower</text>
        </g>
        <g
          fill="none"
          stroke="#605b54"
          strokeWidth="1.8"
          markerEnd="url(#flow-arrow)"
        >
          <path d="M85 80V175H283" />
          <path d="M85 300V205H283" />
          <path d="M360 80V158" />
          <path d="M435 190H558" />
          <path d="M635 220V330H162" />
        </g>
        <g fill="#605b54" fontSize="18">
          <text x="97" y="163">cash, locked first</text>
          <text x="97" y="232">shares</text>
          <text x="372" y="125">can freeze or take back</text>
          <text x="497" y="178" textAnchor="middle">receipt</text>
          <text x="398" y="318" textAnchor="middle">USDC loan</text>
        </g>
      </svg>
      <ol className="flow-list">
        <li>The buyer locks cash in the escrow.</li>
        <li>The borrower puts in the shares.</li>
        <li>The escrow gives Blend a receipt.</li>
        <li>Blend lends USDC to the borrower.</li>
        <li>The issuer can freeze or take back the shares.</li>
      </ol>
      <figcaption>
        The buyer&apos;s USDC and the borrower&apos;s shares stay in the escrow.
        Blend holds only a receipt for the shares, and the issuer controls who
        may hold them.
      </figcaption>
    </figure>
  );
}
