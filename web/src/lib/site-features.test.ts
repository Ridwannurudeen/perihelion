import { expect, it } from "vitest";
import { sandboxAvailable } from "./site-features";

it("offers the sandbox publicly only with its testnet market", () => {
  expect(sandboxAvailable(true, "perihelion.gudman.xyz")).toBe(true);
  expect(sandboxAvailable("local", "localhost")).toBe(true);
  expect(sandboxAvailable("local", "perihelion.gudman.xyz")).toBe(false);
  expect(sandboxAvailable(false, "localhost")).toBe(false);
});
