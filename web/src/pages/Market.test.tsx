import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Market from "./Market";

it("does not deny the sandbox's public loans once the sandbox is deployed", () => {
  const without = renderToStaticMarkup(<Market sandbox={false} />);
  expect(without).toContain(
    "Our own covered loans have run locally, not yet on a public network.",
  );
  const deployed = renderToStaticMarkup(<Market sandbox />);
  expect(deployed).not.toContain("not yet on a public network");
  expect(deployed).toContain(
    "Our own covered loans have run locally and in our test sandbox, not yet on our main testnet market.",
  );
});
