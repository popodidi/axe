import { pairingFields, PAIRING_SCHEMES } from "@axe-os/client-core";
import { parseAddress, type Address } from "./address";

export function hasPairingScheme(text: string) {
  const colon = text.indexOf(":");
  return colon > 0 && PAIRING_SCHEMES.includes(text.slice(0, colon).toLowerCase());
}

/** Only the host goes on screen. Take the code once, when the server answers. */
export type Pairing = { address: Address; take: () => string | undefined };

export function readPairing(text: string): Pairing | null {
  const fields = pairingFields(text.trim());
  const address = fields && parseAddress(fields.server);
  if (!address || !fields?.pair) return null;
  let code: string | undefined = fields.pair;
  return {
    address,
    take() {
      const once = code;
      code = undefined;
      return once;
    },
  };
}

export const badLink = "This is not a pairing link. Copy the whole link from axe token pair.";

/** A cold start can deliver the link before the saved server has been read. */
type Receive = (link: Pairing | null) => void;
let pending: Pairing | null | undefined;
let receive: Receive | undefined;

export function opened(link: Pairing | null) {
  if (receive) receive(link);
  else pending = link;
}

export function listenForPairing(onLink: Receive) {
  receive = onLink;
  if (pending !== undefined) {
    const link = pending;
    pending = undefined;
    onLink(link);
  }
  return () => {
    if (receive === onLink) receive = undefined;
  };
}
