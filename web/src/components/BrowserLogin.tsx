import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { readLegacy, rememberLegacy } from "../protocol/legacy-credential";
import { isPinAddress } from "../lib/network-diagnostics";
import { BrandMark } from "./BrandMark";
import { toast } from "sonner";
import { checkLogin, legacyStorage, initialCredential, parseCredential, signIn, signOut, type LoginChecks, type LoginSession } from "../protocol/browser-login";

export type BrowserSession = LoginSession & {
	signOut: () => void;
	expired: () => void;
	onRemember?: () => void;
};

type Props = {
	checks: LoginChecks;
	children: (session: BrowserSession) => ReactNode;
};

export function BrowserLogin({ checks, children }: Props) {
	const pinAccess = isPinAddress(location);
	const [session, setSession] = useState<LoginSession | null>(null);
	const [saved, setSaved] = useState(false);
	const canSaveLegacy = window.isSecureContext && "indexedDB" in window;
	const [modern, setModern] = useState<boolean | null>(null);
	const [numeric, setNumeric] = useState(true);
	const [remember, setRemember] = useState(true);
	const [value, setValue] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(true);

	useEffect(() => {
		const credential = initialCredential();
		async function start() {
			const { modern: supported, session: existing } = await checkLogin(checks);
			setModern(supported);
			setNumeric(supported);
			setRemember(supported);
			if (existing) {
				legacyStorage(null);
				setSession(existing);
			} else if (pinAccess) {
				setError("未收到有效的会话 Cookie。请允许此网站使用 Cookie 后重试。");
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
	}, [checks, pinAccess]);

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (busy || modern === null) return;
		setBusy(true);
		setError("");
		try {
			const next = await signIn(parseCredential(value, numeric), modern, remember);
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
		setError(pinAccess ? "此浏览器的会话已失效。" : "登录已失效，请重新登录。");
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
		...session, signOut: leave, expired,
		onRemember: !modern && canSaveLegacy && !saved ? saveBrowser : undefined,
	});
	const reconnect = pinAccess || modern === null;
	const heading = reconnect
		? busy ? "正在连接工作台…" : pinAccess && !error ? "已退出此浏览器" : "连接未完成"
		: numeric ? "输入配对码" : "登录工作台";

	return (
		<main className="bg-background text-foreground grid h-dvh place-items-center overflow-auto p-5">
			<form onSubmit={submit} className="w-full min-w-0 max-w-sm space-y-5 py-6">
				<div className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
					<BrandMark size={40} /> Herdchestra
				</div>
				<h1 className="text-2xl font-semibold tracking-tight">{heading}</h1>
				{pinAccess && !busy && <p className="text-muted-foreground text-sm leading-6">
					退出不会撤销 PIN。上云期间，任何人打开此地址都能直接进入工作台。要让地址失效，请在电脑上关闭上云。
				</p>}
				{!reconnect && <>
					<p id="login-help" className="text-muted-foreground text-sm leading-6">
						在电脑的 omp 终端运行 <code className="bg-muted rounded px-1.5 py-0.5">/web</code>，
						{numeric ? "获取 6 位数字。配对码 2 分钟内有效，只能使用一次。" : "粘贴完整登录链接或访问 token。"}
					</p>
					<input key={numeric ? "code" : "token"} aria-label={numeric ? "配对码" : "登录链接或 token"}
						type={numeric ? "text" : "password"} inputMode={numeric ? "numeric" : "text"}
						autoComplete={numeric ? "one-time-code" : "current-password"}
						autoCapitalize="none" spellCheck={false} enterKeyHint="go"
						aria-describedby="login-help" aria-invalid={Boolean(error)} required
						placeholder={numeric ? "000000" : "粘贴链接或 token"}
						className={`bg-card border-input focus-visible:ring-ring h-14 w-full rounded-xl border px-4 outline-none focus-visible:ring-2 ${numeric ? "text-center font-mono text-2xl tracking-[.35em]" : "text-base"}`}
						value={value} onChange={event => {
							setError("");
							const raw = event.target.value;
							if (numeric && /^https?:\/\//i.test(raw.trim())) setNumeric(false);
							setValue(numeric && /^[\d\s-]+$/.test(raw) ? raw.replace(/[\s-]/g, "") : raw);
						}} />
					{(modern || canSaveLegacy) && (
						<label className="flex min-h-11 items-center gap-2 text-sm">
							<input type="checkbox" className="size-5" checked={remember}
								onChange={event => setRemember(event.target.checked)} />
							在此浏览器保持登录（最长 30 天）
						</label>
					)}
					{!modern && <p className="text-muted-foreground text-xs leading-5">
						{remember ? "此管理器需要原 token。勾选后会将它加密保存在本机，限个人设备使用。" : "当前管理器尚不支持配对码。默认只在本标签页登录。"}
					</p>}
				</>}
				{error && <p role="alert" className="text-destructive text-sm">{error}</p>}
				{reconnect ? !busy && (
					<button className="bg-foreground text-background h-12 w-full rounded-xl" type="button"
						onClick={() => location.reload()}>{pinAccess ? "重新进入工作台" : "重新连接"}</button>
				) : <>
					<button type="submit" disabled={busy}
						className="bg-foreground text-background h-12 w-full rounded-xl font-medium disabled:opacity-60">
						{busy ? "正在验证…" : "进入工作台"}
					</button>
					{modern && <button type="button" disabled={busy} className="text-muted-foreground min-h-11 w-full text-sm"
						onClick={() => { setNumeric(!numeric); setValue(""); setError(""); }}>
						{numeric ? "使用登录链接或 token" : "使用 6 位配对码"}
					</button>}
				</>}
			</form>
		</main>
	);
}
