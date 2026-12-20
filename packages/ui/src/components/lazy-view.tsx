import { Component, type ReactNode, Suspense } from "react";
import { Button } from "./button.js";
import { Notice } from "./notice.js";
import { Spinner } from "./spinner.js";

class LazyBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="p-4">
        <Notice tone="fail">
          <div className="flex flex-wrap items-center gap-2">
            <span>{this.props.name} could not load or render.</span>
            <Button size="sm" onClick={() => window.location.reload()}>
              Reload page
            </Button>
          </div>
        </Notice>
      </div>
    );
  }
}

/** Keeps a failed lazy view inside its pane instead of unmounting the page. */
export function LazyView({ name, children }: { name: string; children: ReactNode }) {
  return (
    <LazyBoundary name={name}>
      <Suspense
        fallback={
          <div role="status" className="flex items-center gap-2 p-4 text-sm text-muted">
            <Spinner /> Loading {name.toLowerCase()}...
          </div>
        }
      >
        {children}
      </Suspense>
    </LazyBoundary>
  );
}
