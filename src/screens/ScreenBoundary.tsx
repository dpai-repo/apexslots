import { Component, type ReactNode } from 'react';

/**
 * Screen-level error boundary (modeled on EditorBoundary in Editor.tsx):
 * a throwing render/effect — malformed save/track data, a WebGL failure in
 * a preview — degrades to a recovery panel instead of white-screening
 * the whole app.
 */
interface Props {
  children: ReactNode;
  title: string;
  message: string;
  onRecover: () => void;
  recoverLabel: string;
}

export default class ScreenBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) { console.error('[screen] render failed', e); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="app-bg">
        <div className="screen">
          <div className="panel">
            <h2>{this.props.title}</h2>
            <p>{this.props.message}</p>
            <button className="btn btn-primary" onClick={this.props.onRecover}>{this.props.recoverLabel}</button>
          </div>
        </div>
      </div>
    );
  }
}
