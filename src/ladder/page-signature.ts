// Compute the lock signature on the captured page before an action.
// The text component masks volatile content. The structure component uses the driver's existing
// signature implementation, sharing the snapshot when supported so its refs stay current.

import type { Driver, PageSnapshot } from "../driver/index.ts";
import { computeMaskedTextHash } from "../lock/masked-text.ts";
import { type CacheOptions, computeMatchSignature } from "../lock/signature.ts";

/**
 * Capture the composite page-signature basis for `snapshot` (the pre-action page). Returns the
 * composite `match.sig` and the page URL — exactly the inputs the lock `match` gate needs. The
 * `snapshot` MUST be the one the tier resolved against (taken before any action).
 *
 * `cache` (optional, from `[cache]` config) supplies `ignore_regions` that are excluded from BOTH
 * the masked-text hash and the structural hash (Layer 2). The masked-text component is computed
 * from `snapshot` directly; the structural component still goes through the driver (browser-pilot
 * native), with `ignore_regions` passed as its `maskSelectors`.
 */
export async function capturePageSignature(
  driver: Driver,
  snapshot: PageSnapshot,
  cache?: CacheOptions,
): Promise<{ sig: string; url: string }> {
  const ignoreRegions = cache?.ignoreRegions;
  const textSig = computeMaskedTextHash(snapshot, ignoreRegions ? { ignoreRegions } : {});
  const structSig = await driver.captureStateSignature({
    mode: "structure",
    snapshot,
    ...(ignoreRegions && ignoreRegions.length > 0 ? { maskSelectors: [...ignoreRegions] } : {}),
  });
  return { sig: computeMatchSignature(textSig, structSig), url: snapshot.url };
}
