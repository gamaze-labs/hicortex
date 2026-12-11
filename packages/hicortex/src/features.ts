/**
 * Feature gating — all gates removed as of 0.10.0.
 *
 * Hicortex is source available under the Hicortex License 1.0, together
 * with the Edition and License Key Terms (both texts ship with the
 * software and publish at hicortex.gamaze.com/license). Use is free
 * within the limits of the free editions; a key raises the limits, and
 * building Hicortex into a product or service provided to others
 * requires a separate commercial license (see COMMERCIAL.md). There is
 * no technical feature gating; the license key's remaining role is the
 * edition, its limits and the check-in that `hicortex status` reports
 * (the read model's lines, the agents/spaces counts when active, and the
 * masked key id with the last check-in's outcome).
 *
 * What remains here: that display-only license validation (initFeatures,
 * getValidatedLicense) and the lessonsLimit config read. The constant
 * gate wrappers that used to sit beside them had no callers left and
 * were deleted.
 */

import { hicortexHome } from "./paths.js";
import { validateLicense } from "./license.js";
import { updateState } from "./state.js";
import { readPositiveConfig } from "./config-read.js";
import type { LicenseInfo } from "./types.js";

const DEFAULT_STATE_DIR = hicortexHome();

// A single canonical "full" feature set — no tiers.
const FULL_FEATURES: LicenseInfo["features"] = {
  reflection: true,
  vectorSearch: true,
  maxMemories: -1,
  crossAgent: true,
  remoteIngest: true,
};

let initialized = false;
// Validated license info for display purposes only (no feature gating).
let validatedLicenseInfo: LicenseInfo | null = null;

function persistTier(stateDir: string, info: LicenseInfo): void {
  updateState((s) => {
    s.tier = {
      tier: info.tier,
      validatedAt: new Date().toISOString(),
      features: FULL_FEATURES,
    };
    return s;
  }, stateDir);
}

/**
 * Initialize license display. Call ONCE at process boot.
 * No feature gates are applied regardless of the validation result.
 */
export async function initFeatures(
  licenseKey: string | undefined,
  stateDir: string = DEFAULT_STATE_DIR,
  _hostVersion: string = "0.0.0",
): Promise<void> {
  if (initialized) return;
  initialized = true;

  if (!licenseKey) return;

  // Validate the key for display purposes only — a failure keeps the server
  // fully functional.
  try {
    const info = await validateLicense(licenseKey, stateDir);
    validatedLicenseInfo = info;
    if (info.valid) {
      persistTier(stateDir, info);
    }
  } catch {
    // Non-fatal — continue fully functional without a validated display tier
  }
}

/** Returns the validated license info if a key was supplied and validated. */
export function getValidatedLicense(): LicenseInfo | null {
  return validatedLicenseInfo;
}

/**
 * Max lessons injected into an agent's session-start context. Configurable via
 * `config.lessonsLimit` (a positive integer); defaults to 10. Reuses
 * `readPositiveConfig` so a present-but-invalid value (0, negative, NaN, wrong
 * type) is rejected AT THE BOUNDARY with a warn — never silently. 0 is NOT
 * honoured as "off" (use a real config switch if that's ever needed); it is
 * invalid and falls back to 10 with a warning, so an operator can't
 * accidentally silence lesson injection by typing 0.
 */
export function lessonsLimit(config?: { lessonsLimit?: unknown } | null): number {
  if (!config) return 10;
  return Math.floor(readPositiveConfig({ lessonsLimit: config.lessonsLimit }, "lessonsLimit", 10));
}
