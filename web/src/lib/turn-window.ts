// A short transcript fits in the initial render. For a longer one, leave
// enough rows on both sides to scroll without mounting on every wheel event.
export const WINDOW_THRESHOLD = 32;
const BUFFER = 5;
export type TurnWindow = { first: number; last: number; count: number };

export function latestWindow(count: number): TurnWindow {
	return { first: Math.max(0, count - 10), last: count - 1, count };
}

export function turnWindow(previous: TurnWindow, count: number, first: number, last: number): TurnWindow {
	if (count <= WINDOW_THRESHOLD) return previous.count === count ? previous : latestWindow(count);
	// Keep the same window until the visible range gets close to an edge.
	if (previous.count === count &&
		(first >= previous.first + 2 || previous.first === 0) &&
		(last <= previous.last - 2 || previous.last === count - 1) &&
		previous.last - previous.first <= last - first + 3 * BUFFER) return previous;
	return { first: Math.max(0, first - BUFFER), last: Math.min(count - 1, last + BUFFER), count };
}
