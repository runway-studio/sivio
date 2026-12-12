export type Settings = {
  ipv6?: boolean;
  unifiedDelay?: boolean;
  logLevel?: string;
  dnsOverride?: boolean;
  tunStack?: string;
  tunMtu?: number;
  portDefaultsVersion?: number;
  proxyHost: string;
  builtinEnhanced: boolean;
  bypassCheck: boolean;
  useDefaultBypass: boolean;
  proxyGuard: boolean;
  proxyGuardSeconds: number;
  controllerEnabled: boolean;
  controllerPort: number;
  controllerSecret: string;
  webUiList: string[];
  customTests: { id: string; name: string; url: string; icon?: string }[];
  mixedPort: number;
  httpPort: number;
  socksPort: number;
  redirPort: number;
  latencyUrl: string;
  latencyTimeout: number;
  autoDelayMinutes: number;
  closeConnectionsOnSwitch: boolean;
  allowLan: boolean;
  lanUsername: string;
  lanPassword: string;
  proxyMode: string;
  pacPort: number;
  pacScript: string;
  mode: string;
  core: string;
  tun: boolean;
  systemProxy: boolean;
  bypass: string;
  merge: string;
  script: string;
  rules: string;
  proxies: string;
  groups: string;
  dns: string;
};
export type Profile = {
  id: string;
  name: string;
  kind: string;
  revision: string;
  updated: number;
  interval: number;
  usage?: string;
  lastError?: string;
};
export type SelectionIssue =
  | "groupMissing"
  | "nodeMissing"
  | "automatic"
  | "readFailed"
  | "applyFailed"
  | "available";
export type NetworkSnapshot = {
  settingsRevision: string;
  helperCompatible: boolean;
  helperAuthorized: boolean;
  appRestartRequired?: boolean;
  catalog: {
    profiles: Profile[];
    active: string | null;
    settings: Settings;
    outbound: string;
  };
  runtime: {
    phase: string;
    generation: number;
    managed: boolean;
    tun?: boolean;
    proxyGuardTripped?: boolean;
    proxyGuardWaitingForNetwork?: boolean;
    proxyGuardInspectionUnavailable?: boolean;
    selectionEpoch?: number;
    selectionIssues?: Record<string, SelectionIssue>;
    recoveryRequired?: boolean;
    recoveryStatus?: "idle" | "retrying" | "waiting_for_network";
    port: number | null;
    active: string | null;
    error: string | null;
    media?: {
      id: string;
      finished: boolean;
      cancelled: boolean;
      items: {
        name: string;
        status: string;
        region?: string;
        check_time?: string;
      }[];
    };
  };
  helper: { build_version: string } | null;
};
