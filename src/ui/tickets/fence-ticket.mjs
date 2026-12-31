// The TUI fence ticket: installs InteractiveMode capture, binds the built-in
// Composer bridge, decorates ctx.ui dialogs, and starts the reactive surface
// watcher for one interactive TUI session.

import { bindNativeQueue } from "../runtime/native-queue.mjs";
import { applyCapture } from "../domain/fence-lifecycle.mjs";
import {
	bindComposerBridge,
	decorateUiContext,
	getLastCapture,
	installInteractiveModeCapture,
	probeInteractiveMode,
	subscribeComposerCapture,
} from "../runtime/tui-fence/index.mjs";

function noteFenceError(runtimeRef, record, domain, error) {
	runtimeRef.fence?.moduleErrors.push(error instanceof Error ? error.message : String(error));
	record?.(domain, error);
}

export function mountTuiFence({
	ctx,
	modules,
	bridge,
	runtimeRef,
	station,
	record,
	isCurrent,
	ensureSurfaceWatcher,
}) {
	const adoptCapture = (capture) => {
		if (!capture || !isCurrent() || runtimeRef.disposed) return;
		runtimeRef.capture = capture;
		const session = capture.mode?.session;
		if (session && runtimeRef.nativeQueue?.session !== session) {
			runtimeRef.nativeQueue?.dispose?.();
			runtimeRef.nativeQueue = bindNativeQueue(session, queue => {
				if (isCurrent() && !runtimeRef.disposed) station.onQueueUpdate(queue);
			});
		}
		if (capture.composer) {
			if (runtimeRef.editorBinding?.composer === capture.composer) {
				runtimeRef.editorBinding.setBridge(runtimeRef.bridge);
			} else {
				runtimeRef.editorBinding?.dispose?.();
				runtimeRef.editorBinding = bindComposerBridge({
					composer: capture.composer,
					bridge: runtimeRef.bridge,
					reactive: modules?.reactive,
					dispatch: modules?.dispatch,
				});
			}
		}
		applyCapture(runtimeRef.fence, capture, {
			editorBound: Boolean(runtimeRef.editorBinding),
		});
		runtimeRef.station?.onMetaUpdate?.({ fence: runtimeRef.fence });
		void ensureSurfaceWatcher(runtimeRef)
			.then(() => {
				if (!isCurrent() || runtimeRef.disposed || !runtimeRef.fence) return;
				runtimeRef.fence.surfaceWatcherActive = Boolean(runtimeRef.watcher);
				runtimeRef.station?.onMetaUpdate?.({ fence: runtimeRef.fence });
			})
			.catch((error) => record?.("capture-watcher", error));
	};

	if (modules?.InteractiveMode) {
		try {
			installInteractiveModeCapture({ InteractiveModeClass: modules.InteractiveMode });
		} catch (error) {
			noteFenceError(runtimeRef, record, "mode-capture", error);
		}
	}

	runtimeRef.unsubscribeCapture = subscribeComposerCapture((capture) => {
		adoptCapture(capture);
	});

	try {
		const decorated = decorateUiContext({ ui: ctx.ui, mode: ctx.mode, isSubagent: false, bridge });
		runtimeRef.uiDecoration = decorated;
		runtimeRef.fence.uiDecorated = Boolean(decorated?.ok);
		runtimeRef.fence.uiMethods = decorated.installed || [];
	} catch (error) {
		noteFenceError(runtimeRef, record, "decorate-ui", error);
	}

	try {
		const captured = probeInteractiveMode(ctx.ui) ?? getLastCapture();
		if (captured) adoptCapture(captured);
	} catch (error) {
		noteFenceError(runtimeRef, record, "probe-mode", error);
	}

	station.onMetaUpdate?.({ fence: runtimeRef.fence });
}
