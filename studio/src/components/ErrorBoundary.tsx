import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  scope?: string;
  name?: string;
  compact?: boolean;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const label = this.props.scope ?? this.props.name ?? 'root';
    // eslint-disable-next-line no-console
    console.error(`[ZeroFrame][ErrorBoundary:${label}]`, error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;

    if (this.props.compact) {
      return (
        <div
          role="alert"
          style={{
            padding: '8px 12px',
            borderRadius: 8,
            background: 'rgba(255, 70, 85, 0.12)',
            border: '1px solid rgba(255, 70, 85, 0.45)',
            color: '#f5f5f7',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>
            {this.props.scope ?? this.props.name ? `${this.props.scope ?? this.props.name} stopped working` : 'This part stopped working'}: {this.state.error.message}
          </span>
          <button
            type="button"
            onClick={this.handleReset}
            style={{
              marginLeft: 'auto',
              background: '#1a1a22',
              color: '#fff',
              border: '1px solid #333344',
              borderRadius: 6,
              padding: '3px 9px',
              cursor: 'pointer',
              fontSize: 11,
            }}
          >
            Try again
          </button>
        </div>
      );
    }

    return (
      <div
        role="alert"
        style={{
          minHeight: 220,
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: '#050507',
          color: '#f5f5f7',
          borderRadius: 12,
          border: '1px solid rgba(255, 70, 85, 0.4)',
          margin: 12,
        }}
      >
        <div style={{ maxWidth: 460, textAlign: 'center', display: 'grid', gap: 10 }}>
          <strong style={{ fontSize: 15, color: '#ff4655' }}>
            {this.props.scope ? `${this.props.scope} stopped working` : 'This page stopped working'}
          </strong>
          <div style={{ fontSize: 12.5 }}>Your recordings are not affected. Try again, or load ZeroFrame anew.</div>
          <div style={{ fontSize: 11, color: '#a0a0ae', wordBreak: 'break-word' }}>
            {this.state.error.message || 'Unknown error'}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 4 }}>
            <button
              type="button"
              onClick={this.handleReset}
              style={{
                background: '#ff4655',
                color: '#fff',
                border: 0,
                borderRadius: 8,
                padding: '7px 14px',
                fontWeight: 600,
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                background: '#14141c',
                color: '#e8e8ee',
                border: '1px solid #2a2a36',
                borderRadius: 8,
                padding: '7px 14px',
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              Reload ZeroFrame
            </button>
          </div>
        </div>
      </div>
    );
  }
}
