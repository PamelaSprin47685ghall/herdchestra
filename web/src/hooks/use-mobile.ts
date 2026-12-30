import { useEffect, useState } from "react";

const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

export function useIsMobile(): boolean {
	const [isMobile, setIsMobile] = useState<boolean>(() =>
		typeof window !== "undefined" ? window.matchMedia(MOBILE_MEDIA_QUERY).matches : false,
	);

	useEffect(() => {
		const media = window.matchMedia(MOBILE_MEDIA_QUERY);
		const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
		setIsMobile(media.matches);
		media.addEventListener("change", onChange);
		return () => media.removeEventListener("change", onChange);
	}, []);

	return isMobile;
}
