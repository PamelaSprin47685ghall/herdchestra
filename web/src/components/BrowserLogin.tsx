import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { readLegacy, rememberLegacy } from "../protocol/legacy-credential";
import { isPinAddress } from "../lib/network-diagnostics";
import { BrandMark } from "./BrandMark";
import { toast } from "sonner";
import { checkLogin, legacyStorage, initialCredential, parseCredential, signIn, signOut, type LoginChecks, type LoginSession } from "../protocol/browser-login";

export type BrowserSession = LoginSession & {
	signOut?: () => void;
	expired: () => void;
	onRemember?: () => void;
};

type Props = {
	checks: LoginChecks;
	takePair?: () => string | null;
	children: (session: BrowserSession) => ReactNode;
};

export function BrowserLogin({ checks, children, takePair }: Props) {
	const pinAccess = isPinAddress(location);
	const [session, setSession] = useState<LoginSession | null>(null);
	const [saved, setSaved] = useState(false);
	const canSaveLegacy = window.isSecureContext && "indexedDB" in window;
	const [modern, setModern] = useState<boolean | null>(null);
	const [localAccess, setLocalAccess] = useState(false);
	const [lanAccess, setLanAccess] = useState(false);
	const [remember, setRemember] = useState(true);
	const [value, setValue] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(true);

	useEffect(() => {
		const pair = takePair?.();
		const credential = initialCredential();
		async function start() {
			const { modern: supported, session: existing, localAccess: direct, cloudAccess, lanAccess: lan } = await checkLogin(checks);
			setModern(supported);
			setLocalAccess(direct);
			setLanAccess(lan);
			setRemember(supported && !lan && !pinAccess);
			if (existing) {
				legacyStorage(null);
				setSession(existing);
			} else if (direct) {
				legacyStorage(null);
				setError("未收到有效的会话 Cookie。请允许此网站使用 Cookie 后重试。");
			} else if (pinAccess && cloudAccess && pair) {
				legacyStorage(null);
				setSession(await signIn({ kind: "cloud-pin", value: pair }, supported, false));
			} else if (!pinAccess && pair) {
				legacyStorage(null);
				setSession(await signIn({ kind: "lan-pin", value: pair }, supported, false));
			} else if (lan || pinAccess) {
				legacyStorage(null);
			} else if (credential) {
				const next = await signIn(credential, supported, supported ? true : null);
				if (next.token && await readLegacy().catch(() => null) === next.token) {
					legacyStorage(null);
					setSaved(true);
				}
				setSession(next);
			} else if (!supported) {
				const saved = await readLegacy().catch(() => null);
				if (saved) {
					const next = await signIn({ kind: "token", value: saved }, false, null);
					legacyStorage(null);
					setSaved(true);
					setSession(next);
				}
			}
		}
		void start().catch(e => setError(e.message)).finally(() => setBusy(false));
	}, [checks, pinAccess, takePair]);

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (busy || modern === null || localAccess) return;
		setBusy(true);
		setError("");
		try {
			const isPin = /^\d{9}$/.test(value.trim());
			const credential = pinAccess ? { kind: "cloud-pin" as const, value } : (lanAccess || isPin) ? { kind: "lan-pin" as const, value: value.trim() } : parseCredential(value);
			if (lanAccess || pinAccess) setValue("");
			const next = await signIn(credential, modern, remember);
			setValue("");
			setSaved(remember);
			setSession(next);
		} catch (e) {
			setError(e instanceof Error ? e.message : "登录未完成，请重试。");
		} finally {
			setBusy(false);
		}
	}

	useEffect(() => {
		if (modern !== false || typeof BroadcastChannel === "undefined") return;
		const channel = new BroadcastChannel("herd.omp-ui.logout");
		channel.onmessage = () => {
			legacyStorage(null);
			setSession(null);
		};
		return () => channel.close();
	}, [modern]);

	async function saveBrowser() {
		if (!session?.token || !window.confirm("仅限个人设备。将访问 token 加密保存在此浏览器，最长 30 天。继续吗？")) return;
		try {
			await rememberLegacy(session.token);
			legacyStorage(null);
			setSaved(true);
			toast.success("已记住此浏览器，最长 30 天。");
		} catch {
			toast.error("此浏览器无法保存凭据。本次登录仍有效。");
		}
	}

	function expired() {
		legacyStorage(null);
		setSession(null);
		setError(lanAccess ? "局域网会话已失效，请输入当前 PIN。"
			: localAccess || pinAccess ? "此浏览器的会话已失效，请重新进入工作台。" : "登录已失效，请重新登录。");
	}

	async function leave() {
		try {
			await signOut(Boolean(modern));
			if (!modern && typeof BroadcastChannel !== "undefined") {
				const channel = new BroadcastChannel("herd.omp-ui.logout");
				channel.postMessage("logout");
				channel.close();
			}
			setSession(null);
			setError("");
		} catch (e) {
			toast.error(e instanceof Error ? e.message : "退出未完成，请重试。");
		}
	}

	if (session) return children({
		...session, signOut: localAccess ? undefined : leave, expired,
		onRemember: !modern && canSaveLegacy && !saved ? saveBrowser : undefined,
	});
	const reconnect = localAccess || modern === null;
	const heading = reconnect
		? busy ? "正在连接工作台…" : "连接未完成"
		: pinAccess ? "公网登录" : lanAccess ? "局域网登录" : "登录工作台";

	return (
		<main className="bg-background text-foreground grid h-dvh place-items-center overflow-auto p-5">
			<form onSubmit={submit} className="w-full min-w-0 max-w-sm space-y-5 py-6">
				<div className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
					<BrandMark size={40} /> Herdchestra
				</div>
				<h1 className="text-2xl font-semibold tracking-tight">{heading}</h1>
				{!reconnect && (pinAccess || lanAccess) && <>
					<p id="pin-help" className="text-muted-foreground text-sm leading-6">
						{pinAccess ? <>请核对电脑上 <code>/web</code> 显示的地址，再输入一次性 PIN。也可以直接扫描二维码或打开登录链接。</>
							: <>在电脑的 OMP 中输入 <code>/web lan</code> 查看 9 位 PIN。此连接使用 HTTP，请仅在可信 Wi-Fi 下登录。</>}
					</p>
					<input aria-label="9 位 PIN" type="text" inputMode="numeric" autoComplete="off" enterKeyHint="go"
						aria-describedby="pin-help" aria-invalid={Boolean(error)} required maxLength={9} pattern="[0-9]{9}"
						disabled={busy} placeholder="9 位 PIN" dir="ltr"
						className="bg-card border-input focus-visible:ring-ring h-14 w-full rounded-xl border px-4 text-center font-mono text-xl tracking-widest tabular-nums outline-none focus-visible:ring-2"
						value={value} onChange={event => {
							setError("");
							setValue(event.target.value.replace(/\D/g, ""));
						}} />
				</>}
				{!reconnect && !lanAccess && !pinAccess && <>
					<p id="login-help" className="text-muted-foreground text-sm leading-6">
						粘贴完整登录链接或访问 token。
					</p>
					<input aria-label="登录链接或 token" type="password" autoComplete="current-password"
						autoCapitalize="none" spellCheck={false} enterKeyHint="go"
						aria-describedby="login-help" aria-invalid={Boolean(error)} required
						placeholder="粘贴链接或 token"
						className="bg-card border-input focus-visible:ring-ring h-14 w-full rounded-xl border px-4 text-base outline-none focus-visible:ring-2"
						value={value} onChange={event => {
							setError("");
							setValue(event.target.value);
						}} />
					{(modern || canSaveLegacy) && (
						<label className="flex min-h-11 items-center gap-2 text-sm">
							<input type="checkbox" className="size-5" checked={remember}
								onChange={event => setRemember(event.target.checked)} />
							在此浏览器保持登录（最长 30 天）
						</label>
					)}
					{!modern && <p className="text-muted-foreground text-xs leading-5">
						{remember ? "此管理器需要原 token。勾选后会将它加密保存在本机，限个人设备使用。" : "默认只在本标签页登录。"}
					</p>}
				</>}
				{error && <p role="alert" className="text-destructive text-sm">{error}</p>}
				{reconnect ? !busy && (
					<button className="bg-primary text-primary-foreground h-12 w-full rounded-xl" type="button"
						onClick={() => location.reload()}>{localAccess || pinAccess ? "重新进入工作台" : "重新连接"}</button>
				) : <>
					<button type="submit" disabled={busy || ((lanAccess || pinAccess) && value.length !== 9)}
						className="bg-primary text-primary-foreground h-12 w-full rounded-xl font-medium disabled:opacity-60">
						{busy ? "正在验证…" : "进入工作台"}
					</button>
				</>}
			</form>
		</main>
	);
}
