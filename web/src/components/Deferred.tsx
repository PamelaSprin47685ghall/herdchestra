import { Component, Suspense, type ReactNode } from "react";

type Props = { children: ReactNode; label?: string; onClose?: () => void; fallback?: ReactNode };

// A missing chunk should leave the rest of the workbench (and drafts) usable.
export class Deferred extends Component<Props> {
	state = { failed: false };
	static getDerivedStateFromError() { return { failed: true }; }

	render() {
		const { children, label, onClose, fallback } = this.props;
		const notice = fallback ?? (
			<div className="bg-card text-foreground fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-xl border p-4 text-sm shadow-lg"
				role={this.state.failed ? "alert" : "status"}>
				{this.state.failed ? <>
					{label}加载失败，请检查网络。
					<button className="ml-2 underline" onClick={() => location.reload()}>刷新页面</button>
				</> : <>正在加载{label}…</>}
				{onClose && <button className="ml-2 underline" onClick={onClose}>关闭</button>}
			</div>
		);
		return this.state.failed ? notice : <Suspense fallback={notice}>{children}</Suspense>;
	}
}
