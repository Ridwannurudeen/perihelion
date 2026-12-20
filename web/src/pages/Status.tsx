const transactions = [
  [
    "Pool borrow",
    "An approved holder posted 1,000 TGATE directly to Blend and borrowed 100 USDC.",
    "896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405",
  ],
  [
    "Title delivery",
    "The title desk confirmed delivery. The same run tested failures on each side of the transfer.",
    "9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272",
  ],
  [
    "Issuer control",
    "A stranger authorized a registered escrow on the TCTL test asset using a stand-in cover. The issuer later regained admin control.",
    "47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf",
  ],
  [
    "NOTE deployment",
    "The deployed build predates the latest amount validation checks. It has no upgrade path.",
    "4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b",
  ],
  [
    "Reserve queue",
    "Blend recorded the proposed NOTE reserve at ledger 6,332,884 on 19 December 2026.",
    "e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec",
  ],
];

export default function Status() {
  return (
    <>
      <section id="reserve">
        <h2>Reserve unlock</h2>
        <p>
          Blend’s seven-day wait ends on{" "}
          <strong>
            <time dateTime="2026-12-26T13:47:55Z">
              26 Dec 2026 at 13:47:55 UTC
            </time>
          </strong>
          . The team must then apply the reserve, upload the escrow code and
          deploy the governor and cover. The cover creates an escrow for each
          new loan.
        </p>
        <p>
          The <a href="/app?network=testnet">read-only preview</a> shows the
          pool, reserves and mock oracle prices. The covered loan flow and
          keeper have run on a local network only.
        </p>
      </section>
      <section id="transactions">
        <h2>Recorded transactions</h2>
        <table>
          <thead>
            <tr>
              <th>Stellar Expert</th>
              <th>Testnet result</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map(([name, result, hash]) => (
              <tr key={hash}>
                <th scope="row">
                  <a
                    href={`https://stellar.expert/explorer/testnet/tx/${hash}`}
                  >
                    {name}
                  </a>
                </th>
                <td>{result}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <a href="/docs#addresses">View testnet addresses</a>
        </p>
      </section>
      <section id="schedule">
        <h2>Deployment plan</h2>
        <table>
          <thead>
            <tr>
              <th>December 2026</th>
              <th>Planned action</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">26 Dec</th>
              <td>
                Apply the reserve after unlock, deploy the remaining contracts
                and run the covered loan demo.
              </td>
            </tr>
            <tr>
              <th scope="row">27 Dec</th>
              <td>
                Request redemption. The cover burns the holder’s NOTE and
                records the earliest ledger for payout.
              </td>
            </tr>
            <tr>
              <th scope="row">28 Dec</th>
              <td>
                Complete redemption once 17,280 ledgers have passed. The ledger
                count determines readiness, so the exact time can change.
              </td>
            </tr>
          </tbody>
        </table>
      </section>
      <section id="mocks">
        <h2>What’s mocked</h2>
        <p>
          The pool runs unmodified Blend v2 contracts from the official testnet
          factory. The team controls the test issuers, sets prices manually in a
          mock oracle and funds the accounts that supply liquidity, borrow and
          fill auctions. All tokens are test assets with no real value.
        </p>
        <p>
          The controller test used a stand-in registry for TCTL. Testing issuer
          authorization with GATED and the actual cover on testnet remains open.
        </p>
      </section>
    </>
  );
}
