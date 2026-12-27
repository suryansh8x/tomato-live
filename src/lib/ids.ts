import { randomHex } from "./bytes";

const PREFIXES = {
  rider: "rdr",
  restaurant: "rest",
  customer: "cust",
  order: "ord",
  offer: "off",
  batch: "bat",
  event: "evt",
} as const;

export function newId(kind: keyof typeof PREFIXES): string {
  return `${PREFIXES[kind]}_${randomHex(10)}`;
}
