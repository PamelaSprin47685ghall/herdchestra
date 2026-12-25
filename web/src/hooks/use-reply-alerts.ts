import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import type { Interaction } from "../lib/preferences";
import { isRecord } from "../protocol/guards";

// Unlock audio on a browser gesture. Never queue an old completion for later playback.
function play(context: AudioContext) {
	const tone = context.createOscillator();
	const volume = context.createGain();
	const start = context.currentTime;
	tone.frequency.value = 740;
	volume.gain.setValueAtTime(0, start);
	volume.gain.linearRampToValueAtTime(.09, start + .012);
	volume.gain.exponentialRampToValueAtTime(.0001, start + .35);
	tone.connect(volume).connect(context.destination);
	tone.start(start);
	tone.stop(start + .36);
}

export function useReplyAlerts({ notify, sound }: Interaction) {
	const audio = useRef<AudioContext | null>(null);
	const lastReply = useRef<string | null>(null);

	function unlock(preview: boolean) {
		try {
			const ctx = audio.current ??= new AudioContext();
			if (ctx.state !== "running") void ctx.resume().catch(() => {});
			if (preview) play(ctx);
		} catch {
			if (preview) toast.info("浏览器无法播放提示音。");
		}
	}

	useEffect(() => {
		if (!sound) return;
		const enable = () => { if (audio.current?.state !== "running") unlock(false); };
		window.addEventListener("pointerup", enable);
		window.addEventListener("keydown", enable);
		return () => {
			window.removeEventListener("pointerup", enable);
			window.removeEventListener("keydown", enable);
			void audio.current?.close().catch(() => {});
			audio.current = null;
		};
	}, [sound]);

	const onSnapshot = useEffectEvent((frame: Record<string, unknown>) => {
		if (frame.replyCompleted !== true || !isRecord(frame.session)) return;
		const id = frame.session.id;
		if (typeof id !== "string") return;
		const key = JSON.stringify([id, frame.seq]);
		if (typeof frame.seq === "number" && key === lastReply.current) return;
		lastReply.current = key;
		if (sound && audio.current?.state === "running") {
			try { play(audio.current); } catch { /* A device may have disconnected. */ }
		}
		if (!notify) return;
		if (document.hidden && "Notification" in window && Notification.permission === "granted") {
			try {
				const notice = new Notification("Herdchestra", { body: "当前会话的回复已完成", silent: true });
				notice.onclick = () => { window.focus(); notice.close(); };
				return;
			} catch { /* Some mobile browsers only support worker notifications. */ }
		}
		toast.success("回复已完成", { position: "top-center", duration: 2000, style: { pointerEvents: "none" } });
	});

	return { onSnapshot, preview: () => unlock(true) };
}
