/**
 * Root-node Matter identity, Wi-Fi NetworkCommissioning, and GeneralDiagnostics
 * override helpers extracted from RoombaDevice.
 */

import type { AnsiLogger } from 'matterbridge/logger';

export interface RootNodeIdentityOverride {
  vendorName: string;
  productName: string;
  softwareVersion: number;
  softwareVersionString: string;
  hardwareVersion: number;
  hardwareVersionString: string;
  partNumber?: string;
  productLabel?: string;
  serialNumber?: string;
  robotMac?: string;
  robotSsid?: string;
}

export interface RootNodeOverrideOptions {
  deviceName: string;
  disableRootCustomizations: boolean;
  useExtendedBasicInformation: boolean;
  exposeRobotNetworkInfo: boolean;
  overrideRobotNetworkInterfaces: boolean;
}

interface MatterServerNodeLike {
  set: (state: unknown) => Promise<void>;
  behaviors?: { require: (type: unknown, init: unknown) => void; has?: (type: unknown) => boolean };
}

/**
 * Roomba reports firmware versions like "lewis+3.20.13.57". Extract the numeric portion
 * and pack it into a 32-bit integer Matter can store (major*10000 + minor*100 + patch).
 */
export function parseSoftwareVersion(ver: string): number {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(ver);
  if (!match) return 1;
  const [, major, minor, patch] = match;
  return Number(major) * 10000 + Number(minor) * 100 + Number(patch);
}

/**
 * Extract a numeric `hardwareVersion` from Roomba's hardware string. Matter
 * mandates this as a uint16 (spec §11.1.5.5 — max 65535), so we clamp
 * aggressively: Roomba SKUs like "j517020" would overflow if taken verbatim
 * (and a single set() with an oversized hardwareVersion rejects the entire
 * payload, silently undoing the BasicInformation override).
 *
 * Strategy: take the FIRST digit of the first letter-prefixed identifier
 * when we can (e.g. `j517020` → `5` for "j5 series"), otherwise clamp the
 * first digit run to 65535. Falls back to 1 when nothing parses.
 */
export function parseHardwareVersion(ver: string): number {
  // Preferred: match a letter-prefixed SKU like `j5`, `s9`, `i7` → the digit.
  const skuMatch = /[a-zA-Z](\d)/.exec(ver);
  if (skuMatch) return Number(skuMatch[1]);
  const digitsMatch = /(\d+)/.exec(ver);
  if (!digitsMatch) return 1;
  return Math.min(Number(digitsMatch[1]), 65535);
}

/**
 * In server mode each device has its own Matter server node (root endpoint 0).
 * Matterbridge unconditionally stamps its own `softwareVersion`/`hardwareVersion`
 * into that root node's BasicInformation when creating the server, so users see
 * "Matterbridge 3.7.4" instead of the robot's firmware. We work around this by
 * writing the correct values back to the root node AFTER registration.
 */
export async function applyRootNodeIdentityOverride(
  device: unknown,
  override: RootNodeIdentityOverride,
  options: RootNodeOverrideOptions,
  log: AnsiLogger,
): Promise<void> {
  if (options.disableRootCustomizations) {
    log.info(
      `[${options.deviceName}] disableRootCustomizations=true — skipping all root-node ` +
        `BasicInformation/NetworkCommissioning/GeneralDiagnostics customizations. ` +
        `Apple Home should see the matterbridge defaults (firmware 3.x, hardware kernel string, ` +
        `bridge MAC, no SSID). Use this to bisect iOS connectivity regressions.`,
    );
    return;
  }
  // `serverNode` is attached by matterbridge in createDeviceServerNode — it's a
  // matter.js ServerNode whose endpoint-0 `basicInformation` we need to patch.
  const serverNode = (device as { serverNode?: MatterServerNodeLike }).serverNode;
  if (!serverNode || typeof serverNode.set !== 'function') {
    log.debug(`Server node not available yet for ${options.deviceName} — skipping root identity override`);
    return;
  }

  // Build the basicInformation patch. `partNumber` / `productLabel` /
  // `serialNumber` are optional-fixed in Matter §11.1.5 — Google Home and
  // HA's "Matter Info" pane both pull `hardwareVersionString` for the
  // "Hardware version" row, but HA surfaces `partNumber` and `serialNumber`
  // in the attribute list too, and some third-party controllers use
  // `productLabel` as a fallback display name.
  const basicInformation: Record<string, unknown> = {
    vendorName: override.vendorName.slice(0, 32),
    productName: override.productName.slice(0, 32),
    softwareVersion: override.softwareVersion,
    softwareVersionString: override.softwareVersionString.slice(0, 64),
    hardwareVersion: override.hardwareVersion,
    hardwareVersionString: override.hardwareVersionString.slice(0, 64),
  };
  // Extended fields (partNumber, productLabel, serialNumber) gated behind a
  // separate flag — Apple may be strict about writing Fixed-conformance
  // attributes on an already-commissioned device, and these are the
  // v1.7.0 additions on top of the v1.6.0 baseline that's known to work.
  if (options.useExtendedBasicInformation) {
    if (override.partNumber) basicInformation.partNumber = override.partNumber.slice(0, 32);
    if (override.productLabel) basicInformation.productLabel = override.productLabel.slice(0, 64);
    if (override.serialNumber) basicInformation.serialNumber = override.serialNumber.slice(0, 32);
  }

  try {
    await serverNode.set({ basicInformation });
    log.info(
      `Root node identity overridden for ${options.deviceName}: ` +
        `vendorName=${override.vendorName} ` +
        `productName=${override.productName} ` +
        `softwareVersionString=${override.softwareVersionString}` +
        (options.useExtendedBasicInformation && override.partNumber ? ` partNumber=${override.partNumber}` : '') +
        (options.useExtendedBasicInformation && override.serialNumber ? ` serialNumber=${override.serialNumber}` : '') +
        (!options.useExtendedBasicInformation ? ' (extended fields disabled)' : ''),
    );
  } catch (err) {
    log.warn(`Failed to override root node identity for ${options.deviceName}: ${err}`);
  }

  // Opt-out path: skip the NetworkCommissioning + GeneralDiagnostics
  // overrides entirely. Apple Home's Home hub on some iOS builds gets
  // stuck in "Updating…" after these clusters are added to an
  // already-commissioned device — the added schema triggers a re-read
  // that Apple doesn't gracefully recover from. Other controllers
  // (Google Home, HA) tolerate it. Default ON; flip off to fall back
  // to pre-v1.7 display (host's network shown in Matter Info).
  if (!options.exposeRobotNetworkInfo) {
    log.info(
      `Robot network-info override disabled for ${options.deviceName} (` +
        `exposeRobotNetworkInfo=false). HA/Google Home will show the bridge's ` +
        `network info instead of the vacuum's. Toggle this back on after Apple ` +
        `Home is happy again.`,
    );
    return;
  }

  // Best-effort NetworkCommissioning attach on root — carries the ROBOT's
  // SSID in Networks[0] so it appears in HA's "Matter Info" pane and
  // Google Home device details.
  if (override.robotSsid) {
    await attachWifiNetworkCommissioning(serverNode, override.robotSsid, log);
  }

  // GeneralDiagnostics.NetworkInterfaces override — OPT-IN ONLY.
  if (options.overrideRobotNetworkInterfaces && (override.robotMac || override.robotSsid)) {
    scheduleGeneralDiagnosticsOverride(serverNode, override.robotMac, log);
  }
}

/**
 * Write a synthetic `GeneralDiagnostics.NetworkInterfaces` entry reflecting
 * the Roomba's own MAC / IP / WiFi state. Scheduled to run ~2s after the
 * initial override so matter.js's own `#updateNetworkList` (triggered on
 * `lifecycle.online`) has already written the host's NICs — our write
 * then supersedes it. Without the delay we lose the race.
 */
function scheduleGeneralDiagnosticsOverride(
  serverNode: { set: (state: unknown) => Promise<void> },
  robotMac: string | undefined,
  log: AnsiLogger,
): void {
  setTimeout(async () => {
    try {
      // hardwareAddress expects raw bytes. Accept colon- or dash-separated
      // hex; fall back to a placeholder when MAC isn't known (the robot's
      // MQTT state may not have reported it by now on older firmware).
      const macHex = (robotMac ?? '00:00:00:00:00:00').replace(/[^0-9a-fA-F]/g, '');
      const macBytes = Buffer.from(macHex, 'hex');
      const syntheticInterface = {
        name: 'wlan0',
        isOperational: true,
        offPremiseServicesReachableIPv4: null,
        offPremiseServicesReachableIPv6: null,
        hardwareAddress: macBytes,
        iPv4Addresses: [],
        iPv6Addresses: [],
        type: 1, // GeneralDiagnostics.InterfaceType.WiFi
      };
      await serverNode.set({
        generalDiagnostics: { networkInterfaces: [syntheticInterface] },
      });
      log.info(
        `Overrode GeneralDiagnostics.NetworkInterfaces with Roomba's own MAC ${robotMac ?? '(missing)'} ` +
          `+ type=WiFi — HA's "Matter Info" will show WiFi + the robot's MAC instead of the bridge's.`,
      );
    } catch (err) {
      log.debug(
        `GeneralDiagnostics NetworkInterfaces override failed (${err}) — ` +
          `HA will continue to show "Network type: Ethernet" + the bridge's MAC.`,
      );
    }
  }, 2_000);
}

/**
 * Attach a WiFi-featured NetworkCommissioning behavior to the root endpoint
 * so HA / Google Home show the Roomba's Wi-Fi SSID and network type.
 */
async function attachWifiNetworkCommissioning(
  serverNode: MatterServerNodeLike,
  ssid: string,
  log: AnsiLogger,
): Promise<void> {
  try {
    const { NetworkCommissioningServer } = await import('matterbridge/matter/behaviors');
    const { NetworkCommissioning } = await import('matterbridge/matter/clusters');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const BaseWifiNC: any = (
      NetworkCommissioningServer as unknown as {
        with: (...features: unknown[]) => unknown;
      }
    ).with(NetworkCommissioning.Feature.WiFiNetworkInterface);
    const ssidBytes = Buffer.from(ssid.slice(0, 32), 'utf8');
    const Status = NetworkCommissioning.NetworkCommissioningStatus;
    const debugMsg = 'Roomba Wi-Fi is provisioned via the iRobot app; Matter has no setter';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ReadOnlyWifiNC = class extends BaseWifiNC {
      async scanNetworks(): Promise<unknown> {
        log.debug('NetworkCommissioning.scanNetworks invoked — returning empty scan result (read-only cluster)');
        return {
          networkingStatus: Status.Success,
          debugText: debugMsg,
          wiFiScanResults: [],
          threadScanResults: [],
        };
      }
      async addOrUpdateWiFiNetwork(): Promise<unknown> {
        log.debug('NetworkCommissioning.addOrUpdateWiFiNetwork rejected — read-only cluster');
        return { networkingStatus: Status.BoundsExceeded, debugText: debugMsg, networkIndex: 0 };
      }
      async removeNetwork(): Promise<unknown> {
        log.debug('NetworkCommissioning.removeNetwork rejected — read-only cluster');
        return { networkingStatus: Status.NetworkIdNotFound, debugText: debugMsg, networkIndex: 0 };
      }
      async connectNetwork(): Promise<unknown> {
        log.debug('NetworkCommissioning.connectNetwork rejected — read-only cluster');
        return {
          networkingStatus: Status.OtherConnectionFailure,
          debugText: debugMsg,
          errorValue: null,
        };
      }
      async reorderNetwork(): Promise<unknown> {
        log.debug('NetworkCommissioning.reorderNetwork rejected — read-only cluster');
        return { networkingStatus: Status.NetworkIdNotFound, debugText: debugMsg, networkIndex: 0 };
      }
    };

    serverNode.behaviors?.require(ReadOnlyWifiNC, {
      maxNetworks: 1,
      interfaceEnabled: true,
      lastNetworkingStatus: Status.Success,
      lastNetworkId: ssidBytes,
      lastConnectErrorValue: null,
      networks: [{ networkId: ssidBytes, connected: true }],
      scanMaxTimeSeconds: 10,
      connectMaxTimeSeconds: 30,
      supportedWiFiBands: [NetworkCommissioning.WiFiBand['2G4']],
    });
    log.info(
      `Attached NetworkCommissioning(WiFi, read-only) to root with SSID "${ssid}" — ` +
        `commissioning commands return proper Matter statuses (no-op) per spec §11.9.`,
    );
  } catch (err) {
    log.debug(
      `NetworkCommissioning attach failed (${err}) — "Network type: Ethernet" ` +
        `/ missing SSID in Matter Info will persist. See README known limitations.`,
    );
  }
}
