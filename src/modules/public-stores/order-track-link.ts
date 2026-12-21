import { env } from "../../config/env";
import { readSignedId, signId } from "../../shared/utils/signed-id";

const PURPOSE = "order-track";

/** The private link to one order's tracking page. The order number alone opens nothing. */
export function orderTrackUrl(orderId: string): string {
  return `${env.frontendUrl}/track/${signId(PURPOSE, orderId)}`;
}

export function orderTrackPath(orderId: string): string {
  return `/track/${signId(PURPOSE, orderId)}`;
}

export function readOrderTrackToken(token: string): string | null {
  return readSignedId(PURPOSE, token);
}
