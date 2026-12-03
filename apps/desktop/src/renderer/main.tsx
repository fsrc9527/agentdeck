import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AlertCircle, X } from "lucide-react";
import "@fontsource-variable/inter";
import "./styles.css";
import { CollaborationCenter } from "./CollaborationCenter.js";
import { DesktopStage } from "./DesktopStage.js";
import { Dialogs } from "./Dialogs.js";
import { DesktopMenu, IconButton, Sidebar, TitleBar } from "./Shell.js";
import { WorktreeReviewDialog } from "./Worktrees.js";
import { subscribeToHub, useDeck } from "./store.js";

function App() {
  const error = useDeck((state) => state.error);
  useEffect(subscribeToHub, []);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      const state = useDeck.getState();
      if (event.key === "Escape") {
        if (state.reviewWorktreeId) useDeck.setState({ reviewWorktreeId: null });
        else if (state.dialog) useDeck.setState({ dialog: null, pickerAgent: null, busFocusTarget: null });
        else if (state.menu) useDeck.setState({ menu: null });
        else if (state.centerOpen) useDeck.setState({ centerOpen: false });
      }
      if (
        event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        /^[1-8]$/.test(event.key) &&
        !state.dialog &&
        !state.reviewWorktreeId &&
        !state.choosingDirectory
      ) {
        const agent = state.data.agents[Number(event.key) - 1];
        if (agent) {
          event.preventDefault();
          useDeck.setState({ centerOpen: false });
          state.setSelected(agent.instanceId);
        }
      }
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);
  return (
    <div className="app">
      <TitleBar />
      <div className="desktop-body">
        <Sidebar />
        <DesktopStage />
      </div>
      <CollaborationCenter />
      <DesktopMenu />
      <Dialogs />
      <WorktreeReviewDialog />
      {error && (
        <div className="error-toast" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
          <IconButton title="关闭错误提示" onClick={() => useDeck.setState({ error: null })}>
            <X size={15} />
          </IconButton>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
