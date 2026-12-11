export type ProviderCapability =
  | "filesystem"
  | "shell"
  | "git"
  | "transaction"
  | "browser"
  | "desktop"
  | "accessibility"
  | "ui-tree"
  | "region-screenshot"
  | "clipboard"
  | "clipboard-transaction"
  | "native-helper"
  | "publish-mock"
  | "publish-official-test";

export interface ProviderStatus {
  id: string;
  label: string;
  enabled: boolean;
  available: boolean;
  capabilities: ProviderCapability[];
  executionTargets?: Array<"host" | "sandbox" | "remote">;
  details?: Record<string, unknown>;
  operations?: import("./desktopOperationCapabilities.js").DesktopOperationStatus[];
}

export interface ComputerProvider {
  readonly id: string;
  readonly label: string;
  status(): Promise<ProviderStatus>;
}
