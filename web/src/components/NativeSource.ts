import { createContext } from "react";
import type { BridgeClient } from "../protocol/client";

export const NativeSource = createContext<{ sessionId: string; client: BridgeClient; token: string | null } | null>(null);
