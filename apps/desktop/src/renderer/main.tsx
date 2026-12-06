import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { AlertCircle, X } from "lucide-react";
import "@fontsource-variable/inter";
import "./styles.css";
import { CollaborationCenter } from "./CollaborationCenter.js";
import { Dialogs, closeDialog } from "./Dialogs.js";
import { CollapsedPanel, IconButton, PanelFooter, TaskPreview, Team, TitleBar } from "./Shell.js";
import { WorktreeReviewDialog } from "./Worktrees.js";
import { subscribeToHub, useDeck } from "./store.js";

function App() {
  const error = useDeck((state) => state.error);
  const mode = useDeck((state) => state.settings.panelMode);
  const previousMode = useRef(mode);
  useEffect(subscribeToHub, []);
  useEffect(() => {
    if (previousMode.current === mode) return;
    previousMode.current = mode;
    document.querySelector<HTMLButtonElement>("[data-panel-toggle]")?.focus();
  }, [mode]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const state = useDeck.getState();
      if (state.reviewWorktreeId) useDeck.setState({ reviewWorktreeId: null });
      else if (state.dialog) closeDialog();
      else if (state.centerOpen) useDeck.setState({ centerOpen: false });
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);
  if (mode === "collapsed")
    return (
      <div className="app collapsed">
        <CollapsedPanel />
      </div>
    );
  return (
    <div className="app">
      <TitleBar />
      <main className="panel-content">
        <Team />
        <TaskPreview />
      </main>
      <PanelFooter />
      <CollaborationCenter />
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

const startup = new URLSearchParams(location.search);
const startupTheme = startup.get("theme");
useDeck.setState(({ settings }) => ({
  settings: {
    ...settings,
    panelMode: startup.get("panel") === "collapsed" ? "collapsed" : "expanded",
    theme: startupTheme === "dark" || startupTheme === "light" ? startupTheme : "system",
  },
}));
document.documentElement.dataset.theme = useDeck.getState().settings.theme;
createRoot(document.getElementById("root")!).render(<App />);
