const addresses = [
  ["NOTE", "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD"],
  ["Blend pool", "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2"],
  ["Mock oracle", "CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B"],
  ["GATED (testnet asset code TGATE)", "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB"],
  ["USDC", "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU"],
  [
    "Pool factory v2",
    "CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6",
  ],
  ["Backstop v2", "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA"],
  ["Comet LP", "CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM"],
  ["BLND", "CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF"],
  ["TGATE issuer", "GDQQYR2ESI3I3Q2RNEGXLWVTBZDKTM3T675ENNYFYSEDAOSIFJEJWER6"],
  [
    "Pool and oracle admin",
    "GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA",
  ],
  ["USDC lender", "GAKV4AOPD3YKIHGYW2BCMBNCRWH4HEOM3JNTCDDO2WXRY5B2KIG2H7EH"],
  [
    "TGATE borrower",
    "GCJNU3U2OEHBHFE3NOEYWNOLQGVFD3A32KJ3XVMZSDISULND6WYR5M4F",
  ],
  ["Title desk", "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ"],
  ["Desk admin", "GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6"],
  [
    "Title escrow (case 5)",
    "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
  ],
  ["TPROBE issuer", "GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6"],
  ["TPROBE", "CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR"],
  ["TCASH", "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU"],
  ["TCTL", "CAAJNNZCO5UG24HTILVSZKGQD7MIC5FANZ7NDMMVNIUDAXDI6FUGNPFW"],
  [
    "TCTL controller",
    "CAGVAEIUQMZVMNB4RHIZWHX4JGAUOHIUPRRRSOGK5545CY4NLDJBJMXD",
  ],
  [
    "Stand-in cover",
    "CCBMTB7YRQAM44XHI2NCHGDMGS3NADZJT6XUON3CAOWRYQVSUTHUURGC",
  ],
];

export default function Docs() {
  return (
    <>
      <section id="architecture">
        <h2>Contract architecture</h2>
        <p>
          Each loan has its own Soroban escrow. The escrow holds GATED and posts
          a restricted receipt, NOTE, to an unmodified Blend v2 pool. One cover
          manages issuance and redemption across the market.
        </p>
        <table>
          <thead>
            <tr>
              <th>Contract</th>
              <th>Role</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Cover</th>
              <td>
                Creates and registers escrows, mints and burns NOTE, and holds
                the shared redemption pool.
              </td>
            </tr>
            <tr>
              <th scope="row">Covered escrow</th>
              <td>
                Holds the buyer’s USDC reserve and the borrower’s GATED. Owns
                the Blend position and handles repayment, settlement and claims.
              </td>
            </tr>
            <tr>
              <th scope="row">NOTE</th>
              <td>
                Implements SEP-41. Transfers can only move between the pool and
                a registered holder.
              </td>
            </tr>
            <tr>
              <th scope="row">Pool governor</th>
              <td>
                Administers Blend within fixed bounds. Keeps NOTE’s liability
                factor at zero and cannot transfer the admin role.
              </td>
            </tr>
            <tr>
              <th scope="row">Issuer controller</th>
              <td>
                Optionally takes over asset administration so anyone can
                authorize an escrow registered by an approved cover.
              </td>
            </tr>
            <tr>
              <th scope="row">Title desk</th>
              <td>
                Creates title escrows and classifies failed share deliveries by
                probing the cause in the same call.
              </td>
            </tr>
            <tr>
              <th scope="row">Title escrow</th>
              <td>
                Uses the underwriter’s allowance to send shares directly to a
                fixed recipient.
              </td>
            </tr>
          </tbody>
        </table>
        <p>
          Two separate contracts support tests. <code>loan-escrow</code> puts
          GATED directly in the pool for comparison. <code>cover-standin</code>{" "}
          supplies a test registry for the issuer controller.
        </p>
      </section>
      <section id="addresses">
        <h2>Testnet addresses</h2>
        <p>
          Recorded through 20 December 2026. The{" "}
          <a href="/deployments/testnet.json">deployment file</a> also lists
          precomputed cover and governor addresses. Both deployments are{" "}
          <a href="/status">still pending</a>.
        </p>
        <table>
          <thead>
            <tr>
              <th>Contract or account</th>
              <th>Address on Stellar Expert</th>
            </tr>
          </thead>
          <tbody>
            {addresses.map(([name, id]) => (
              <tr key={id}>
                <th scope="row">{name}</th>
                <td>
                  <a
                    href={`https://stellar.expert/explorer/testnet/${id.startsWith("C") ? "contract" : "account"}/${id}`}
                  >
                    <code>{id}</code>
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section id="toolchain">
        <h2>Toolchain</h2>
        <p>
          Use Linux or Ubuntu under WSL. The workspace pins Soroban SDK 30.0.0.
          Match CI with Rust 1.99.1 and Stellar CLI 30.0.1. Use Node.js 24 and
          npm 11 for the app and keeper.
        </p>
        <p>
          Install GNU Make, Git, Python 3, Bash, curl and GNU utilities
          including <code>sha256sum</code> and <code>cmp</code>. Start Docker
          for the local network. Run these commands from the repository root.
        </p>
        <pre>
          <code>{`rustup toolchain install 1.99.1 --target wasm32v1-none --component rustfmt
rustup override set 1.99.1
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make fmt
make verify
make build
make test`}</code>
        </pre>
        <p>
          These targets check formatting, verify the pinned Blend hashes and
          rebuilt fixtures, build the contracts and run the gate and unit tests.
          Run one Cargo test command at a time per target directory. Use{" "}
          <code>make clean-clone</code> to check the committed branch in a
          temporary clone.
        </p>
      </section>
      <section id="local">
        <h2>Local deployment</h2>
        <p>
          Start a protocol 30 network on port 8000, deploy the market and fund
          the test accounts. The script writes{" "}
          <code>deployments/local.json</code> for both the app and keeper.
        </p>
        <pre>
          <code>bash scripts/local/deploy.sh</code>
        </pre>
        <p>
          When finished, run <code>bash scripts/local/stop.sh</code> from the
          root. For a separate, scripted rehearsal on port 8020, use{" "}
          <code>make demo NETWORK=local</code>. Omitting the network option
          targets testnet.
        </p>
      </section>
      <section id="web">
        <h2>Web app</h2>
        <pre>
          <code>{`cd web
npm ci
npm test
npm run typecheck
npm run build
npm run dev`}</code>
        </pre>
        <p>
          Open <code>http://localhost:5173/app?network=local</code> and switch
          between borrower, buyer, issuer, liquidator and stranger. Append{" "}
          <code>#title</code> for delivery verdicts. The{" "}
          <a href="/app?network=testnet">testnet preview</a> reads pool
          reserves, NOTE metadata and oracle prices without signing.
        </p>
        <p>
          To exercise the browser flows, start from a fresh local deployment. In{" "}
          <code>web/</code>, run <code>npx playwright install chromium</code>{" "}
          once and then <code>npm run e2e</code>.
        </p>
      </section>
      <section id="keeper">
        <h2>Keeper</h2>
        <p>
          From the repository root, run one pass against the same local
          deployment with the funded stranger identity. Replace{" "}
          <code>once</code> with <code>watch</code> for continuous operation.
        </p>
        <pre>
          <code>{`cd keeper
npm ci
npm test
KEEPER_NETWORK=local KEEPER_IDENTITY=perihelion-local-stranger npm run once`}</code>
        </pre>
        <p>
          The keeper syncs orphaned NOTE, settles eligible loans, removes stale
          auctions and completes ready redemptions. It simulates every action
          before signing. It skips rejected calls, retries blocked syncs on
          later passes and defaults to zero USDC top-up.
        </p>
      </section>
    </>
  );
}
