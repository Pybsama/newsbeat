import { Icon } from "./icons";

// Use local jumps so the wire's #saved state and company filters stay intact.
export default function PaneShortcuts({
  research = false,
  onSearch,
}: {
  research?: boolean;
  onSearch?: () => void;
}) {
  function jump(id: string) {
    const target = document.getElementById(id);
    target?.focus({ preventScroll: true });
    // The title bar itself can be sticky. Jump to the start of its panel.
    target?.closest("section")?.scrollIntoView({ block: "start" });
  }

  return (
    <div className="pane-shortcuts" role="group" aria-label="Jump to panel">
      <button type="button" onClick={() => jump(research ? "reports-heading" : "market-heading")}>
        <Icon name="news" size={16} /> {research ? "Reports" : "News"}
      </button>
      {onSearch && (
        <button type="button" onClick={onSearch}>
          <Icon name="search" size={16} /> Search
        </button>
      )}
      <button type="button" onClick={() => jump("monitor-title")}>
        <Icon name="bars" size={16} /> Companies
      </button>
      <button type="button" onClick={() => jump("activity-title")}>
        <Icon name="activity" size={16} /> Activity
      </button>
      {research && (
        <button type="button" onClick={() => jump("publishers-title")}>
          <Icon name="filter" size={16} /> Sources
        </button>
      )}
    </div>
  );
}
