import { useLayoutEffect, useRef } from "react";
import { ArrowUpRight, Loader2, Monitor, Plus, RefreshCw } from "lucide-react";
import { message, useDeck } from "./store.js";

export function DesktopStage() {
  const {
    selectedAgent,
    data,
    windows,
    centerOpen,
    dialog,
    menu,
    reviewWorktreeId,
    choosingDirectory,
    error,
    windowAction,
  } = useDeck();
  const agent = data.agents.find((agent) => agent.instanceId === selectedAgent);
  const binding = windows.bindings.find((binding) => binding.instanceId === selectedAgent);
  const capture = selectedAgent ? windows.captures[selectedAgent] : undefined;
  const blocked = Boolean(centerOpen || dialog || menu || reviewWorktreeId || choosingDirectory || error);
  const viewport = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const layout = () => {
      const { x, y, width, height } = node.getBoundingClientRect();
      void window.agentdeck
        .nativeWindows({
          action: "layout",
          instanceId: selectedAgent,
          visible: !blocked && Boolean(selectedAgent),
          rectangle: {
            x,
            y,
            width,
            height,
            rightInset: Math.max(0, window.innerWidth - x - width),
            bottomInset: Math.max(0, window.innerHeight - y - height),
          },
        })
        .catch((error) => useDeck.getState().setError(message(error)));
    };
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(node);
    return () => observer.disconnect();
  }, [selectedAgent, blocked]);

  const pending = capture?.state === "searching" || capture?.state === "launching";
  const connected = binding?.state === "connected";
  return (
    <main ref={viewport} className="desktop-viewport" aria-label="官方 Desktop 视口">
      {!agent ? (
        <section className="stage-empty">
          <Monitor size={30} />
          <h1>打开 Desktop</h1>
          <button className="primary" onClick={() => useDeck.setState({ dialog: "open" })}>
            <Plus size={15} />
            打开应用
          </button>
        </section>
      ) : connected && binding.mode !== "switch_only" ? null : (
        <section className="stage-empty" role="status">
          {pending ? <Loader2 size={28} className="spin" /> : <Monitor size={28} />}
          <h1>
            {pending
              ? (capture?.state === "launching" ? "正在启动 " : "正在寻找 ") + agent.displayName
              : agent.displayName}
          </h1>
          <p>
            {windows.error ??
              binding?.message ??
              capture?.message ??
              (connected ? "窗口保持独立。" : pending ? "找到主窗口后会自动接入。" : "等待连接主窗口。")}
          </p>
          <div className="stage-actions">
            {pending ? (
              <button
                className="secondary"
                onClick={() => void windowAction({ action: "cancel_capture", instanceId: agent.instanceId })}
              >
                取消寻找
              </button>
            ) : (
              <>
                {connected ? (
                  <button
                    className="primary"
                    onClick={() => void windowAction({ action: "activate", instanceId: agent.instanceId })}
                  >
                    <ArrowUpRight size={14} />
                    聚焦官方窗口
                  </button>
                ) : (
                  <>
                    <button
                      className="primary"
                      onClick={() =>
                        void windowAction({ action: "capture", instanceId: agent.instanceId, launch: true })
                      }
                    >
                      启动 Desktop
                    </button>
                    <button
                      className="secondary"
                      onClick={() => void windowAction({ action: "capture", instanceId: agent.instanceId })}
                    >
                      <RefreshCw size={14} />
                      刷新
                    </button>
                    <button
                      className="secondary"
                      onClick={() => useDeck.setState({ dialog: "picker", pickerAgent: agent.instanceId })}
                    >
                      选择窗口
                    </button>
                  </>
                )}
                <button
                  className="text-button"
                  onClick={() => useDeck.getState().showHistory(agent.instanceId)}
                >
                  查看同步会话记录
                </button>
              </>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
