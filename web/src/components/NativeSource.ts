import { createContext, useCallback, useEffect, useMemo, useState } from "react";
import type { BridgeClient, SessionDirectories } from "../protocol/client";

type Source = {
	sessionId: string;
	client: BridgeClient;
	token: string | null;
	history: boolean;
	paths?: string[];
	editable: boolean;
	failed: boolean;
	refresh: () => void;
	manage: () => void;
};

export const NativeSource = createContext<Source | null>(null);

export function useNativeSource(client: BridgeClient, token: string | null, sessionId: string | undefined,
	cwd: string | undefined, history: boolean, saved: string[] | undefined, manage: () => void): Source | null {
	const scope = useMemo(() => ({ sessionId, cwd }), [client, token, sessionId, cwd, history]);
	const [result, setResult] = useState<{ scope: typeof scope; data?: SessionDirectories }>();
	const [revision, setRevision] = useState(0);
	const refresh = useCallback(() => setRevision(n => n + 1), []);
	useEffect(() => {
		if (!sessionId || history) return;
		let active = true;
		client.sessionDirectories(sessionId, { action: "list" }).then(data => {
			if (active) setResult({ scope, data: data.cwd === cwd ? data : undefined });
		}).catch(() => { if (active) setResult({ scope }); });
		return () => { active = false; };
	}, [client, sessionId, cwd, history, scope, revision]);

	const current = result?.scope === scope ? result : undefined;
	return useMemo(() => sessionId ? {
		client, sessionId, token, history, manage, refresh,
		paths: history ? saved : current?.data?.paths,
		editable: current?.data?.editable === true,
		failed: !!current && !current.data,
	} : null, [sessionId, client, token, history, manage, refresh, saved, current]);
}
