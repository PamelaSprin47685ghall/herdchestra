// The workbench theme can differ from the browser's color scheme.
export function BrandMark({ size }: { size: number }) {
	return (
		<span aria-hidden className="shrink-0" style={{ width: size, height: size }}>
			<img alt="" className="block dark:hidden" src="/dist/brand/herdchestra-icon-light-transparent.svg" />
			<img alt="" className="hidden dark:block" src="/dist/brand/herdchestra-icon-dark-transparent.svg" />
		</span>
	);
}
