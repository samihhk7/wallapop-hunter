import React, { Component, ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null
    };
  }

  static getDerivedStateFromError(_error: Error): Partial<State> {
    return { hasError: true };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
    this.setState({ error });
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex items-center justify-center min-h-screen bg-slate-900 text-slate-100 p-8">
          <div className="max-w-2xl w-full bg-slate-800 rounded-xl border border-red-500/50 p-8">
            <div className="flex items-center gap-4 mb-6">
              <div className="text-5xl">⚠️</div>
              <div>
                <h1 className="text-2xl font-bold text-red-400">Something went wrong</h1>
                <p className="text-slate-400 mt-1">Hunter encountered an unexpected error</p>
              </div>
            </div>

            {this.state.error && (
              <div className="mb-6">
                <div className="bg-slate-900 rounded-lg p-4 border border-slate-700">
                  <p className="text-sm font-mono text-red-400">
                    {this.state.error.toString()}
                  </p>
                </div>
              </div>
            )}

            <button
              onClick={this.handleReload}
              className="w-full bg-red-600 hover:bg-red-500 text-white px-6 py-3 rounded-lg font-semibold transition"
            >
              Reload App
            </button>

            <div className="mt-6 pt-6 border-t border-slate-700">
              <p className="text-sm text-slate-500">
                If this error persists, try clearing your browser cache or check the console for details.
              </p>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;