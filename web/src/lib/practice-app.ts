import { practiceAppHere } from "../app/available";

export { practiceAppHere };

/** This build also has the auction drill's market. */
export const drillHere =
  practiceAppHere &&
  Object.keys(import.meta.glob("../app/market.drill.testnet.json")).length > 0;
